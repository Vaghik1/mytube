// Watch later: the list in Library, the same on the TV and the phone.
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Library, Playlist, getWatchLater } from '../src/pages/Library';
import { fetchSaved, isSaved, loadSaved, setSaved } from '../src/saved';
import { liveRoutes } from './screens-fixtures';
import { mockYouTube, signIn } from './youtube-mock';

let server: { id: string; at: number }[];
let fail = false;
beforeEach(() => {
  signIn();
  server = [];
  fail = false;
  mockYouTube(
    { ...liveRoutes(), playlists: () => ({ items: [] }) },
    {
      '/api/saved': (init?: RequestInit) => {
        if (fail) return new Response(JSON.stringify({ error: 'down' }), { status: 500 });
        if (init?.method === 'POST') {
          const { action, videoId } = JSON.parse(String(init.body));
          server = server.filter((s) => s.id !== videoId);
          if (action === 'add') server = [{ id: videoId, at: Date.now() }, ...server];
        }
        return { items: server };
      },
    },
  );
});
afterEach(() => cleanup());

describe('Watch later', () => {
  it('gets what the other device saved', async () => {
    server = [{ id: 'old1', at: 2 }, { id: 'soon1', at: 1 }];
    await fetchSaved();
    expect(loadSaved().map((s) => s.id)).toEqual(['old1', 'soon1']);
    expect(isSaved('soon1')).toBe(true);
  });

  it('a save shows at once, and is undone if the server can’t be reached', async () => {
    await setSaved('old1', true);
    expect(server.map((s) => s.id)).toEqual(['old1']);
    fail = true;
    const p = setSaved('soon1', true);
    expect(isSaved('soon1')).toBe(true);
    await expect(p).rejects.toThrow();
    expect(isSaved('soon1')).toBe(false);
    expect(isSaved('old1')).toBe(true);
  });

  it('Library shows a Watch later tile first, with how many are saved', async () => {
    server = [{ id: 'old1', at: 2 }, { id: 'soon1', at: 1 }];
    render(
      <MemoryRouter>
        <Library />
      </MemoryRouter>,
    );
    expect(await screen.findByText('2 videos')).toBeTruthy();
    const titles = [...document.querySelectorAll('.card-title')].map((e) => e.textContent);
    expect(titles[0]).toBe('Watch later');
  });

  it('the Watch later list shows the saved videos, newest first, and says when it is empty', async () => {
    server = [{ id: 'old1', at: 2 }, { id: 'soon1', at: 1 }];
    expect((await getWatchLater()).items.map((v) => v.id)).toEqual(['old1', 'soon1']);
    render(
      <MemoryRouter initialEntries={['/playlist/later']}>
        <Routes>
          <Route path="/playlist/:id" element={<Playlist />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('Round 4 replay')).toBeTruthy();
    expect(screen.getByText('Watch later')).toBeTruthy();
    cleanup();
    server = [];
    render(
      <MemoryRouter initialEntries={['/playlist/later']}>
        <Routes>
          <Route path="/playlist/:id" element={<Playlist />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText(/Nothing saved yet/)).toBeTruthy();
  });

  it('pages through a long list', async () => {
    server = Array.from({ length: 30 }, (_, i) => ({ id: i % 2 ? 'old1' : 'soon1', at: i }));
    const first = await getWatchLater();
    expect(first.next).toBe('24');
    const second = await getWatchLater(first.next);
    expect(second.next).toBeUndefined();
    expect(second.items.length).toBeGreaterThan(0);
  });
});

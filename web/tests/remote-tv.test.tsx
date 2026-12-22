// The TV side of the phone remote, and Watch later on the TV.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Must happen before the app code loads: this "device" has no touch screen.
vi.hoisted(() => {
  delete (window as any).ontouchstart;
});

import { Watch } from '../src/pages/Watch';
import { addToTvQueue, listenForTvCommands, queuedFromPhone, runControl, takeFromTvQueue } from '../src/remote';
import { isSaved } from '../src/saved';
import { initTV } from '../src/tv';
import { installFakePlayer, liveRoutes } from './screens-fixtures';
import { mockYouTube, signIn } from './youtube-mock';

let stopTV: () => void;
let posts: { path: string; body: any }[];
let commands: unknown[];
beforeEach(() => {
  signIn();
  stopTV = initTV();
  posts = [];
  commands = [];
  const record = (path: string) => (init?: RequestInit) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      posts.push({ path, body });
      if (path === '/api/saved') return { items: body.action === 'add' ? [{ id: body.videoId, at: 1 }] : [] };
      return { ok: true };
    }
    return path === '/api/saved' ? { items: [] } : { commands };
  };
  mockYouTube(liveRoutes(), {
    '/api/picks': () => ({ picks: [] }),
    '/api/remote': record('/api/remote'),
    '/api/saved': record('/api/saved'),
  });
});
afterEach(() => {
  stopTV();
  while (takeFromTvQueue());
  cleanup();
  delete (window as any).YT;
});

const openPlayer = () =>
  render(
    <MemoryRouter initialEntries={['/watch/live1']}>
      <Routes>
        <Route path="/watch/:id" element={<Watch />} />
      </Routes>
    </MemoryRouter>,
  );

describe('TV: the phone as a remote', () => {
  it('pause, play and seek from the phone work like the TV remote', async () => {
    const players = installFakePlayer();
    openPlayer();
    await waitFor(() => expect(players).toHaveLength(1));
    act(() => void runControl({ type: 'toggle' }));
    expect(players[0].calls).toContain('pause');
    act(() => void runControl({ type: 'toggle' }));
    act(() => void runControl({ type: 'seek', by: 30 }));
    act(() => void runControl({ type: 'seek', by: -200 }));
    expect(players[0].calls).toEqual(expect.arrayContaining(['play', 'seek:130', 'seek:0']));
    expect(document.querySelector('.osd')).toBeTruthy(); // shows where you are, as with the remote
  });

  it('a video queued from the phone shows at the top of Up next, and Next plays it', async () => {
    const players = installFakePlayer();
    openPlayer();
    await waitFor(() => expect(players).toHaveLength(1));
    act(() => addToTvQueue('old1'));
    expect(await screen.findByText(/Added to Queued next \(1 waiting\)/)).toBeTruthy();
    act(() => void runControl({ type: 'next' }));
    await waitFor(() => expect(players[0].calls).toContain('load:old1'));
    expect(queuedFromPhone()).toEqual([]);
  });

  it('a queued video plays when the current one ends, even with Autoplay next off', async () => {
    const players = installFakePlayer();
    openPlayer();
    await waitFor(() => expect(players).toHaveLength(1));
    act(() => addToTvQueue('old1'));
    act(() => players[0].emit(1));
    act(() => players[0].emit(0)); // ended
    await waitFor(() => expect(players[0].calls).toContain('load:old1'));
  });

  it("tells the phone what's playing once the phone has sent a command", async () => {
    const players = installFakePlayer();
    commands = [{ id: `hello-${Date.now()}`, type: 'hello', at: Date.now() }];
    const stop = listenForTvCommands(() => {}, 'tv');
    openPlayer();
    await waitFor(() => expect(players).toHaveLength(1));
    await waitFor(() => expect(posts.some((p) => p.body.status?.videoId === 'live1')).toBe(true), { timeout: 2500 });
    const st = posts.find((p) => p.body.status?.videoId === 'live1')!.body.status;
    expect(st).toMatchObject({ playing: true, dur: 600 });
    stop();
  });

  it('answers a command that asks for it, and only that one', async () => {
    const id = `ack-${Date.now()}`;
    commands = [
      { id, type: 'pause', at: Date.now(), ack: true },
      { id: `${id}-phone`, type: 'pause', at: Date.now() },
    ];
    const stop = listenForTvCommands(() => {}, 'tv');
    await waitFor(() => expect(posts).toContainEqual({ path: '/api/remote', body: { got: [id] } }));
    stop();
  });
});

describe('TV: Watch later', () => {
  it('Save in ▼ details adds the video for both devices; pressing again removes it', async () => {
    const players = installFakePlayer();
    openPlayer();
    await waitFor(() => expect(players).toHaveLength(1));
    act(() => void fireEvent.keyDown(document, { key: 'ArrowDown' }));
    fireEvent.click(await screen.findByText('🕒 Save'));
    expect(await screen.findByText('✓ Saved')).toBeTruthy();
    expect(await screen.findByText('Saved to Watch later')).toBeTruthy();
    expect(posts).toContainEqual({ path: '/api/saved', body: { action: 'add', videoId: 'live1' } });
    expect(isSaved('live1')).toBe(true);
    fireEvent.click(screen.getByText('✓ Saved'));
    expect(await screen.findByText('🕒 Save')).toBeTruthy();
    await waitFor(() => expect(posts).toContainEqual({ path: '/api/saved', body: { action: 'remove', videoId: 'live1' } }));
  });
});

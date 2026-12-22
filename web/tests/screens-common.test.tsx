// Screens that look the same on TV and phone.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Video } from '../src/api';
import { Sidebar } from '../src/components/Sidebar';
import { VideoCard } from '../src/components/VideoCard';
import { loadRemotePrefs, loadSettings, saveRemotePrefs } from '../src/config';
import { recordWatch } from '../src/history';
import { Login } from '../src/pages/Login';
import { Settings } from '../src/pages/Settings';
import { mockYouTube, signIn } from './youtube-mock';

afterEach(() => cleanup());

const video = (over: Partial<Video> = {}): Video => ({
  id: 'v1',
  title: 'Chess blitz',
  channelId: 'c',
  channelTitle: 'Chess Channel',
  publishedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
  thumb: 'https://i.ytimg.com/vi/v1/mqdefault.jpg',
  duration: 271,
  views: 1500,
  likes: 0,
  live: false,
  description: '',
  ...over,
});

const inRouter = (ui: React.ReactNode, path = '/') => render(<MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>);

describe('Sidebar / tab bar', () => {
  it('has the six destinations with labels, and no Trending/category tab', () => {
    mockYouTube({ channels: () => ({ items: [] }) });
    inRouter(<Sidebar />);
    for (const label of ['Search', 'Home', 'Subscriptions', 'Library', 'History', 'Settings'])
      expect(screen.getByText(label)).toBeTruthy();
    expect(screen.queryByText('Trending')).toBeNull();
    expect(screen.getAllByRole('link')).toHaveLength(6);
  });

  it('marks the current page', () => {
    mockYouTube({ channels: () => ({ items: [] }) });
    inRouter(<Sidebar />, '/library');
    expect(screen.getByText('Library').closest('a')!.className).toContain('active');
    expect(screen.getByText('Home').closest('a')!.className).not.toContain('active');
  });
});

describe('VideoCard', () => {
  it('shows duration, channel, views and age', () => {
    inRouter(<VideoCard v={video()} />);
    expect(screen.getByText('4:31')).toBeTruthy();
    expect(screen.getByText('Chess Channel')).toBeTruthy();
    expect(screen.getByText(/1\.5K views • 2 hours ago/)).toBeTruthy();
  });

  it('shows LIVE and viewers for live streams', () => {
    inRouter(<VideoCard v={video({ live: true, duration: 0, liveViewers: 138 })} />);
    expect(screen.getByText('● LIVE')).toBeTruthy();
    expect(screen.getByText('138 watching')).toBeTruthy();
  });

  it('shows the start time for upcoming streams, never LIVE', () => {
    const start = new Date(Date.now() + 2 * 3600_000).toISOString();
    inRouter(<VideoCard v={video({ upcoming: true, duration: 0, scheduledStart: start })} />);
    expect(screen.queryByText('● LIVE')).toBeNull();
    expect(screen.getAllByText(/\d{2}[:.]\d{2}/).length).toBeGreaterThan(0);
  });

  it("shows ChatGPT's picks like any other video (no extra label)", () => {
    inRouter(<VideoCard v={video({ note: 'Great endgame technique' })} />);
    expect(screen.queryByText(/Great endgame technique/)).toBeNull();
    expect(screen.getByText('Chess blitz')).toBeTruthy();
  });
});

describe('Login', () => {
  it('shows the code to enter at google.com/device', async () => {
    mockYouTube(
      {},
      {
        '/api/auth/device': () => ({
          device_code: 'dc',
          user_code: 'ABC-DEF-GHI',
          verification_url: 'https://www.google.com/device',
          expires_in: 1800,
          interval: 5,
        }),
      },
    );
    render(<Login />);
    expect(await screen.findByText('ABC-DEF-GHI')).toBeTruthy();
    expect(screen.getByText('www.google.com/device')).toBeTruthy();
  });

  it('signs in once you approve on the phone', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let approved = false;
    mockYouTube(
      {},
      {
        '/api/auth/device': () => ({ device_code: 'dc', user_code: 'X', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 1 }),
        '/api/auth/token': () => (approved ? { access_token: 'ya29.ok', refresh_token: 'r', expires_in: 3600 } : { error: 'authorization_pending' }),
      },
    );
    render(<Login />);
    await screen.findByText('X');
    approved = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    await waitFor(() => expect(localStorage.getItem('mytube.tokens')).toContain('ya29.ok'));
    vi.useRealTimers();
  });

  it('explains a server problem and offers to retry', async () => {
    mockYouTube({}, { '/api/auth/device': () => new Response(JSON.stringify({ error_description: 'GOOGLE_CLIENT_ID not set' }), { status: 500 }) });
    render(<Login />);
    expect(await screen.findByText(/GOOGLE_CLIENT_ID not set/)).toBeTruthy();
    expect(screen.getByText('Try again')).toBeTruthy();
  });
});

describe('Settings', () => {
  const toggle = (name: RegExp) => screen.getByRole('switch', { name });
  const posts = (f: ReturnType<typeof mockYouTube>) =>
    f.mock.calls
      .filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
      .map(([, init]) => JSON.parse((init as RequestInit).body as string));

  it('saves toggles, shown as on/off switches', () => {
    signIn();
    inRouter(<Settings />);
    expect(toggle(/Hide Shorts/).getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle(/Hide Shorts/));
    expect(loadSettings().hideShorts).toBe(true);
    expect(toggle(/Hide Shorts/).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle(/Autoplay next/));
    expect(loadSettings().autoplayNext).toBe(true);
  });

  it('groups everything into titled cards', () => {
    inRouter(<Settings />);
    for (const title of ['Playback', 'Claude connection', 'Watch history', 'Account'])
      expect(screen.getByRole('region', { name: title })).toBeTruthy();
  });

  it("shows what ChatGPT set as chips, and resets it only after you confirm", async () => {
    signIn();
    saveRemotePrefs({ interests: ['chess', 'physics'], dislikedTopics: ['celebrity gossip'], hideShorts: true });
    const f = mockYouTube({}, { '/api/picks': (init) => (init?.method === 'POST' ? { preferences: {} } : { preferences: loadRemotePrefs() }) });
    inRouter(<Settings />);
    expect(screen.getByRole('button', { name: 'chess' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'physics' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'celebrity gossip' })).toBeTruthy();
    expect(screen.getByText(/Shorts: hidden by your assistant/)).toBeTruthy();
    expect(toggle(/Hide Shorts/).getAttribute('aria-checked')).toBe('true');

    fireEvent.click(screen.getByText('Reset ChatGPT preferences'));
    expect(posts(f)).toEqual([]); // asks first
    expect(screen.getByText(/Clear everything ChatGPT set here/)).toBeTruthy();
    fireEvent.click(screen.getByText('Reset preferences'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'chess' })).toBeNull());
    expect(posts(f)[0].action).toBe('reset_preferences');
    expect(loadRemotePrefs().interests).toEqual([]);
  });

  it('removes one interest after a second press on its chip', async () => {
    signIn();
    saveRemotePrefs({ interests: ['chess', 'physics'] });
    const f = mockYouTube({}, {
      '/api/picks': (init) => (init?.method === 'POST' ? { preferences: { interests: ['physics'] } } : { preferences: loadRemotePrefs() }),
    });
    inRouter(<Settings />);
    fireEvent.click(screen.getByRole('button', { name: 'chess' }));
    expect(posts(f)).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Remove chess?' }));
    await waitFor(() => expect(posts(f)).toEqual([{ action: 'remove_preferences', remove_interests: ['chess'] }]));
    expect(screen.queryByRole('button', { name: /chess/ })).toBeNull();
    await waitFor(() => expect(loadRemotePrefs().interests).toEqual(['physics']));
  });

  it('shows the first 12 chips of a long list, and the rest on request', () => {
    saveRemotePrefs({ favoriteChannels: Array.from({ length: 20 }, (_, i) => `@channel${i}`) });
    inRouter(<Settings />);
    expect(screen.queryByRole('button', { name: '@channel15' })).toBeNull();
    fireEvent.click(screen.getByText('Show all 20'));
    expect(screen.getByRole('button', { name: '@channel15' })).toBeTruthy();
  });

  it('taking back the Shorts choice from the assistant clears it on the hub', async () => {
    signIn();
    saveRemotePrefs({ hideShorts: true });
    const f = mockYouTube({}, { '/api/picks': (init) => (init?.method === 'POST' ? { preferences: {} } : { preferences: loadRemotePrefs() }) });
    inRouter(<Settings />);
    fireEvent.click(toggle(/Hide Shorts/));
    await waitFor(() => expect(posts(f)).toEqual([{ action: 'remove_preferences', hide_shorts: null }]));
    expect(loadSettings().hideShorts).toBe(false);
    await waitFor(() => expect(toggle(/Hide Shorts/).getAttribute('aria-checked')).toBe('false'));
  });

  it("shows each assistant's picks as a card with this week's numbers, and warns when they stop coming", async () => {
    signIn();
    const at = new Date(Date.now() - 3 * 3600_000).toISOString();
    mockYouTube({}, {
      '/api/picks': () => ({ picks: [], preferences: {}, assistant: { lastSeenAt: at, lastPicksAt: at, lastPicksAdded: 5, week: { sent: 12, watched: 4, dismissed: 1, waiting: 7 } } }),
    });
    inRouter(<Settings />);
    expect(await screen.findByText('Last picks 3 hours ago · 5 videos')).toBeTruthy();
    const panel = screen.getByRole('group', { name: 'ChatGPT' });
    expect(panel.textContent).toMatch(/12Picks/);
    expect(panel.textContent).toMatch(/4Watched/);
    expect(panel.textContent).toMatch(/1Turned down/);
    expect(panel.textContent).toMatch(/7Waiting/);
    expect(panel.textContent).toMatch(/Needs a look/);
    expect(screen.getByRole('alert').textContent).toMatch(/No new picks for over 2 hours/);
  });

  it('keeps the Claude connection folded away once Claude is sending picks', async () => {
    signIn();
    const at = new Date(Date.now() - 600_000).toISOString();
    mockYouTube({}, {
      '/api/picks': () => ({
        picks: [],
        preferences: {},
        assistant: { by: { ChatGPT: { lastPicksAt: at }, Claude: { lastPicksAt: at, lastPicksAdded: 1 } } },
        connectors: { claude: 'https://mytube.test/api/mcp?key=k1' },
      }),
    });
    inRouter(<Settings />);
    expect(await screen.findByText('Connected. Claude is sending picks.')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Copy address for Claude')).toBeNull()); // folds just after
    fireEvent.click(screen.getByText('Manage connection'));
    expect(await screen.findByText('Copy address for Claude')).toBeTruthy();
  });

  it('makes a new Claude address only after you confirm', async () => {
    signIn();
    const f = mockYouTube({}, {
      '/api/picks': (init) =>
        init?.method === 'POST' ? { connectors: { claude: 'https://mytube.test/api/mcp?key=k2' } } : { picks: [], preferences: {}, connectors: { claude: 'https://mytube.test/api/mcp?key=k1' } },
    });
    inRouter(<Settings />);
    fireEvent.click(await screen.findByText('New address'));
    expect(screen.getByText(/Claude is disconnected until you paste the new one/)).toBeTruthy();
    fireEvent.click(screen.getByText('Cancel'));
    expect(posts(f)).toEqual([]);
    fireEvent.click(screen.getByText('New address'));
    fireEvent.click(screen.getByText('Make new address'));
    await waitFor(() => expect(posts(f)).toEqual([{ action: 'new_claude_address' }]));
    expect(await screen.findByText(/New address made/)).toBeTruthy();
  });

  it('asks before signing out or resetting settings', () => {
    inRouter(<Settings />);
    fireEvent.click(screen.getByText('Sign out'));
    expect(screen.getByText('Sign out of MyTube on this device?')).toBeTruthy();
    fireEvent.click(screen.getByText('Cancel'));
    expect(screen.queryByText('Sign out of MyTube on this device?')).toBeNull();
    fireEvent.click(toggle(/Subtitles/));
    fireEvent.click(screen.getByText('Reset settings'));
    fireEvent.click(screen.getAllByText('Reset settings').at(-1)!);
    expect(loadSettings().subtitles).toBe(false);
  });

  it('has no region / category settings any more', () => {
    inRouter(<Settings />);
    expect(screen.queryByText(/Region/)).toBeNull();
  });

  it('shows what MyTube has learned and can clear it after you confirm', () => {
    for (const id of ['a', 'b', 'c'])
      recordWatch({ ...video({ id, channelId: 'chess', channelTitle: 'Chess Channel', title: 'Chess endgame' }), duration: 600 }, 500);
    inRouter(<Settings />);
    expect(screen.getByText('3 videos watched in MyTube')).toBeTruthy();
    expect(screen.getByText('Chess Channel')).toBeTruthy();
    fireEvent.click(screen.getByText('Clear watch history'));
    expect(screen.getByText('3 videos watched in MyTube')).toBeTruthy();
    fireEvent.click(screen.getByText('Clear history'));
    expect(screen.getByText('0 videos watched in MyTube')).toBeTruthy();
  });
});

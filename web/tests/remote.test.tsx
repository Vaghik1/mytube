import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TvRemote } from '../src/components/TvRemote';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addToTvQueue,
  FAST_POLL_MS,
  listenForTvCommands,
  onRemoteControl,
  POLL_MS,
  queuedFromPhone,
  REMOTE_ACTIVE_MS,
  remoteActive,
  reportTvStatus,
  resetTvReport,
  SEEK_JUMP_S,
  TV_HEARTBEAT_MS,
  runControl,
  sendRemote,
  sendToTv,
  takeFromTvQueue,
  usedRemoteRecently,
} from '../src/remote';
import { signIn } from './youtube-mock';

let stop: (() => void) | undefined;
beforeEach(() => signIn());
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  cleanup();
});

function server(command: unknown) {
  const f = vi.fn(async (_url: string, init?: RequestInit) =>
    new Response(JSON.stringify(init?.method === 'POST' ? { ok: true } : { command }), { status: 200 }),
  );
  vi.stubGlobal('fetch', f);
  return f;
}

describe('Play on TV', () => {
  it('the phone sends the video and where it was', async () => {
    const f = server(null);
    await sendToTv('dQw4w9WgXcQ', 42.9);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('/api/remote');
    expect(init!.method).toBe('POST');
    expect(JSON.parse(String(init!.body))).toEqual({ type: 'open', videoId: 'dQw4w9WgXcQ', start: 42 });
    expect((init!.headers as Record<string, string>).Authorization).toMatch(/^Bearer /);
  });

  it('the TV plays each command once, checking every few seconds', async () => {
    vi.useFakeTimers();
    const f = server({ id: 'c1', videoId: 'dQw4w9WgXcQ', start: 10, at: Date.now() });
    const got: string[] = [];
    stop = listenForTvCommands((c) => got.push(c.videoId), 'tv');
    await vi.advanceTimersByTimeAsync(10);
    expect(got).toEqual(['dQw4w9WgXcQ']);
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    expect(got).toEqual(['dQw4w9WgXcQ']); // same command: not played again
    expect(f.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("doesn't check while the TV app is in the background", async () => {
    vi.useFakeTimers();
    const f = server(null);
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    stop = listenForTvCommands(() => {}, 'tv');
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    expect(f).not.toHaveBeenCalled();
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(10);
    expect(f).toHaveBeenCalled();
  });
});

describe('the phone as a remote', () => {
  it('sends pause, seek and queue commands and remembers it was used', async () => {
    const f = server(null);
    expect(usedRemoteRecently()).toBe(false);
    await sendRemote({ type: 'toggle' });
    await sendRemote({ type: 'seek', by: -10 });
    await sendRemote({ type: 'queue', videoId: 'dQw4w9WgXcQ' });
    expect(f.mock.calls.map(([, init]) => JSON.parse(String(init!.body)))).toEqual([
      { type: 'toggle' },
      { type: 'seek', by: -10 },
      { type: 'queue', videoId: 'dQw4w9WgXcQ' },
    ]);
    expect(usedRemoteRecently()).toBe(true);
  });

  it('the TV runs every new command once, in order; commands from before the remote count as Play on TV', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const list = [
      { id: 'a', type: 'toggle', at: now },
      { id: 'b', type: 'seek', by: 10, at: now },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ commands: list }), { status: 200 })));
    const got: string[] = [];
    stop = listenForTvCommands((c) => got.push(`${c.type}${c.by ?? ''}`), 'tv');
    await vi.advanceTimersByTimeAsync(10);
    list.push({ id: 'c', type: 'next', at: now });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(got).toEqual(['toggle', 'seek10', 'next']);
    stop();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ command: { id: 'old', videoId: 'dQw4w9WgXcQ', start: 3, at: now } }), { status: 200 })));
    const old: unknown[] = [];
    stop = listenForTvCommands((c) => old.push(c), 'tv');
    await vi.advanceTimersByTimeAsync(10);
    expect(old).toEqual([expect.objectContaining({ type: 'open', videoId: 'dQw4w9WgXcQ' })]);
  });

  it('after a command the TV checks every second or two, and slows down again a few minutes later', async () => {
    vi.useFakeTimers();
    let n = 0;
    const f = vi.fn(async () =>
      new Response(JSON.stringify({ commands: n++ === 0 ? [{ id: `x${Date.now()}`, type: 'hello', at: Date.now() }] : [] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', f);
    stop = listenForTvCommands(() => {}, 'tv');
    await vi.advanceTimersByTimeAsync(10);
    expect(remoteActive()).toBe(true);
    const before = f.mock.calls.length;
    await vi.advanceTimersByTimeAsync(FAST_POLL_MS * 4 + 10);
    expect(f.mock.calls.length - before).toBe(4);
    await vi.advanceTimersByTimeAsync(REMOTE_ACTIVE_MS);
    expect(remoteActive()).toBe(false);
    const slow = f.mock.calls.length;
    await vi.advanceTimersByTimeAsync(POLL_MS * 2 + 10);
    expect(f.mock.calls.length - slow).toBe(2);
  });

  it("the TV always says what it's playing, but only on a change, a jump or every few minutes", async () => {
    resetTvReport();
    const posts: { status: { pos?: number; playing?: boolean } }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ commands: [] }), { status: 200 });
    }));
    const t0 = 1_000_000;
    const v = { videoId: 'dQw4w9WgXcQ', title: 'A', channelTitle: 'C', playing: true };
    await reportTvStatus({ ...v, pos: 5 }, false, t0); // new video: sent, with no remote in use
    await reportTvStatus({ ...v, pos: 15 }, false, t0 + 10_000); // playing on as expected: not sent
    expect(posts.length).toBe(1);
    await reportTvStatus({ ...v, pos: 300 }, false, t0 + 12_000); // jumped ahead: sent
    expect(posts.length).toBe(2);
    await reportTvStatus({ ...v, playing: false, pos: 301 }, false, t0 + 13_000); // paused: sent
    await reportTvStatus({ ...v, playing: false, pos: 301 }, false, t0 + TV_HEARTBEAT_MS * 2); // still paused: not sent
    expect(posts.length).toBe(3);
    await reportTvStatus({ ...v, pos: 301 }, false, t0 + TV_HEARTBEAT_MS * 2 + 1000); // playing again
    await reportTvStatus({ ...v, pos: 301 + TV_HEARTBEAT_MS / 1000 }, false, t0 + TV_HEARTBEAT_MS * 3 + 1000); // a heartbeat
    expect(posts.length).toBe(5);
    expect(posts[4].status.pos).toBe(301 + TV_HEARTBEAT_MS / 1000);
    expect(SEEK_JUMP_S).toBeGreaterThan(2);
  });

  it('passes controls to the player and keeps the videos queued from the phone in order', () => {
    const seen: string[] = [];
    expect(runControl({ type: 'toggle' })).toBe(false); // nothing playing
    const off = onRemoteControl((c) => (seen.push(c.type), true));
    expect(runControl({ type: 'pause' })).toBe(true);
    off();
    expect(seen).toEqual(['pause']);
    addToTvQueue('aaaaaaaaaaa');
    addToTvQueue('bbbbbbbbbbb');
    addToTvQueue('aaaaaaaaaaa'); // queued again: moves to the end
    expect(queuedFromPhone()).toEqual(['bbbbbbbbbbb', 'aaaaaaaaaaa']);
    expect(takeFromTvQueue()).toBe('bbbbbbbbbbb');
    expect(takeFromTvQueue()).toBe('aaaaaaaaaaa');
    expect(takeFromTvQueue()).toBeUndefined();
  });
});

describe('the remote panel on the phone', () => {
  it("shows what the TV is playing and sends play/pause", async () => {
    const posts: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push(JSON.parse(String(init.body)));
      const tv = { videoId: 'dQw4w9WgXcQ', title: 'Round 5', channelTitle: 'Chess', playing: true, pos: 65, dur: 600, queued: 1, at: Date.now() };
      return new Response(JSON.stringify({ ok: true, commands: [], tv }), { status: 200 });
    }));
    render(<TvRemote onClose={() => {}} />);
    expect(await screen.findByText('Round 5')).toBeTruthy();
    expect(document.querySelector('.tv-remote-now .card-meta')!.textContent).toBe('Chess • 1:05 / 10:00 • 1 queued');
    fireEvent.click(screen.getByLabelText('Pause'));
    await waitFor(() => expect(posts).toEqual([{ type: 'hello' }, { type: 'toggle' }]));
    expect(screen.getByLabelText('Play')).toBeTruthy(); // shows the change straight away
  });

  it('says so when the TV does not answer', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, tv: null }), { status: 200 })));
    render(<TvRemote onClose={() => {}} />);
    expect(screen.getByText('Connecting to your TV…')).toBeTruthy();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(screen.getByText(/Is MyTube open on it\?/)).toBeTruthy();
  });
});

// The phone as a remote for the TV, through your MyTube server: "Play on TV", "Queue on TV",
// pause, skip and seek. The TV checks for commands every few seconds while MyTube is open on it,
// and every second or two for a few minutes after the phone last sent one.
import { getAccessToken } from './auth';
import { isTVApp } from './tv';

export const POLL_MS = 6000;
/** The phone checks for Claude's commands less often than the TV (it's in your hand anyway). */
export const PHONE_POLL_MS = 15_000;
/** Which screen this is: the TV, or the phone (or any other browser). */
export type Screen = 'tv' | 'phone';
export const thisScreen = (): Screen => (isTVApp ? 'tv' : 'phone');
/** While the phone is being used as a remote, the TV checks this often. */
export const FAST_POLL_MS = 1500;
/** How long after the last command the TV keeps checking quickly (and saying what it plays). */
export const REMOTE_ACTIVE_MS = 3 * 60_000;
const DONE_KEY = 'mytube.remote.done';
const DONE_KEEP = 40;

async function call(init: RequestInit = {}, screen: Screen = 'tv') {
  const token = await getAccessToken();
  if (!token) throw new Error('Not signed in');
  const res = await fetch(screen === 'tv' ? '/api/remote' : '/api/remote?device=phone', {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export type RemoteType = 'open' | 'queue' | 'toggle' | 'play' | 'pause' | 'seek' | 'next' | 'hello';
export type RemoteCommand = { id: string; type?: RemoteType; videoId?: string; start?: number; by?: number; at: number; ack?: boolean };
/** What the TV says it's playing. */
export type TvStatus = {
  videoId?: string;
  title?: string;
  channelTitle?: string;
  playing?: boolean;
  pos?: number;
  dur?: number;
  queued?: number;
  at: number;
};

const LAST_SENT = 'mytube.remote.lastSent';

/** Phone: send a command to the TV. */
export async function sendRemote(cmd: { type: RemoteType; videoId?: string; start?: number; by?: number }) {
  await call({ method: 'POST', body: JSON.stringify(cmd) });
  localStorage.setItem(LAST_SENT, String(Date.now()));
}

/** Phone: ask the TV to play this video from `start` seconds. */
export async function sendToTv(videoId: string, start = 0) {
  await sendRemote({ type: 'open', videoId, start: Math.floor(start) });
}

/** Phone: this phone sent the TV something in the last few minutes (show the remote bar). */
export function usedRemoteRecently(now = Date.now()) {
  return now - Number(localStorage.getItem(LAST_SENT) || 0) < 30 * 60_000;
}

/** Phone: what the TV is playing now, if it said so recently. */
export async function getTvStatus(): Promise<TvStatus | null> {
  const { tv } = (await call()) as { tv?: TvStatus | null };
  return tv || null;
}

let lastCommandAt = 0;
/** TV: the phone is being used as a remote right now. */
export function remoteActive(now = Date.now()) {
  return now - lastCommandAt < REMOTE_ACTIVE_MS;
}

/** While playing, the TV says where it is at least this often (Claude works out the minute in between). */
export const TV_HEARTBEAT_MS = 5 * 60_000;
/** A position this far from where it should be means the viewer jumped (seek), so say so. */
export const SEEK_JUMP_S = 8;
let last: { key: string; pos: number; at: number; playing: boolean } | null = null;

/**
 * TV: say what's playing, so the phone's remote and Claude can see it. Only sends when the video,
 * play/pause or title changes, after a jump, or every few minutes while playing, to keep storage cheap.
 */
export async function reportTvStatus(st: Omit<TvStatus, 'at'>, force = false, now = Date.now()) {
  const key = JSON.stringify({ ...st, pos: undefined });
  if (!force && last && last.key === key) {
    const expected = last.playing ? last.pos + (now - last.at) / 1000 : last.pos;
    const jumped = st.pos !== undefined && Math.abs(st.pos - expected) > SEEK_JUMP_S;
    const due = !!st.playing && now - last.at >= TV_HEARTBEAT_MS;
    if (!jumped && !due) return;
  }
  last = { key, pos: st.pos || 0, at: now, playing: !!st.playing };
  await call({ method: 'POST', body: JSON.stringify({ status: st }) }, thisScreen()).catch(() => (last = null));
}

/** For tests: forget what was last reported. */
export function resetTvReport() {
  last = null;
}

function doneIds(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(DONE_KEY) || '[]');
    return Array.isArray(v) ? v : [String(v)];
  } catch {
    return [localStorage.getItem(DONE_KEY) || ''];
  }
}

/** TV: watch for commands. Returns a function that stops watching. */
export function listenForTvCommands(onCommand: (c: RemoteCommand) => void, screen: Screen = thisScreen()): () => void {
  let stopped = false;
  let timer = 0;
  const check = async () => {
    window.clearTimeout(timer);
    if (stopped) return;
    if (document.visibilityState === 'visible') {
      try {
        const data = (await call({}, screen)) as { command?: RemoteCommand | null; commands?: RemoteCommand[] };
        const list = data.commands || (data.command ? [data.command] : []);
        const done = doneIds();
        const todo = list.filter((c) => c && !done.includes(c.id));
        if (todo.length) {
          localStorage.setItem(DONE_KEY, JSON.stringify([...done, ...todo.map((c) => c.id)].slice(-DONE_KEEP)));
          lastCommandAt = Date.now();
          last = null; // the phone may be waiting to see what's on
          // Claude is waiting to hear that this screen is there.
          const got = todo.filter((c) => c.ack).map((c) => c.id);
          if (got.length) call({ method: 'POST', body: JSON.stringify({ got }) }, screen).catch(() => {});
          for (const c of todo) if (!stopped) onCommand({ ...c, type: c.type || 'open' });
        }
      } catch {
        /* offline or signed out: try again later */
      }
    }
    if (!stopped) timer = window.setTimeout(check, remoteActive() ? FAST_POLL_MS : screen === 'tv' ? POLL_MS : PHONE_POLL_MS);
  };
  const onVisible = () => document.visibilityState === 'visible' && check();
  document.addEventListener('visibilitychange', onVisible);
  check();
  return () => {
    stopped = true;
    window.clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisible);
  };
}

// ── TV: commands for the player, and videos queued from the phone ──
export type Control = Extract<RemoteType, 'toggle' | 'play' | 'pause' | 'seek' | 'next'>;
type ControlListener = (c: { type: Control; by?: number }) => boolean;
const controls = new Set<ControlListener>();
/** TV player: handle pause, seek etc. from the phone. Returns a function that stops. */
export function onRemoteControl(fn: ControlListener) {
  controls.add(fn);
  return () => void controls.delete(fn);
}
/** TV: pass a control command to the player. False when nothing is playing. */
export function runControl(c: { type: Control; by?: number }) {
  let handled = false;
  controls.forEach((fn) => (handled = fn(c) || handled));
  return handled;
}

let tvQueue: string[] = [];
const queueListeners = new Set<() => void>();
/** TV: videos the phone queued, to play after the current one, in order. */
export const queuedFromPhone = () => tvQueue;
export function addToTvQueue(videoId: string) {
  tvQueue = [...tvQueue.filter((id) => id !== videoId), videoId];
  queueListeners.forEach((f) => f());
}
/** TV: take the next queued video (removes it). */
export function takeFromTvQueue(): string | undefined {
  const [first, ...rest] = tvQueue;
  tvQueue = rest;
  if (first) queueListeners.forEach((f) => f());
  return first;
}
export function onTvQueueChange(fn: () => void) {
  queueListeners.add(fn);
  return () => void queueListeners.delete(fn);
}

// Talks to the MyTube assistant hub: shares your taste profile with ChatGPT and Claude and fetches their picks.
import { getAccessToken } from './auth';
import { applyFilters, cachedLiveSearch, channelsUploads, getSubscriptionFeed, getVideos, resolveChannelId, type Video } from './api';
import { effectiveSettings, loadRemotePrefs, saveRemotePrefs, type RemotePrefs } from './config';
import { buildProfile, loadHistory, seenIds } from './history';
import { timeAgo } from './util';

export type AgentPick = {
  id: string;
  type: 'video' | 'search' | 'live_channel';
  channel?: string;
  until?: string;
  videoId?: string;
  query?: string;
  title?: string;
  reason?: string;
  source: string;
  addedAt: string;
};

async function hub(path: string, init: RequestInit = {}) {
  const token = await getAccessToken();
  if (!token) throw new Error('Not signed in');
  const res = await fetch(path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const SYNC_KEY = 'mytube.agent.lastSync';

/** Sends the taste profile to the hub when it has changed (at most every few minutes). */
export async function syncProfile(force = false) {
  const history = loadHistory();
  const sig = `${history.length}:${history[0]?.at || 0}:${history[0]?.sec || 0}`;
  const last = JSON.parse(localStorage.getItem(SYNC_KEY) || '{}');
  if (!force && last.sig === sig && Date.now() - (last.t || 0) < 6 * 3600_000) return;
  const p = buildProfile();
  const s = effectiveSettings();
  await hub('/api/sync', {
    method: 'POST',
    body: JSON.stringify({
      watches: p.watches,
      topChannels: p.channels.slice(0, 30).map((c) => ({ id: c.id, title: c.title, score: Math.round(c.score * 100) / 100 })),
      topTopics: p.terms.slice(0, 50).map((t) => t.term),
      recent: history.slice(0, 60).map((w) => ({
        id: w.id,
        title: w.title,
        channel: w.cht,
        watchedPct: w.dur ? Math.min(100, Math.round((w.sec / w.dur) * 100)) : 0,
        liked: w.liked || undefined,
        notInterested: w.skip || undefined,
        at: new Date(w.at).toISOString(),
      })),
      hideShorts: s.hideShorts,
      blockedChannels: s.blockedChannels,
      blockedKeywords: s.blockedKeywords,
    }),
  });
  localStorage.setItem(SYNC_KEY, JSON.stringify({ sig, t: Date.now() }));
}

let picksCache: { t: number; v: AgentPick[] } | null = null;

/** Forget cached picks and live streams (used by tests and after sign-out). */
export function resetAgentCache() {
  picksCache = null;
  liveCache = null;
}

export async function getPicks(fresh = false): Promise<AgentPick[]> {
  if (!fresh && picksCache && Date.now() - picksCache.t < 5 * 60_000) return picksCache.v;
  const data = await hub('/api/picks');
  picksCache = { t: Date.now(), v: data.picks || [] };
  if (data.preferences) saveRemotePrefs(data.preferences);
  if (data.assistant) localStorage.setItem(STATUS_KEY, JSON.stringify(data.assistant));
  return picksCache.v;
}

/** The address to paste into Claude as a custom connector (only the owner gets one). */
export async function getClaudeAddress(): Promise<string | null> {
  const data = await hub('/api/picks?connectors=1');
  return data.connectors?.claude || null;
}

/** Makes a new Claude address; the old one stops working. */
export async function newClaudeAddress(): Promise<string | null> {
  const data = await hub('/api/picks', { method: 'POST', body: JSON.stringify({ action: 'new_claude_address' }) });
  return data.connectors?.claude || null;
}

// ── Are the assistants' hourly runs working (ChatGPT, Claude)? ──

type OneStatus = {
  lastSeenAt?: string;
  lastPicksAt?: string;
  lastPicksAdded?: number;
  week?: { sent: number; watched: number; dismissed: number; waiting: number };
};
export type AssistantStatus = OneStatus & {
  /** Each assistant on its own ("ChatGPT", "Claude"). */
  by?: Record<string, OneStatus>;
};

const STATUS_KEY = 'mytube.agent.status';
/** The assistants run hourly, so no picks for this long means a task has probably stopped. */
export const PICKS_STALE_MS = 2 * 3600_000;

/** The assistants' status as last fetched with the picks (undefined if never fetched). */
export function loadAssistantStatus(): AssistantStatus | undefined {
  try {
    return JSON.parse(localStorage.getItem(STATUS_KEY) || 'null') || undefined;
  } catch {
    return undefined;
  }
}

function describeOne(name: string, st: OneStatus, now: number, many: boolean) {
  const lastPicks = st.lastPicksAt ? Date.parse(st.lastPicksAt) : 0;
  const lastSeen = st.lastSeenAt ? Date.parse(st.lastSeenAt) : 0;
  const lines = [
    lastPicks
      ? `${name} last sent picks ${timeAgo(st.lastPicksAt!)}${st.lastPicksAdded ? ` (${st.lastPicksAdded} videos)` : ''}.`
      : `${name} hasn't sent any picks yet.`,
  ];
  if (st.week && st.week.sent)
    lines.push(
      `${many ? `${name}, last` : 'Last'} 7 days: ${st.week.sent} picks, ${st.week.watched} watched, ${st.week.dismissed} turned down, ${st.week.waiting} not watched yet.`,
    );
  let warning: string | undefined;
  if (!lastPicks || now - lastPicks > PICKS_STALE_MS) {
    const seen = lastSeen > lastPicks ? ` It last checked in ${timeAgo(st.lastSeenAt!)} but sent nothing new.` : '';
    warning = lastPicks
      ? `No new picks${many ? ` from ${name}` : ''} for over 2 hours: check that ${name}'s hourly task is still running.${seen}`
      : `Set up ${name}'s hourly task to get picks here.${seen}`;
  }
  return { lines, warning };
}

/** The lines Settings shows about the assistants' picks; warns about one that sent none for over 2 hours. */
export function describeAssistant(st: AssistantStatus | undefined, now = Date.now()) {
  if (!st) return null;
  const names = Object.keys(st.by || {}).sort((a, b) => (a === 'ChatGPT' ? -1 : b === 'ChatGPT' ? 1 : a.localeCompare(b)));
  if (names.length <= 1) {
    const name = names[0] || 'ChatGPT';
    return { names: [name], ...describeOne(name, st.by?.[name] || st, now, false) };
  }
  const parts = names.map((n) => describeOne(n, st.by![n], now, true));
  const warnings = parts.map((p) => p.warning).filter(Boolean);
  return { names, lines: parts.flatMap((p) => p.lines), warning: warnings.length ? warnings.join(' ') : undefined };
}

/** Video picks with full details; each video carries the assistant's reason as `note`. */
export async function getPickVideos(): Promise<Video[]> {
  const picks = (await getPicks()).filter((p) => p.type === 'video' && p.videoId);
  const seen = seenIds();
  const vids = await getVideos(picks.map((p) => p.videoId!).filter((id) => !seen.has(id)));
  const reason = new Map(picks.map((p) => [p.videoId, p.reason || p.title || '']));
  return vids.map((v) => ({ ...v, note: reason.get(v.id) || undefined }));
}

export async function dismissPick(videoIdOrPickId: { id?: string; videoId?: string }) {
  picksCache = null;
  await hub('/api/picks', { method: 'POST', body: JSON.stringify({ action: 'dismiss', ...videoIdOrPickId }) }).catch(() => {});
}

// ── Live now ───────────────────────────────────────────────

let liveCache: { t: number; v: { live: Video[]; soon: Video[] } } | null = null;

/**
 * Live and soon-starting streams, added to "For you" as ordinary candidates (no special place):
 * channels ChatGPT asked to watch, live/upcoming video picks, and your subscriptions.
 * Only what YouTube itself reports as live is shown as live.
 */
export async function getLiveNow(fresh = false): Promise<{ live: Video[]; soon: Video[] }> {
  if (!fresh && liveCache && Date.now() - liveCache.t < 2 * 60_000) return liveCache.v;
  const picks = await getPicks(fresh).catch(() => [] as AgentPick[]);
  const watchPicks = picks.filter((p) => p.type === 'live_channel' && p.channel);
  const channelIds = (await Promise.all(watchPicks.map((p) => resolveChannelId(p.channel!).catch(() => undefined)))).filter(
    Boolean,
  ) as string[];
  const label = new Map<string, string>();
  watchPicks.forEach((p, i) => channelIds[i] && label.set(channelIds[i], p.title || p.reason || ''));

  const [fromWatched, fromPicks, fromSubs, fromTopics] = await Promise.all([
    channelsUploads(channelIds, 6).catch(() => [] as Video[]),
    getVideos(picks.filter((p) => p.type === 'video' && p.videoId).map((p) => p.videoId!)).catch(() => [] as Video[]),
    getSubscriptionFeed().catch(() => [] as Video[]),
    // Live topics set by ChatGPT, e.g. "chess tournament": searched about every 90 minutes.
    Promise.all(loadRemotePrefs().liveTopics.slice(0, 3).map((q) => cachedLiveSearch(q).catch(() => [] as Video[]))).then((x) => x.flat()),
  ]);
  const seen = new Set<string>();
  const all = [...fromWatched, ...fromPicks, ...fromTopics, ...fromSubs].filter((v) => !seen.has(v.id) && seen.add(v.id));
  const soonLimit = Date.now() + 24 * 3600_000;
  const watchedSet = new Set(channelIds);
  const rank = (v: Video) => (watchedSet.has(v.channelId) ? 0 : 1);
  const live = applyFilters(all.filter((v) => v.live))
    .sort((a, b) => rank(a) - rank(b) || (b.liveViewers || 0) - (a.liveViewers || 0))
    .map((v) => ({ ...v, note: label.get(v.channelId) || v.note }));
  const soon = applyFilters(
    all.filter((v) => v.upcoming && v.scheduledStart && new Date(v.scheduledStart).getTime() < soonLimit),
  )
    .sort((a, b) => rank(a) - rank(b) || (a.scheduledStart! < b.scheduledStart! ? -1 : 1))
    .map((v) => ({ ...v, note: label.get(v.channelId) || v.note }));
  liveCache = { t: Date.now(), v: { live, soon } };
  return liveCache.v;
}

/** Clears every preference ChatGPT set (from Settings). */
export async function resetAssistantPrefs(): Promise<RemotePrefs> {
  await hub('/api/picks', { method: 'POST', body: JSON.stringify({ action: 'reset_preferences' }) });
  saveRemotePrefs(undefined);
  picksCache = null;
  return loadRemotePrefs();
}

/** Each assistant's status as numbers, for the cards in Settings (ChatGPT first). */
export type AssistantSummary = {
  name: string;
  lastPicksAt?: string;
  lastPicksAdded?: number;
  week?: { sent: number; watched: number; dismissed: number; waiting: number };
  /** Picks are coming in on time. */
  ok: boolean;
  warning?: string;
};

export function assistantSummaries(st: AssistantStatus | undefined, now = Date.now()): AssistantSummary[] {
  if (!st) return [];
  const names = Object.keys(st.by || {}).sort((a, b) => (a === 'ChatGPT' ? -1 : b === 'ChatGPT' ? 1 : a.localeCompare(b)));
  const list = names.length ? names : ['ChatGPT'];
  const many = list.length > 1;
  return list.map((name) => {
    const one = st.by?.[name] || st;
    const { warning } = describeOne(name, one, now, many);
    return { name, lastPicksAt: one.lastPicksAt, lastPicksAdded: one.lastPicksAdded, week: one.week, ok: !warning, warning };
  });
}

/** The preference lists Settings shows, with the names the hub uses for them. */
export const PREF_LIST_KEYS = {
  interests: 'interests',
  favoriteChannels: 'favorite_channels',
  liveTopics: 'live_topics',
  dislikedTopics: 'disliked_topics',
  blockedChannels: 'blocked_channels',
  blockedWords: 'blocked_words',
} as const;
export type PrefList = keyof typeof PREF_LIST_KEYS;

/** Takes one item off a list the assistants set (e.g. one interest). */
export async function removeAssistantPref(list: PrefList, item: string): Promise<RemotePrefs> {
  const data = await hub('/api/picks', {
    method: 'POST',
    body: JSON.stringify({ action: 'remove_preferences', [`remove_${PREF_LIST_KEYS[list]}`]: [item] }),
  });
  if (data.preferences) saveRemotePrefs(data.preferences);
  picksCache = null;
  return loadRemotePrefs();
}

/** Gives the Shorts choice back to you (the assistants' choice wins while it's set). */
export async function clearAssistantShorts(): Promise<RemotePrefs> {
  const data = await hub('/api/picks', { method: 'POST', body: JSON.stringify({ action: 'remove_preferences', hide_shorts: null }) });
  if (data.preferences) saveRemotePrefs(data.preferences);
  picksCache = null;
  return loadRemotePrefs();
}

// MyTube assistant hub: lets ChatGPT and Claude (or any automation) read your taste and send you video picks.
//
//   /api/mcp    MCP server (ChatGPT or Claude custom connector). Auth: ?key=MYTUBE_API_KEY (or Claude's own
//               MYTUBE_CLAUDE_KEY) or Bearer key.
//   /api/picks  GET list · POST add (API key) · POST {action:"dismiss"|"watched"} (TV or key)
//   /api/sync   POST taste profile from the TV app (Google sign-in token)
//
// Env vars (Vercel → Settings → Environment Variables):
//   MYTUBE_API_KEY          a long random secret you choose; give it to ChatGPT
//   MYTUBE_CLAUDE_KEY       optional: a second secret, for Claude (its picks are then marked as Claude's)
//   BLOB_STORE_ID           added automatically when you connect a Blob store (uses Vercel OIDC sign-in);
//                           an older-style BLOB_READ_WRITE_TOKEN also works
//   GOOGLE_CLIENT_ID        already set; used to check the TV app's sign-in token
//
// All routes are rewritten to this single file in vercel.json.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { get, put } from '@vercel/blob';

// ── storage ─────────────────────────────────────────────────

type Pick = {
  id: string;
  type: 'video' | 'search' | 'live_channel';
  /** live_channel: YouTube channel (@handle, URL or UC… id) whose live streams should be featured. */
  channel?: string;
  /** live_channel: stop featuring after this date (ISO). */
  until?: string;
  videoId?: string;
  query?: string;
  title?: string;
  reason?: string;
  source: string;
  addedAt: string;
  status: 'new' | 'watched' | 'dismissed';
};

type RecentWatch = { id: string; title: string; channel: string; watchedPct: number; liked?: boolean; notInterested?: boolean; at: string };

type State = {
  profile?: {
    updatedAt: string;
    watches: number;
    topChannels: { id: string; title: string; score: number }[];
    topTopics: string[];
    recent: RecentWatch[];
    hideShorts?: boolean;
    blockedChannels?: string[];
    blockedKeywords?: string[];
  };
  picks: Pick[];
  /** Preferences managed by ChatGPT; applied by the TV/phone app. */
  preferences?: Prefs;
  /** Before Claude could send picks too: when ChatGPT last checked in and last sent picks. */
  assistant?: AssistantLog;
  /** Each assistant's check-ins ("ChatGPT", "Claude"). */
  assistants?: Record<string, AssistantLog>;
  /** Claude's own key, made by the server; the signed-in app shows Claude's connector address with it. */
  claudeKey?: string;
  /** The YouTube channel that first opened Settings: only it is shown Claude's address. */
  ownerChannel?: string;
};

type AssistantLog = { lastSeenAt?: string; lastPicksAt?: string; lastPicksAdded?: number };

/** Which assistant is calling: Claude's own key, `?as=claude` on the connector's URL, or Claude's client; ChatGPT otherwise. */
export function assistantName(req: Request, url: URL, used: KeyUsed = null): string {
  if (used === 'claude') return 'Claude';
  const as = (url.searchParams.get('as') || '').toLowerCase();
  if (as === 'claude') return 'Claude';
  if (as === 'chatgpt') return 'ChatGPT';
  return /claude|anthropic/i.test(req.headers.get('user-agent') || '') ? 'Claude' : 'ChatGPT';
}

function logs(s: State): Record<string, AssistantLog> {
  if (!s.assistants) s.assistants = s.assistant ? { ChatGPT: s.assistant } : {};
  return s.assistants;
}

/** Notes that an assistant checked in (call before save). */
function touch(s: State, name = 'ChatGPT', picksAdded = 0) {
  const now = new Date().toISOString();
  const all = logs(s);
  all[name] = { ...all[name], lastSeenAt: now };
  if (picksAdded > 0) Object.assign(all[name], { lastPicksAt: now, lastPicksAdded: picksAdded });
  if (name === 'ChatGPT') s.assistant = all[name];
}

const WEEK_MS = 7 * 86400_000;

/** One assistant (or all of them): when it last ran, and what happened to its video picks this week. */
function statusOf(log: AssistantLog | undefined, picks: Pick[], now: number) {
  const videos = picks.filter((p) => p.type === 'video');
  const week = videos.filter((p) => Date.parse(p.addedAt) >= now - WEEK_MS);
  const count = (st: Pick['status']) => week.filter((p) => p.status === st).length;
  // Picks sent before check-ins were recorded still count: the newest one says when picks last came.
  const newest = videos.reduce((m, p) => (p.addedAt > m ? p.addedAt : m), '');
  const logged = log?.lastPicksAt || '';
  const lastPicksAt = (newest > logged ? newest : logged) || undefined;
  const batch = videos.filter((p) => Math.abs(Date.parse(p.addedAt) - Date.parse(newest)) < 60_000).length;
  return {
    ...log,
    lastPicksAt,
    lastPicksAdded: lastPicksAt && lastPicksAt === logged ? log?.lastPicksAdded : batch || undefined,
    week: { sent: week.length, watched: count('watched'), dismissed: count('dismissed'), waiting: count('new') },
  };
}

/** How the assistants are doing, together and (in `by`) each on its own. */
export function assistantStatus(s: State, now = Date.now()) {
  const all = s.assistants || (s.assistant ? { ChatGPT: s.assistant } : {});
  const names = [...new Set([...Object.keys(all), ...s.picks.filter((p) => p.type === 'video').map((p) => p.source)])].filter(
    (n) => n === 'ChatGPT' || n === 'Claude' || all[n],
  );
  const by = Object.fromEntries(names.map((n) => [n, statusOf(all[n], s.picks.filter((p) => p.source === n), now)]));
  const latest = (k: 'lastSeenAt' | 'lastPicksAt') =>
    Object.values(all).reduce<string | undefined>((m, l) => (l[k] && (!m || l[k]! > m) ? l[k] : m), undefined);
  const newestLog = Object.values(all).find((l) => l.lastPicksAt && l.lastPicksAt === latest('lastPicksAt'));
  const together = statusOf({ lastSeenAt: latest('lastSeenAt'), lastPicksAt: latest('lastPicksAt'), lastPicksAdded: newestLog?.lastPicksAdded }, s.picks, now);
  if (!together.lastSeenAt) delete together.lastSeenAt;
  return { ...together, by };
}

type Prefs = {
  interests: string[];
  favoriteChannels: string[];
  liveTopics: string[];
  dislikedTopics: string[];
  blockedChannels: string[];
  blockedWords: string[];
  hideShorts?: boolean;
  updatedAt?: string;
};

const PREF_LISTS = ['interests', 'favoriteChannels', 'liveTopics', 'dislikedTopics', 'blockedChannels', 'blockedWords'] as const;
const LIMITS: Record<(typeof PREF_LISTS)[number], number> = {
  interests: 30,
  favoriteChannels: 30,
  liveTopics: 3, // each live topic costs a YouTube search (100 units) about every 90 minutes
  dislikedTopics: 50,
  blockedChannels: 100,
  blockedWords: 100,
};
const emptyPrefs = (): Prefs => ({ interests: [], favoriteChannels: [], liveTopics: [], dislikedTopics: [], blockedChannels: [], blockedWords: [] });
const CHANNEL_RE = /(UC[A-Za-z0-9_-]{22}|@[A-Za-z0-9._-]+)/;

const PATH = () =>
  `mytube/${createHash('sha256')
    .update(String(process.env.GOOGLE_CLIENT_SECRET || process.env.MYTUBE_API_KEY || 'mytube'))
    .digest('hex')
    .slice(0, 24)}/state.json`;

let access: 'private' | 'public' = 'private';

/** Finds the Blob key even if the store was connected with a custom prefix (e.g. MYTUBE_BLOB_READ_WRITE_TOKEN). */
function blobToken(): string | undefined {
  if (process.env.BLOB_READ_WRITE_TOKEN) return process.env.BLOB_READ_WRITE_TOKEN;
  return Object.entries(process.env).find(([k, v]) => k.endsWith('BLOB_READ_WRITE_TOKEN') && v)?.[1];
}

async function load(): Promise<State> {
  const token = blobToken();
  if (!token && !process.env.BLOB_STORE_ID) {
    const seen = Object.keys(process.env).filter((k) => /BLOB|STORAGE/i.test(k));
    throw new Error(
      `MyTube storage is not connected yet: no BLOB_READ_WRITE_TOKEN in this deployment (related variables seen: ${seen.join(', ') || 'none'}). ` +
        'In Vercel open the mytube project → Storage → connect the Blob store (all environments), then Redeploy.',
    );
  }
  for (const a of [access, access === 'private' ? 'public' : 'private'] as const) {
    try {
      const r = await get(PATH(), { access: a, useCache: false, ...(token ? { token } : {}) });
      access = a;
      if (!r || r.statusCode !== 200) return { picks: [] };
      const text = await new Response(r.stream).text();
      const s = JSON.parse(text) as State;
      return { ...s, picks: s.picks || [] };
    } catch (e) {
      const msg = String((e as Error).message || e);
      if (/not.?found/i.test(msg)) return { picks: [] };
      if (a !== access) throw e; // both access modes failed
    }
  }
  return { picks: [] };
}

async function save(s: State) {
  s.picks = s.picks
    .sort((a, b) => (a.addedAt < b.addedAt ? 1 : -1))
    .filter((p, i) => p.status === 'new' || i < 300)
    .slice(0, 400);
  const body = JSON.stringify(s);
  const token = blobToken();
  try {
    await put(PATH(), body, { access, addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json', ...(token ? { token } : {}) });
  } catch (e) {
    access = access === 'private' ? 'public' : 'private';
    await put(PATH(), body, { access, addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json', ...(token ? { token } : {}) });
  }
}

// ── auth ────────────────────────────────────────────────────

function sameSecret(got: string, want: string | undefined) {
  if (!want || want.length < 16) return false;
  const a = Buffer.from(createHash('sha256').update(got).digest('hex'));
  const b = Buffer.from(createHash('sha256').update(want).digest('hex'));
  return timingSafeEqual(a, b);
}

type KeyUsed = 'main' | 'claude' | null;
const keyGiven = (req: Request, url: URL) => {
  const auth = req.headers.get('authorization') || '';
  return (auth.startsWith('Bearer ') ? auth.slice(7) : '') || url.searchParams.get('key') || req.headers.get('x-api-key') || '';
};

/**
 * Which key the caller used: 'main' (MYTUBE_API_KEY, ChatGPT's), 'claude' (Claude's own: the one the
 * server made and Settings shows, or MYTUBE_CLAUDE_KEY), or null.
 */
async function whichKey(req: Request, url: URL): Promise<KeyUsed> {
  const got = keyGiven(req, url);
  if (sameSecret(got, process.env.MYTUBE_API_KEY)) return 'main';
  if (sameSecret(got, process.env.MYTUBE_CLAUDE_KEY)) return 'claude';
  if (got.length >= 16 && !got.startsWith('ya29.')) {
    const s = await load().catch(() => null);
    if (sameSecret(got, s?.claudeKey)) return 'claude';
  }
  return null;
}

const channelCache = new Map<string, string>();
/** The signed-in person's YouTube channel id (the app only has the YouTube scope, so this is who they are). */
async function channelOf(req: Request): Promise<string | null> {
  const auth = req.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ya29.')) return null;
  const tok = auth.slice(7);
  const hit = channelCache.get(tok);
  if (hit) return hit;
  const r = await fetch('https://www.googleapis.com/youtube/v3/channels?part=id&mine=true', { headers: { Authorization: auth } }).catch(() => null);
  if (!r?.ok) return null;
  const id = ((await r.json().catch(() => ({}))) as { items?: { id?: string }[] }).items?.[0]?.id;
  if (id) channelCache.set(tok, id);
  return id || null;
}

/**
 * Whether this signed-in person owns MyTube. MYTUBE_OWNER_CHANNEL wins if set; otherwise the first
 * channel to ask is remembered as the owner, so no one else signed in to the app sees Claude's key.
 */
async function isOwner(req: Request, s: State) {
  const ch = await channelOf(req);
  if (!ch) return false;
  const want = process.env.MYTUBE_OWNER_CHANNEL || s.ownerChannel;
  if (want) return want === ch;
  s.ownerChannel = ch;
  await save(s);
  return true;
}

/** The address to give Claude as a custom connector (makes Claude's key the first time). */
async function claudeConnector(s: State, origin: string, renew = false) {
  if (!s.claudeKey || renew) {
    s.claudeKey = randomBytes(24).toString('hex');
    await save(s);
  }
  return `${origin}/api/mcp?key=${s.claudeKey}`;
}

const tokenCache = new Map<string, number>();
/** The TV app proves itself with its Google sign-in token, issued to our own OAuth client. */
async function isTvApp(req: Request) {
  const auth = req.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ya29.')) return false;
  const tok = auth.slice(7);
  const hit = tokenCache.get(tok);
  if (hit && hit > Date.now()) return true;
  const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(tok)}`);
  if (!r.ok) return false;
  const info = (await r.json()) as { aud?: string; azp?: string; expires_in?: string };
  const ok = !!process.env.GOOGLE_CLIENT_ID && (info.aud === process.env.GOOGLE_CLIENT_ID || info.azp === process.env.GOOGLE_CLIENT_ID);
  if (ok) tokenCache.set(tok, Date.now() + Math.min(300, Number(info.expires_in || 60)) * 1000);
  return ok;
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

// ── picks logic (shared by REST and MCP) ───────────────────

function videoIdFrom(input: string | undefined): string | undefined {
  if (!input) return undefined;
  const s = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  const m = s.match(/(?:v=|youtu\.be\/|shorts\/|live\/|embed\/)([A-Za-z0-9_-]{11})/);
  return m?.[1];
}

type PickInput = { video?: string; video_id?: string; url?: string; search_query?: string; query?: string; title?: string; reason?: string };

async function addPicks(items: PickInput[], source: string) {
  const s = await load();
  const added: Pick[] = [];
  const skipped: string[] = [];
  for (const it of items.slice(0, 25)) {
    const videoId = videoIdFrom(it.video_id || it.video || it.url);
    const query = (it.search_query || it.query || '').trim().slice(0, 120);
    if (!videoId) {
      skipped.push(
        query
          ? `"${query}": send specific YouTube videos, not searches (they appear in the viewer's video list)`
          : `not a YouTube video: ${JSON.stringify(it).slice(0, 80)}`,
      );
      continue;
    }
    const dup = s.picks.find((p) => (videoId ? p.videoId === videoId : p.query?.toLowerCase() === query.toLowerCase()));
    const watched = videoId && s.profile?.recent.some((r) => r.id === videoId && r.watchedPct >= 50);
    if (dup || watched) {
      skipped.push(`${videoId || query}: already ${watched ? 'watched' : 'suggested'}`);
      continue;
    }
    const p: Pick = {
      id: randomUUID().slice(0, 8),
      type: videoId ? 'video' : 'search',
      videoId,
      query: videoId ? undefined : query,
      title: it.title?.slice(0, 200),
      reason: it.reason?.slice(0, 300),
      source: source.slice(0, 40),
      addedAt: new Date().toISOString(),
      status: 'new',
    };
    s.picks.unshift(p);
    added.push(p);
  }
  touch(s, source, added.length);
  await save(s);
  return { added: added.length, skipped, pending: s.picks.filter((p) => p.status === 'new').length };
}

type LiveInput = { channel?: string; url?: string; label?: string; reason?: string; until?: string };

async function addLiveWatches(items: LiveInput[], source: string) {
  const s = await load();
  const added: Pick[] = [];
  const skipped: string[] = [];
  for (const it of items.slice(0, 20)) {
    const channel = (it.channel || it.url || '').trim().slice(0, 200);
    if (!/(UC[A-Za-z0-9_-]{22}|@[A-Za-z0-9._-]+)/.test(channel)) {
      skipped.push(`not a YouTube channel (use @handle, channel URL or UC… id): ${channel.slice(0, 60)}`);
      continue;
    }
    const key = channel.toLowerCase();
    const existing = s.picks.find((p) => p.type === 'live_channel' && p.status === 'new' && p.channel?.toLowerCase() === key);
    if (existing) {
      existing.until = it.until || existing.until;
      existing.reason = it.reason?.slice(0, 300) || existing.reason;
      existing.title = it.label?.slice(0, 120) || existing.title;
      skipped.push(`${channel}: already watched, updated`);
      continue;
    }
    const p: Pick = {
      id: randomUUID().slice(0, 8),
      type: 'live_channel',
      channel,
      title: it.label?.slice(0, 120),
      reason: it.reason?.slice(0, 300),
      until: it.until,
      source: source.slice(0, 40),
      addedAt: new Date().toISOString(),
      status: 'new',
    };
    s.picks.unshift(p);
    added.push(p);
  }
  touch(s, source);
  await save(s);
  return {
    added: added.length,
    skipped,
    watching: s.picks.filter((p) => p.type === 'live_channel' && p.status === 'new').map((p) => p.channel),
  };
}

async function stopLiveWatches(channels: string[]) {
  const s = await load();
  const want = new Set(channels.map((c) => c.trim().toLowerCase()));
  let n = 0;
  for (const p of s.picks) if (p.type === 'live_channel' && p.status === 'new' && want.has((p.channel || '').toLowerCase())) (p.status = 'dismissed'), n++;
  if (n) await save(s);
  return { stopped: n };
}

type PrefsInput = {
  hide_shorts?: boolean | null;
  reset?: boolean;
} & Partial<Record<`${'add' | 'remove'}_${'interests' | 'favorite_channels' | 'live_topics' | 'disliked_topics' | 'blocked_channels' | 'blocked_words'}`, string[]>>;

const KEYS: Record<string, (typeof PREF_LISTS)[number]> = {
  interests: 'interests',
  favorite_channels: 'favoriteChannels',
  live_topics: 'liveTopics',
  disliked_topics: 'dislikedTopics',
  blocked_channels: 'blockedChannels',
  blocked_words: 'blockedWords',
};

function cleanItem(list: (typeof PREF_LISTS)[number], raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().replace(/\s+/g, ' ').slice(0, 80);
  if (!v) return undefined;
  if (list === 'favoriteChannels') return v.match(CHANNEL_RE)?.[1];
  if (list === 'blockedChannels') return v; // id, @handle or exact channel name
  return v.toLowerCase();
}

async function updatePreferences(input: PrefsInput, who?: string) {
  const s = await load();
  const prefs: Prefs = input.reset ? emptyPrefs() : { ...emptyPrefs(), ...s.preferences };
  const notes: string[] = [];
  for (const [name, list] of Object.entries(KEYS)) {
    const add = (input as Record<string, unknown>)[`add_${name}`];
    const remove = (input as Record<string, unknown>)[`remove_${name}`];
    if (Array.isArray(remove)) {
      const rm = new Set(remove.map((x) => cleanItem(list, x)?.toLowerCase()).filter(Boolean));
      prefs[list] = prefs[list].filter((x) => !rm.has(x.toLowerCase()));
    }
    if (Array.isArray(add)) {
      for (const raw of add) {
        const v = cleanItem(list, raw);
        if (!v) {
          notes.push(list === 'favoriteChannels' ? `${String(raw).slice(0, 60)}: use a YouTube @handle, channel URL or UC… id` : `ignored: ${String(raw).slice(0, 60)}`);
          continue;
        }
        if (!prefs[list].some((x) => x.toLowerCase() === v.toLowerCase())) prefs[list].push(v);
      }
      if (prefs[list].length > LIMITS[list]) {
        notes.push(`${name}: kept the newest ${LIMITS[list]}`);
        prefs[list] = prefs[list].slice(-LIMITS[list]);
      }
    }
  }
  if (input.hide_shorts === null) delete prefs.hideShorts;
  else if (typeof input.hide_shorts === 'boolean') prefs.hideShorts = input.hide_shorts;
  prefs.updatedAt = new Date().toISOString();
  s.preferences = prefs;
  if (who) touch(s, who);
  await save(s);
  return { preferences: prefs, notes };
}

function viewerSummary(s: State, name = 'ChatGPT') {
  const p = s.profile;
  const pickOutcome = (x: Pick) => {
    const w = x.videoId ? p?.recent.find((r) => r.id === x.videoId) : undefined;
    return {
      video_id: x.videoId,
      search: x.query,
      title: x.title,
      status: x.status,
      added: x.addedAt,
      ...(w ? { watched_pct: w.watchedPct, ...(w.liked ? { liked: true } : {}) } : {}),
    };
  };
  return {
    note: p
      ? 'Taste profile learned from what the viewer watches in MyTube (watch time, likes, "not interested"). Recommend YouTube videos they have not seen.'
      : 'The TV app has not synced a profile yet. Recommend broadly and check back later.',
    profile_updated: p?.updatedAt,
    videos_watched_in_mytube: p?.watches ?? 0,
    favourite_channels: p?.topChannels.slice(0, 15).map((c) => c.title) ?? [],
    favourite_topics: p?.topTopics.slice(0, 25) ?? [],
    recently_watched: p?.recent.slice(0, 25) ?? [],
    dislikes: { blocked_channels: p?.blockedChannels ?? [], blocked_words: p?.blockedKeywords ?? [], hides_shorts: p?.hideShorts ?? false },
    preferences_you_set: s.preferences ?? emptyPrefs(),
    live_channels_watched: s.picks
      .filter((p) => p.type === 'live_channel' && p.status === 'new')
      .map((p) => ({ channel: p.channel, label: p.title, until: p.until })),
    your_previous_picks: s.picks.filter((x) => x.type !== 'live_channel' && x.source === name).slice(0, 30).map(pickOutcome),
    your_picks_this_week: assistantStatus(s).by[name]?.week ?? { sent: 0, watched: 0, dismissed: 0, waiting: 0 },
    // Another assistant sends picks too: don't repeat these, and learn from what the viewer watched.
    other_assistants_picks: s.picks
      .filter((x) => x.type === 'video' && x.source !== name)
      .slice(0, 30)
      .map((x) => ({ from: x.source, ...pickOutcome(x) })),
  };
}

// ── MCP (Streamable HTTP, stateless JSON responses) ─────────

/** What an assistant can ask the TV to do, and the remote command each one sends. */
const TV_ACTIONS: Record<string, 'open' | 'queue' | 'pause' | 'play' | 'toggle' | 'seek' | 'next'> = { play: 'open', queue: 'queue', pause: 'pause', resume: 'play', toggle: 'toggle', seek: 'seek', next: 'next' };

const TOOLS = [
  {
    name: 'get_viewer_profile',
    title: 'Get viewer taste profile',
    description:
      "Returns what the MyTube viewer likes: favourite channels and topics, recently watched videos with how much they watched, what they disliked, and the picks you already sent (with status new/watched/dismissed, how much of each was watched and whether it was liked), and picks another assistant sent. Call this first, then find new YouTube videos they'd enjoy.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'recommend_videos',
    title: 'Send video picks to the TV',
    description:
      "Adds YouTube videos to the viewer's MyTube video list (TV and phone), merged with their subscriptions: about one in every three videos comes from you. Each item must be a specific YouTube video (URL or 11-character id). Send 5-10 per run. Only send videos genuinely likely to interest them; skip anything already watched or already suggested.",
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: {
            type: 'object',
            properties: {
              url: { type: 'string', description: 'YouTube video URL or id' },
              title: { type: 'string', description: 'Video title' },
              reason: { type: 'string', description: 'One short sentence: why this fits the viewer (kept for your own records)' },
            },
            required: ['url'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'watch_channel_live',
    title: 'Feature a channel\'s live streams',
    description:
      "Tells MyTube to watch YouTube channels for live (and soon-starting) broadcasts and add them to the viewer's video list, where they are ranked like any other video (no special place at the top). Use for official channels that stream events the viewer cares about (e.g. major chess tournaments). Give the channel as @handle, channel URL or UC… id; optionally an end date when the event is over. The app only marks something LIVE when YouTube reports it as live, so replays are never shown as live.",
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: {
            type: 'object',
            properties: {
              channel: { type: 'string', description: 'YouTube channel: @handle, channel URL or UC… id' },
              label: { type: 'string', description: 'Short label, e.g. "Total Chess World Championship Tour"' },
              reason: { type: 'string', description: 'Why the viewer would care' },
              until: { type: 'string', description: 'ISO date after which to stop featuring (optional)' },
            },
            required: ['channel'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'update_viewer_preferences',
    title: 'Update the viewer\'s MyTube preferences',
    description:
      "Changes what MyTube shows the viewer. Interests are searched for and ranked higher; favourite channels' new uploads are added; live topics are searched on YouTube for streams that are live right now (about every 90 minutes, max 3 topics) and ranked with the other videos; disliked topics and blocked channels/words are hidden; hide_shorts hides videos of 3 minutes or less. Use add_* / remove_* lists (only the changes), hide_shorts true/false (null = back to the viewer's own setting), or reset: true to clear everything you set before. Returns the full current preferences.",
    inputSchema: {
      type: 'object',
      properties: {
        add_interests: { type: 'array', items: { type: 'string' }, description: 'Short search phrases of 1-4 words, e.g. "chess", "queen\'s gambit", "james webb telescope". Never sentences. Max 30 kept.' },
        remove_interests: { type: 'array', items: { type: 'string' } },
        add_favorite_channels: { type: 'array', items: { type: 'string' }, description: 'YouTube @handle, channel URL or UC… id. Add the 2-3 best channels for each interest: their new uploads are followed cheaply. Max 30 kept.' },
        remove_favorite_channels: { type: 'array', items: { type: 'string' } },
        add_live_topics: { type: 'array', items: { type: 'string' }, description: 'Search phrases for live streams, e.g. "chess tournament live"' },
        remove_live_topics: { type: 'array', items: { type: 'string' } },
        add_disliked_topics: { type: 'array', items: { type: 'string' }, description: 'Hidden when all words appear in a title/tags, e.g. "celebrity gossip"' },
        remove_disliked_topics: { type: 'array', items: { type: 'string' } },
        add_blocked_channels: { type: 'array', items: { type: 'string' }, description: 'Channel id, @handle or exact name' },
        remove_blocked_channels: { type: 'array', items: { type: 'string' } },
        add_blocked_words: { type: 'array', items: { type: 'string' }, description: 'Hide videos whose title contains these words' },
        remove_blocked_words: { type: 'array', items: { type: 'string' } },
        hide_shorts: { type: ['boolean', 'null'] },
        reset: { type: 'boolean', description: 'Clear all preferences you set before applying the rest' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'stop_watching_channel_live',
    title: 'Stop featuring a channel\'s live streams',
    description: 'Removes channels previously added with watch_channel_live.',
    inputSchema: {
      type: 'object',
      properties: { channels: { type: 'array', items: { type: 'string' }, minItems: 1 } },
      required: ['channels'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_now_playing',
    title: "See what's playing on the TV or phone",
    description:
      "What MyTube is playing right now on the viewer's TV and on their phone: the video, its channel, whether it's playing or paused, and the current position (e.g. 12:34). watching_on says which screen they're using. Use it when the viewer asks about what they're watching (\"who is this?\", \"what opening is this?\", \"what did he just say?\"): look the video up at that minute (its title, description, chapters, transcript or coverage on the web) to answer.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'control_player',
    title: 'Play, queue, pause or seek on the TV or phone',
    description:
      "Controls MyTube on the viewer's TV or phone. Only use it when the viewer asks you to. Actions: play (start a video now; needs video, optional start_seconds), queue (add a video to play next; needs video), pause, resume, toggle, seek (jump by seconds, e.g. 30 or -10), next (skip to the next video). video is a YouTube link or id. screen: 'tv', 'phone', or 'auto' (default: the screen they're watching on, else the TV); use 'tv' when they say \"on the TV\". To find something to play, search the web for the best YouTube video first.",
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: Object.keys(TV_ACTIONS) },
        video: { type: 'string', description: 'YouTube link or video id (for play and queue)' },
        start_seconds: { type: 'integer', minimum: 0, description: 'Where to start (for play)' },
        seconds: { type: 'integer', description: 'How far to jump, negative to go back (for seek)' },
        screen: { type: 'string', enum: ['auto', 'tv', 'phone'] },
      },
      required: ['action'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

async function mcp(req: Request, url: URL) {
  if (req.method === 'GET') return new Response('MyTube MCP server. Use POST (Streamable HTTP).', { status: 405, headers: { Allow: 'POST' } });
  if (req.method === 'DELETE') return new Response(null, { status: 204 });
  const used = await whichKey(req, url);
  if (!used) return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: add ?key=YOUR_MYTUBE_API_KEY to the URL' } }, 401);

  const who = assistantName(req, url, used);
  const body = await req.json().catch(() => null);
  const msgs = Array.isArray(body) ? body : [body];
  const out: unknown[] = [];
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue;
    const { id, method, params } = m as { id?: string | number; method?: string; params?: any };
    if (id === undefined || id === null) continue; // notification
    const reply = (result: unknown) => out.push({ jsonrpc: '2.0', id, result });
    const fail = (code: number, message: string) => out.push({ jsonrpc: '2.0', id, error: { code, message } });
    try {
      if (method === 'initialize') {
        reply({
          protocolVersion: params?.protocolVersion || '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: 'mytube',
            title: 'MyTube TV',
            version: '1.3.0',
            icons: [
              { src: `${url.origin}/icon-512.png`, mimeType: 'image/png', sizes: ['512x512'] },
              { src: `${url.origin}/icon-192.png`, mimeType: 'image/png', sizes: ['192x192'] },
            ],
          },
          instructions:
            "MyTube is the viewer's personal YouTube app (TV and phone). MyTube can only afford a few YouTube searches a day, so YOU are its discovery engine. On each run: (1) call get_viewer_profile; (2) search the web for specific, recent, high-quality YouTube videos across the viewer's interests and favourite topics, rotating through different interests each run; (3) call recommend_videos with 5-10 picks (a short reason each), never resending anything already watched or suggested (another assistant may send picks too: other_assistants_picks lists them). Your previous picks show how much of each was watched and whether it was liked: send more like the ones that landed. Your picks are merged with the viewer's subscriptions (about one in three videos). For live events the viewer cares about (major tournaments, premieres), call watch_channel_live with the official broadcaster's channel. With update_viewer_preferences: keep interests as short search phrases of 1-4 words (e.g. 'queen's gambit', 'james webb telescope', never sentences), and for each interest add its 2-3 best YouTube channels as favourite channels, because MyTube follows favourite channels' uploads at almost no cost. Quality over quantity. When the viewer talks to you about what they're watching (on the TV or the phone), call get_now_playing; when they ask you to put something on, pause or skip, use control_player.",
        });
      } else if (method === 'ping') reply({});
      else if (method === 'tools/list') reply({ tools: TOOLS });
      else if (method === 'tools/call') {
        const name = params?.name;
        const args = params?.arguments || {};
        let result: unknown;
        if (name === 'get_viewer_profile') {
          const s = await load();
          touch(s, who);
          await save(s);
          result = viewerSummary(s, who);
        }
        else if (name === 'recommend_videos') result = await addPicks(Array.isArray(args.items) ? args.items : [], who);
        else if (name === 'watch_channel_live') result = await addLiveWatches(Array.isArray(args.items) ? args.items : [], who);
        else if (name === 'stop_watching_channel_live') result = await stopLiveWatches(Array.isArray(args.channels) ? args.channels : []);
        else if (name === 'update_viewer_preferences') result = await updatePreferences(args, who);
        else if (name === 'get_now_playing') result = await nowPlaying();
        else if (name === 'control_player') result = await controlPlayer(args);
        // The first names, from when only the TV could be seen (a chat may still have them).
        else if (name === 'get_tv_now_playing') {
          const n = await nowPlaying();
          result = n.tv ? { tv_on: true, ...n.tv } : { tv_on: false, note: "Nothing is playing in MyTube on the TV right now (or it hasn't been open in the last 10 minutes)." };
        } else if (name === 'control_tv') result = await controlPlayer(args, 'tv');
        else {
          fail(-32602, `Unknown tool: ${name}`);
          continue;
        }
        reply({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: false });
      } else if (method === 'resources/list') reply({ resources: [] });
      else if (method === 'prompts/list') reply({ prompts: [] });
      else fail(-32601, `Method not found: ${method}`);
    } catch (e) {
      reply({ content: [{ type: 'text', text: `Error: ${(e as Error).message}` }], isError: true });
    }
  }
  if (!out.length) return new Response(null, { status: 202 });
  return json(Array.isArray(body) ? out : out[0]);
}

// ── REST ────────────────────────────────────────────────────

async function picks(req: Request, url: URL) {
  const used = await whichKey(req, url);
  const key = used !== null;
  const tv = key ? false : await isTvApp(req);
  if (!key && !tv) return json({ error: 'unauthorized' }, 401);
  const s = await load();
  if (req.method === 'GET') {
    const all = url.searchParams.get('all') === '1';
    const now = new Date().toISOString();
    const visible = s.picks.filter((p) => all || (p.status === 'new' && !(p.until && p.until < now)));
    return json({
      picks: visible,
      preferences: s.preferences ?? emptyPrefs(),
      assistant: assistantStatus(s),
      profile: key ? viewerSummary(s, assistantName(req, url, used)) : undefined,
      connectors: tv && url.searchParams.get('connectors') === '1' && (await isOwner(req, s))
        ? { claude: await claudeConnector(s, url.origin) }
        : undefined,
    });
  }
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);
  const body = (await req.json().catch(() => ({}))) as { action?: string; id?: string; videoId?: string; items?: PickInput[] } & PickInput;
  if (body.action === 'reset_preferences') return json(await updatePreferences({ reset: true }));
  if (body.action === 'new_claude_address') {
    if (!tv || !(await isOwner(req, s))) return json({ error: 'only the owner can do that' }, 403);
    return json({ connectors: { claude: await claudeConnector(s, url.origin, true) } });
  }
  if (body.action === 'update_preferences') {
    if (!key) return json({ error: 'updating preferences needs the API key' }, 401);
    return json(await updatePreferences(body as PrefsInput, assistantName(req, url, used)));
  }
  if (body.action === 'dismiss' || body.action === 'watched') {
    let n = 0;
    for (const p of s.picks) {
      if ((body.id && p.id === body.id) || (body.videoId && p.videoId === body.videoId)) {
        p.status = body.action === 'dismiss' ? 'dismissed' : 'watched';
        n++;
      }
    }
    if (n) await save(s);
    return json({ updated: n });
  }
  if (!key) return json({ error: 'adding picks needs the API key' }, 401);
  if (body.action === 'watch_live') return json(await addLiveWatches((body as any).items || [body], url.searchParams.get('source') || assistantName(req, url, used)));
  const items = Array.isArray(body.items) ? body.items : [body];
  return json(await addPicks(items, url.searchParams.get('source') || assistantName(req, url, used)));
}

async function sync(req: Request) {
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);
  if (!(await isTvApp(req))) return json({ error: 'unauthorized' }, 401);
  const body = (await req.json().catch(() => null)) as State['profile'] | null;
  if (!body) return json({ error: 'bad body' }, 400);
  const s = await load();
  s.profile = {
    updatedAt: new Date().toISOString(),
    watches: Number(body.watches) || 0,
    topChannels: (body.topChannels || []).slice(0, 30),
    topTopics: (body.topTopics || []).slice(0, 50),
    recent: (body.recent || []).slice(0, 60),
    hideShorts: !!body.hideShorts,
    blockedChannels: (body.blockedChannels || []).slice(0, 100),
    blockedKeywords: (body.blockedKeywords || []).slice(0, 100),
  };
  // Picks the viewer has since watched or rejected on the TV.
  for (const p of s.picks) {
    if (p.status !== 'new' || !p.videoId) continue;
    const r = s.profile.recent.find((w) => w.id === p.videoId);
    if (r?.notInterested) p.status = 'dismissed';
    else if (r && r.watchedPct >= 30) p.status = 'watched';
  }
  await save(s);
  return json({ ok: true, pending: s.picks.filter((p) => p.status === 'new').length });
}

// ── Phone as a remote: the phone leaves commands, the TV picks them up ──
// Kept in their own tiny files so the TV's frequent checks stay cheap.
export const REMOTE_TYPES = ['open', 'queue', 'toggle', 'play', 'pause', 'seek', 'next', 'hello'] as const;
type RemoteType = (typeof REMOTE_TYPES)[number];
type RemoteCommand = { id: string; type: RemoteType; videoId?: string; start?: number; by?: number; at: number };
/** What the TV is playing, as it last told us. */
type TvStatus = { videoId?: string; title?: string; channelTitle?: string; playing?: boolean; pos?: number; dur?: number; queued?: number; at: number };
export const REMOTE_TTL_MS = 2 * 60_000; // a video the TV hasn't picked up in 2 minutes is dropped
export const CONTROL_TTL_MS = 30_000; // a pause or a skip that old is no use any more
export const TV_STATUS_TTL_MS = 10 * 60_000;
const REMOTE_KEEP = 20;
/** The screens Claude can see and control. The TV's files keep their old names. */
type Screen = 'tv' | 'phone';
const SCREENS: Screen[] = ['tv', 'phone'];
const REMOTE_PATH = (d: Screen = 'tv') => PATH().replace(/state\.json$/, d === 'tv' ? 'remote.json' : 'remote-phone.json');
const TV_PATH = (d: Screen = 'tv') => PATH().replace(/state\.json$/, d === 'tv' ? 'remote-tv.json' : 'remote-phone-status.json');
const screenOf = (url: URL): Screen => (url.searchParams.get('device') === 'phone' ? 'phone' : 'tv');

async function readJson<T>(path: string): Promise<T | null> {
  const token = blobToken();
  try {
    const r = await get(path, { access, useCache: false, ...(token ? { token } : {}) });
    if (!r || r.statusCode !== 200) return null;
    return JSON.parse(await new Response(r.stream).text()) as T;
  } catch {
    return null;
  }
}
async function writeJson(path: string, data: unknown) {
  const token = blobToken();
  await put(path, JSON.stringify(data), {
    access, addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json', ...(token ? { token } : {}),
  });
}

const fresh = (c: RemoteCommand, now: number) =>
  now - c.at < (c.type === 'open' || c.type === 'queue' ? REMOTE_TTL_MS : CONTROL_TTL_MS);

async function readCommands(d: Screen = 'tv'): Promise<RemoteCommand[]> {
  const f = await readJson<{ commands?: RemoteCommand[] } & Partial<RemoteCommand>>(REMOTE_PATH(d));
  if (!f) return [];
  if (Array.isArray(f.commands)) return f.commands;
  // The file from before the remote: a single "Play on TV" command.
  return f.id && f.videoId ? [{ id: f.id, type: 'open', videoId: f.videoId, start: f.start || 0, at: f.at || 0 }] : [];
}

/** Leaves a command for the TV (from the phone or an assistant). */
async function pushCommand(body: { type?: string; videoId?: string; start?: number; by?: number }, d: Screen = 'tv'): Promise<{ id: string } | { error: string }> {
  const now = Date.now();
  const type = (body.type || 'open') as RemoteType;
  if (!REMOTE_TYPES.includes(type)) return { error: 'unknown command' };
  const cmd: RemoteCommand = { id: Math.random().toString(36).slice(2, 10), type, at: now };
  if (type === 'open' || type === 'queue') {
    const videoId = videoIdFrom(body.videoId);
    if (!videoId) return { error: 'videoId needed' };
    cmd.videoId = videoId;
    if (type === 'open') cmd.start = Math.max(0, Math.floor(Number(body.start) || 0));
  }
  if (type === 'seek') {
    const by = Math.round(Number(body.by));
    if (!by) return { error: 'by needed' };
    cmd.by = Math.max(-3600, Math.min(3600, by));
  }
  const commands = [...(await readCommands(d)).filter((c) => fresh(c, now)), cmd].slice(-REMOTE_KEEP);
  await writeJson(REMOTE_PATH(d), { commands });
  return { id: cmd.id };
}

const clock = (sec: number) => {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), x = sec % 60;
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(x).padStart(2, '0')}`;
};

/** What one screen is playing, for an assistant: the position is worked out from its last report. */
async function playingOn(d: Screen, now: number) {
  const tv = await readJson<TvStatus>(TV_PATH(d));
  if (!tv || now - tv.at >= TV_STATUS_TTL_MS || !tv.videoId) return null;
  const moved = tv.playing ? Math.floor((now - tv.at) / 1000) : 0;
  const pos = Math.min(tv.dur || Infinity, (tv.pos || 0) + moved);
  return {
    playing: !!tv.playing,
    video: {
      id: tv.videoId,
      title: tv.title,
      channel: tv.channelTitle,
      url: `https://www.youtube.com/watch?v=${tv.videoId}&t=${pos}s`,
    },
    position_seconds: pos,
    position: clock(pos),
    duration_seconds: tv.dur || undefined,
    duration: tv.dur ? clock(tv.dur) : undefined,
    queued: tv.queued || 0,
    reported_seconds_ago: Math.floor((now - tv.at) / 1000),
    at: tv.at,
  };
}

/** What the TV and the phone are playing, and which one the viewer is watching on. */
export async function nowPlaying(now = Date.now()) {
  const [tv, phone] = await Promise.all(SCREENS.map((d) => playingOn(d, now)));
  // Watching on: the screen that's playing (the newest if both are), else the one used last.
  const pick = (xs: [Screen, Awaited<ReturnType<typeof playingOn>>][]) =>
    xs.filter(([, x]) => x).sort((p, q) => q[1]!.at - p[1]!.at)[0]?.[0] ?? null;
  const both: [Screen, Awaited<ReturnType<typeof playingOn>>][] = [['tv', tv], ['phone', phone]];
  const watching_on = pick(both.filter(([, x]) => x?.playing)) ?? pick(both);
  const clean = (x: typeof tv) => (x ? (({ at, ...rest }) => rest)(x) : null);
  return {
    watching_on,
    tv: clean(tv),
    phone: clean(phone),
    note: watching_on ? undefined : "Nothing is playing in MyTube on the TV or the phone right now (or it hasn't been open in the last 10 minutes).",
  };
}

/** An assistant playing, queueing, pausing or seeking on the TV or the phone. */
async function controlPlayer(args: { action?: string; video?: string; start_seconds?: number; seconds?: number; screen?: string }, fixed?: Screen) {
  const type = TV_ACTIONS[String(args.action || '')];
  if (!type) throw new Error(`action must be one of: ${Object.keys(TV_ACTIONS).join(', ')}`);
  const now = await nowPlaying();
  const screen: Screen = fixed ?? (args.screen === 'tv' || args.screen === 'phone' ? args.screen : now.watching_on ?? 'tv');
  const sent = await pushCommand({ type, videoId: args.video, start: args.start_seconds, by: args.seconds }, screen);
  if ('error' in sent) throw new Error(sent.error === 'videoId needed' ? 'video (a YouTube link or id) is needed' : sent.error === 'by needed' ? 'seconds (e.g. 30 or -10) is needed' : sent.error);
  const on = !!now[screen];
  const name = screen === 'tv' ? 'the TV' : 'the phone';
  return {
    sent: true,
    action: args.action,
    screen,
    open_on_screen: on,
    tv_on: screen === 'tv' ? on : undefined,
    note: on
      ? `${name[0].toUpperCase()}${name.slice(1)} picks this up within a few seconds.`
      : `MyTube doesn't seem to be open on ${name}. It will act on this if it's opened within ` +
        (type === 'open' || type === 'queue' ? '2 minutes.' : '30 seconds.'),
  };
}

async function remote(req: Request, url: URL) {
  if (!(await isTvApp(req))) return json({ error: 'unauthorized' }, 401);
  const d = screenOf(url);
  const now = Date.now();
  if (req.method === 'POST') {
    const body = (await req.json().catch(() => ({}))) as {
      type?: string; videoId?: string; start?: number; by?: number; status?: Partial<TvStatus>;
    };
    if (body.status && typeof body.status === 'object') {
      // The TV saying what it's playing.
      const st = body.status;
      const num = (x: unknown) => (Number.isFinite(Number(x)) ? Math.max(0, Math.floor(Number(x))) : undefined);
      const status: TvStatus = {
        videoId: videoIdFrom(st.videoId),
        title: typeof st.title === 'string' ? st.title.slice(0, 200) : undefined,
        channelTitle: typeof st.channelTitle === 'string' ? st.channelTitle.slice(0, 100) : undefined,
        playing: !!st.playing,
        pos: num(st.pos),
        dur: num(st.dur),
        queued: num(st.queued),
        at: now,
      };
      await writeJson(TV_PATH(d), status);
      return json({ ok: true });
    }
    const sent = await pushCommand(body, d);
    if ('error' in sent) return json({ error: sent.error }, 400);
    return json({ ok: true, id: sent.id });
  }
  const [all, tv] = await Promise.all([readCommands(d), readJson<TvStatus>(TV_PATH(d))]);
  const commands = all.filter((c) => fresh(c, now));
  // `command`: the newest video to play, for TVs still running the app from before the remote.
  const command = [...commands].reverse().find((c) => c.type === 'open') || null;
  return json({ command, commands, tv: tv && now - tv.at < TV_STATUS_TTL_MS ? tv : null });
}

// ── Watch later: one list shared by the TV and the phone ──
type SavedItem = { id: string; at: number };
export const SAVED_MAX = 500;
const SAVED_PATH = () => PATH().replace(/state\.json$/, 'saved.json');

async function saved(req: Request) {
  if (!(await isTvApp(req))) return json({ error: 'unauthorized' }, 401);
  const f = (await readJson<{ items?: SavedItem[] }>(SAVED_PATH())) || {};
  let items = Array.isArray(f.items) ? f.items : [];
  if (req.method === 'POST') {
    const body = (await req.json().catch(() => ({}))) as { action?: string; videoId?: string };
    const videoId = videoIdFrom(body.videoId);
    if (!videoId) return json({ error: 'videoId needed' }, 400);
    if (body.action !== 'add' && body.action !== 'remove') return json({ error: 'action must be add or remove' }, 400);
    items = items.filter((w) => w.id !== videoId);
    if (body.action === 'add') items = [{ id: videoId, at: Date.now() }, ...items].slice(0, SAVED_MAX);
    await writeJson(SAVED_PATH(), { items });
  }
  return json({ items });
}

// ── Watch history shared by the TV and the phone ──
// Merge rules match src/history.ts mergeWatches (functions here can't import from src/).
type HWatch = { id: string; at: number; sec?: number; dur?: number; opens?: number; [k: string]: unknown };
type HistoryFile = { items: HWatch[]; cleared: number };
const HISTORY_MAX = 800;
/** Devices' clocks can differ a little: resend a few minutes of overlap. */
const HISTORY_OVERLAP_MS = 10 * 60_000;
const HISTORY_PATH = () => PATH().replace(/state\.json$/, 'history.json');

export function mergeHistory(a: HWatch[], b: HWatch[]): HWatch[] {
  const map = new Map<string, HWatch>();
  for (const w of [...a, ...b]) {
    if (!w || typeof w.id !== 'string' || typeof w.at !== 'number') continue;
    const prev = map.get(w.id);
    if (!prev) {
      map.set(w.id, w);
      continue;
    }
    const [older, newer] = prev.at > w.at ? [w, prev] : [prev, w];
    map.set(w.id, {
      ...older,
      ...newer,
      sec: Math.max(older.sec || 0, newer.sec || 0),
      dur: Math.max(older.dur || 0, newer.dur || 0),
      ...(older.opens || newer.opens ? { opens: Math.max(older.opens || 0, newer.opens || 0) } : {}),
    });
  }
  return [...map.values()].sort((x, y) => y.at - x.at).slice(0, HISTORY_MAX);
}

async function readHistory(): Promise<HistoryFile> {
  const token = blobToken();
  try {
    const r = await get(HISTORY_PATH(), { access, useCache: false, ...(token ? { token } : {}) });
    if (!r || r.statusCode !== 200) return { items: [], cleared: 0 };
    const f = JSON.parse(await new Response(r.stream).text()) as HistoryFile;
    return { items: f.items || [], cleared: f.cleared || 0 };
  } catch {
    return { items: [], cleared: 0 };
  }
}

async function writeHistory(f: HistoryFile) {
  const token = blobToken();
  await put(HISTORY_PATH(), JSON.stringify(f), {
    access, addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json', ...(token ? { token } : {}),
  });
}

async function history(req: Request) {
  if (!(await isTvApp(req))) return json({ error: 'unauthorized' }, 401);
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405);
  const body = (await req.json().catch(() => ({}))) as { items?: HWatch[]; since?: number; action?: string };
  const f = await readHistory();
  if (body.action === 'clear') {
    const cleared = Date.now();
    await writeHistory({ items: [], cleared });
    return json({ items: [], cleared });
  }
  const incoming = (Array.isArray(body.items) ? body.items : []).filter((w) => !f.cleared || w.at > f.cleared).slice(0, HISTORY_MAX);
  if (incoming.length) {
    f.items = mergeHistory(f.items, incoming);
    await writeHistory(f);
  }
  const since = Number(body.since) || 0;
  const items = since ? f.items.filter((w) => w.at > since - HISTORY_OVERLAP_MS) : f.items;
  return json({ items, cleared: f.cleared });
}

async function handle(req: Request) {
  const url = new URL(req.url);
  const route = url.searchParams.get('r') || url.pathname.split('/').pop();
  try {
    if (route === 'mcp') return await mcp(req, url);
    if (route === 'picks') return await picks(req, url);
    if (route === 'sync') return await sync(req);
    if (route === 'remote') return await remote(req, url);
    if (route === 'history') return await history(req);
    if (route === 'saved') return await saved(req);
    return json({ error: 'not found' }, 404);
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
}

export const GET = handle;
export const POST = handle;
export const DELETE = handle;

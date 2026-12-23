// @vitest-environment node
// The assistant hub (/api/mcp, /api/picks, /api/sync) with storage replaced by memory.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();
vi.mock('@vercel/blob', () => ({
  put: vi.fn(async (path: string, body: string) => {
    store.set(path, body);
    return { url: `mem://${path}` };
  }),
  get: vi.fn(async (path: string) => {
    if (!store.has(path)) return null;
    return { statusCode: 200, stream: new Response(store.get(path)).body };
  }),
}));

const KEY = 'k'.repeat(32);
let hub: typeof import('../api/hub');

beforeEach(async () => {
  store.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.stubEnv('MYTUBE_API_KEY', KEY);
  vi.stubEnv('GOOGLE_CLIENT_ID', 'client-123');
  vi.stubEnv('GOOGLE_CLIENT_SECRET', 'secret');
  vi.stubEnv('BLOB_READ_WRITE_TOKEN', '');
  vi.stubEnv('BLOB_STORE_ID', 'store_1'); // new-style Vercel Blob connection (OIDC)
  vi.stubEnv('MYTUBE_CHECK_VIDEOS', 'off'); // no calls to YouTube and the vote/segment services in tests
  vi.stubEnv('MYTUBE_ANSWER_WAIT_MS', '1'); // don't wait for a screen to answer
  vi.resetModules();
  hub = await import('../api/hub');
});

async function rpc(method: string, params?: unknown, key: string | null = KEY) {
  const url = `https://mytube.test/api/hub?r=mcp${key ? `&key=${key}` : ''}`;
  // Notifications have no id and get no reply.
  const msg = method.startsWith('notifications/') ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id: 1, method, params };
  const res = await hub.POST(new Request(url, { method: 'POST', body: JSON.stringify(msg) }));
  return { status: res.status, body: res.status === 202 ? null : await res.json() };
}
const tool = async (name: string, args: unknown) => (await rpc('tools/call', { name, arguments: args })).body.result;

describe('MCP connection (ChatGPT plugin)', () => {
  it('rejects requests without the API key', async () => {
    const r = await rpc('tools/list', undefined, null);
    expect(r.status).toBe(401);
    expect((await rpc('tools/list', undefined, 'wrong-key-wrong-key')).status).toBe(401);
  });

  it('accepts the key as a Bearer header too', async () => {
    const res = await hub.POST(
      new Request('https://mytube.test/api/hub?r=mcp', {
        method: 'POST',
        headers: { Authorization: `Bearer ${KEY}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      }),
    );
    expect(res.status).toBe(200);
  });

  it('refuses everything when no key is configured', async () => {
    vi.stubEnv('MYTUBE_API_KEY', '');
    expect((await rpc('tools/list')).status).toBe(401);
  });

  it('completes the MCP handshake', async () => {
    const r = await rpc('initialize', { protocolVersion: '2025-06-18' });
    expect(r.body.result.protocolVersion).toBe('2025-06-18');
    expect(r.body.result.serverInfo.name).toBe('mytube');
    expect(r.body.result.serverInfo.icons[0].src).toBe('https://mytube.test/icon-512.png');
    expect(r.body.result.capabilities.tools).toBeDefined();
    expect((await rpc('notifications/initialized')).status).toBe(202);
  });

  it('lists the eight tools with input schemas', async () => {
    const { tools } = (await rpc('tools/list')).body.result;
    expect(tools.map((t: { name: string }) => t.name)).toEqual([
      'get_viewer_profile',
      'recommend_videos',
      'check_videos',
      'watch_channel_live',
      'update_viewer_preferences',
      'stop_watching_channel_live',
      'get_now_playing',
      'control_player',
    ]);
    for (const t of tools) expect(t.inputSchema.type).toBe('object');
    expect(tools[0].annotations.readOnlyHint).toBe(true);
  });

  it('answers unknown methods and tools with errors, not crashes', async () => {
    expect((await rpc('nope')).body.error.code).toBe(-32601);
    expect((await rpc('tools/call', { name: 'nope', arguments: {} })).body.error.code).toBe(-32602);
  });

  it('GET explains it needs POST', async () => {
    const res = await hub.GET(new Request('https://mytube.test/api/hub?r=mcp'));
    expect(res.status).toBe(405);
  });
});

describe('recommend_videos', () => {
  it('accepts URLs, short links and ids, and rejects junk', async () => {
    const r = await tool('recommend_videos', {
      items: [
        { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', reason: 'Classic' },
        { url: 'https://youtu.be/9bZkp7q19f0' },
        { url: 'https://www.youtube.com/shorts/abcdefghijk' },
        { url: 'not a video' },
      ],
    });
    expect(r.structuredContent.added).toBe(3);
    expect(r.structuredContent.skipped).toHaveLength(1);
    expect(r.isError).toBe(false);
  });

  it('asks for specific videos instead of topic searches (Home has no topic tab)', async () => {
    const r = await tool('recommend_videos', { items: [{ search_query: 'chess endgames' }] });
    expect(r.structuredContent.added).toBe(0);
    expect(r.structuredContent.skipped[0]).toMatch(/send specific YouTube videos/);
    const { tools } = (await rpc('tools/list')).body.result;
    const props = tools.find((t: { name: string }) => t.name === 'recommend_videos').inputSchema.properties.items.items.properties;
    expect(Object.keys(props)).not.toContain('search_query');
  });

  it('never sends the same pick twice', async () => {
    await tool('recommend_videos', { items: [{ url: 'dQw4w9WgXcQ' }] });
    const again = await tool('recommend_videos', { items: [{ url: 'https://youtu.be/dQw4w9WgXcQ' }] });
    expect(again.structuredContent.added).toBe(0);
  });

  it('shows picks to the profile reader with their status', async () => {
    await tool('recommend_videos', { items: [{ url: 'dQw4w9WgXcQ', title: 'Song' }] });
    const p = (await tool('get_viewer_profile', {})).structuredContent;
    expect(p.your_previous_picks[0]).toMatchObject({ video_id: 'dQw4w9WgXcQ', status: 'new' });
  });
});

describe('watch_channel_live', () => {
  it('accepts @handles, channel URLs and ids; rejects websites', async () => {
    const r = await tool('watch_channel_live', {
      items: [
        { channel: '@chess', label: 'Total Chess' },
        { channel: 'https://www.youtube.com/channel/UC' + 'a'.repeat(22) },
        { channel: 'chess.com' },
      ],
    });
    expect(r.structuredContent.added).toBe(2);
    expect(r.structuredContent.skipped[0]).toMatch(/not a YouTube channel/);
  });

  it('updates instead of duplicating, and can stop watching', async () => {
    await tool('watch_channel_live', { items: [{ channel: '@chess' }] });
    const again = await tool('watch_channel_live', { items: [{ channel: '@Chess', until: '2026-12-01' }] });
    expect(again.structuredContent.added).toBe(0);
    expect(again.structuredContent.watching).toEqual(['@chess']);
    const stop = await tool('stop_watching_channel_live', { channels: ['@chess'] });
    expect(stop.structuredContent.stopped).toBe(1);
  });

  it('hides watches after their end date', async () => {
    await tool('watch_channel_live', { items: [{ channel: '@old', until: '2020-01-01' }, { channel: '@new' }] });
    const res = await hub.GET(new Request(`https://mytube.test/api/hub?r=picks&key=${KEY}`));
    const { picks } = await res.json();
    expect(picks.map((p: { channel: string }) => p.channel)).toEqual(['@new']);
  });
});

describe('/api/picks and /api/sync (TV app)', () => {
  const tokenInfo = (aud: string) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ aud, expires_in: '3600' }), { status: 200 })),
    );
  const tvReq = (r: string, init: RequestInit = {}) =>
    new Request(`https://mytube.test/api/hub?r=${r}`, { ...init, headers: { Authorization: 'Bearer ya29.tv-token' } });

  it('lets the signed-in TV app read picks', async () => {
    await tool('recommend_videos', { items: [{ url: 'dQw4w9WgXcQ' }] });
    tokenInfo('client-123');
    const res = await hub.GET(tvReq('picks'));
    expect(res.status).toBe(200);
    expect((await res.json()).picks).toHaveLength(1);
  });

  it("rejects Google tokens issued to someone else's app", async () => {
    tokenInfo('other-client');
    expect((await hub.GET(tvReq('picks'))).status).toBe(401);
  });

  it('the TV app cannot add picks (only ChatGPT with the key can)', async () => {
    tokenInfo('client-123');
    const res = await hub.POST(tvReq('picks', { method: 'POST', body: JSON.stringify({ url: 'dQw4w9WgXcQ' }) }));
    expect(res.status).toBe(401);
  });

  it('syncs the taste profile and marks watched / rejected picks', async () => {
    await tool('recommend_videos', { items: [{ url: 'aaaaaaaaaaa' }, { url: 'bbbbbbbbbbb' }, { url: 'ccccccccccc' }] });
    tokenInfo('client-123');
    const res = await hub.POST(
      tvReq('sync', {
        method: 'POST',
        body: JSON.stringify({
          watches: 3,
          topChannels: [{ id: 'c', title: 'Chess Channel', score: 2 }],
          topTopics: ['chess'],
          recent: [
            { id: 'aaaaaaaaaaa', title: 'A', channel: 'X', watchedPct: 80, at: new Date().toISOString() },
            { id: 'bbbbbbbbbbb', title: 'B', channel: 'X', watchedPct: 0, notInterested: true, at: new Date().toISOString() },
          ],
        }),
      }),
    );
    expect((await res.json()).pending).toBe(1);
    const p = (await tool('get_viewer_profile', {})).structuredContent;
    expect(p.favourite_channels).toEqual(['Chess Channel']);
    const status = Object.fromEntries(p.your_previous_picks.map((x: { video_id: string; status: string }) => [x.video_id, x.status]));
    expect(status).toEqual({ aaaaaaaaaaa: 'watched', bbbbbbbbbbb: 'dismissed', ccccccccccc: 'new' });
  });

  it('refuses sync without a Google token', async () => {
    const res = await hub.POST(new Request('https://mytube.test/api/hub?r=sync', { method: 'POST', body: '{}' }));
    expect(res.status).toBe(401);
  });

  it('does not recommend something already watched', async () => {
    tokenInfo('client-123');
    await hub.POST(
      tvReq('sync', {
        method: 'POST',
        body: JSON.stringify({ watches: 1, recent: [{ id: 'aaaaaaaaaaa', title: 'A', channel: 'X', watchedPct: 90, at: '' }] }),
      }),
    );
    const r = await tool('recommend_videos', { items: [{ url: 'aaaaaaaaaaa' }] });
    expect(r.structuredContent.added).toBe(0);
    expect(r.structuredContent.skipped[0]).toMatch(/already watched/);
  });
});

describe('storage connection', () => {
  it('works with the new Vercel connection (store id, no token)', async () => {
    const r = await tool('get_viewer_profile', {});
    expect(r.isError).toBe(false);
  });

  it('works with an old-style token under a custom prefix', async () => {
    vi.stubEnv('BLOB_STORE_ID', '');
    vi.stubEnv('MYTUBE_BLOB_READ_WRITE_TOKEN', 'vercel_blob_rw_x');
    expect((await tool('get_viewer_profile', {})).isError).toBe(false);
  });

  it('explains clearly when storage is not connected', async () => {
    vi.stubEnv('BLOB_STORE_ID', '');
    const r = await tool('get_viewer_profile', {});
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/storage is not connected/i);
  });
});

describe('update_viewer_preferences', () => {
  const prefs = async (args: unknown) => (await tool('update_viewer_preferences', args)).structuredContent;

  it('adds interests, normalised and without duplicates', async () => {
    const r = await prefs({ add_interests: ['Chess', ' tennis ', 'chess', 'Physics', 'AI'] });
    expect(r.preferences.interests).toEqual(['chess', 'tennis', 'physics', 'ai']);
  });

  it('removes only what is asked and keeps the rest', async () => {
    await prefs({ add_interests: ['chess', 'tennis'], add_blocked_words: ['prank'] });
    const r = await prefs({ remove_interests: ['TENNIS'] });
    expect(r.preferences.interests).toEqual(['chess']);
    expect(r.preferences.blockedWords).toEqual(['prank']);
  });

  it('accepts YouTube channels as favourites and explains anything else', async () => {
    const r = await prefs({ add_favorite_channels: ['https://www.youtube.com/@GothamChess', 'UC' + 'b'.repeat(22), 'chess.com'] });
    expect(r.preferences.favoriteChannels).toEqual(['@GothamChess', 'UC' + 'b'.repeat(22)]);
    expect(r.notes[0]).toMatch(/@handle/);
  });

  it('keeps at most 3 live topics (each costs YouTube quota)', async () => {
    const r = await prefs({ add_live_topics: ['chess tournament', 'candidates chess', 'grand chess tour', 'tennis live'] });
    expect(r.preferences.liveTopics).toEqual(['candidates chess', 'grand chess tour', 'tennis live']);
    expect(r.notes.join(' ')).toMatch(/newest 3/);
  });

  it('turns Shorts off and back to the viewer\'s own choice', async () => {
    expect((await prefs({ hide_shorts: true })).preferences.hideShorts).toBe(true);
    expect((await prefs({ hide_shorts: null })).preferences.hideShorts).toBeUndefined();
  });

  it('can reset everything it set', async () => {
    await prefs({ add_interests: ['chess'], add_disliked_topics: ['celebrity gossip'], hide_shorts: true });
    const r = await prefs({ reset: true, add_interests: ['physics'] });
    expect(r.preferences).toMatchObject({ interests: ['physics'], dislikedTopics: [] });
    expect(r.preferences.hideShorts).toBeUndefined();
  });

  it('shows the preferences in the viewer profile', async () => {
    await prefs({ add_disliked_topics: ['Celebrity Gossip'] });
    const p = (await tool('get_viewer_profile', {})).structuredContent;
    expect(p.preferences_you_set.dislikedTopics).toEqual(['celebrity gossip']);
  });

  it('gives them to the TV app with the picks; the TV can reset but not change them', async () => {
    await prefs({ add_interests: ['chess'] });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ aud: 'client-123', expires_in: '3600' }))));
    const tv = (init: RequestInit = {}) =>
      new Request('https://mytube.test/api/hub?r=picks', { ...init, headers: { Authorization: 'Bearer ya29.tv' } });
    expect((await (await hub.GET(tv())).json()).preferences.interests).toEqual(['chess']);
    const denied = await hub.POST(tv({ method: 'POST', body: JSON.stringify({ action: 'update_preferences', add_interests: ['x'] }) }));
    expect(denied.status).toBe(401);
    const reset = await hub.POST(tv({ method: 'POST', body: JSON.stringify({ action: 'reset_preferences' }) }));
    expect((await reset.json()).preferences.interests).toEqual([]);
  });

  it('the TV and phone can take single items off and give the Shorts choice back, but never add', async () => {
    await prefs({ add_interests: ['chess', 'physics'], add_disliked_topics: ['gossip'], hide_shorts: true });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ aud: 'client-123', expires_in: '3600' }))));
    const tv = (body: object) =>
      hub.POST(new Request('https://mytube.test/api/hub?r=picks', { method: 'POST', headers: { Authorization: 'Bearer ya29.tv' }, body: JSON.stringify(body) }));
    const r = await (await tv({ action: 'remove_preferences', remove_interests: ['Chess'], add_interests: ['sneaky'], hide_shorts: null })).json();
    expect(r.preferences.interests).toEqual(['physics']);
    expect(r.preferences.dislikedTopics).toEqual(['gossip']);
    expect(r.preferences.hideShorts).toBeUndefined();
  });

  it('can also be updated over REST with the API key', async () => {
    const res = await hub.POST(
      new Request(`https://mytube.test/api/hub?r=picks&key=${KEY}`, {
        method: 'POST',
        body: JSON.stringify({ action: 'update_preferences', add_blocked_channels: ['Drama Channel'] }),
      }),
    );
    expect((await res.json()).preferences.blockedChannels).toEqual(['Drama Channel']);
  });
});

describe('/api/remote ("Play on TV" from the phone)', () => {
  const signedIn = (aud = 'client-123') =>
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ aud, expires_in: '3600' }), { status: 200 })));
  const req = (init: RequestInit = {}) =>
    new Request('https://mytube.test/api/hub?r=remote', { ...init, headers: { Authorization: 'Bearer ya29.device' } });

  it('the phone sends a video; the TV picks it up with the start time', async () => {
    signedIn();
    const sent = await hub.POST(req({ method: 'POST', body: JSON.stringify({ videoId: 'https://youtu.be/dQw4w9WgXcQ', start: 125.7 }) }));
    expect(sent.status).toBe(200);
    const { command } = await (await hub.GET(req())).json();
    expect(command).toMatchObject({ videoId: 'dQw4w9WgXcQ', start: 125 });
    expect(command.id).toBeTruthy();
  });

  it('forgets a command the TV did not pick up within 2 minutes', async () => {
    signedIn();
    vi.useFakeTimers({ toFake: ['Date'] });
    await hub.POST(req({ method: 'POST', body: JSON.stringify({ videoId: 'dQw4w9WgXcQ' }) }));
    vi.setSystemTime(Date.now() + hub.REMOTE_TTL_MS + 1000);
    expect((await (await hub.GET(req())).json()).command).toBeNull();
    vi.useRealTimers();
  });

  it('needs your own sign-in and a real video', async () => {
    signedIn('someone-else');
    expect((await hub.POST(req({ method: 'POST', body: JSON.stringify({ videoId: 'dQw4w9WgXcQ' }) }))).status).toBe(401);
    signedIn();
    expect((await hub.POST(req({ method: 'POST', body: JSON.stringify({ videoId: 'nope' }) }))).status).toBe(400);
  });
});

describe('Claude sends picks too', () => {
  const claude = async (method: string, params?: unknown, extra = '&as=claude', headers: Record<string, string> = {}) => {
    const res = await hub.POST(
      new Request(`https://mytube.test/api/hub?r=mcp&key=${KEY}${extra}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }),
    );
    return (await res.json()).result;
  };
  const claudeTool = (name: string, args: unknown, extra?: string, headers?: Record<string, string>) =>
    claude('tools/call', { name, arguments: args }, extra, headers);
  const status = async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ aud: 'client-123', expires_in: '3600' }), { status: 200 })));
    const res = await hub.GET(new Request('https://mytube.test/api/hub?r=picks', { headers: { Authorization: 'Bearer ya29.tv' } }));
    return (await res.json()).assistant;
  };

  it("Claude's picks are marked as Claude's and counted on their own", async () => {
    await tool('recommend_videos', { items: [{ url: 'aaaaaaaaaaa' }] });
    await claudeTool('recommend_videos', { items: [{ url: 'bbbbbbbbbbb' }, { url: 'ccccccccccc' }] });
    const a = await status();
    expect(Object.keys(a.by).sort()).toEqual(['ChatGPT', 'Claude']);
    expect(a.by.Claude.lastPicksAdded).toBe(2);
    expect(a.by.Claude.week.sent).toBe(2);
    expect(a.by.ChatGPT.week.sent).toBe(1);
    expect(a.week.sent).toBe(3); // all together
    expect(a.lastPicksAdded).toBe(2); // the newest batch
  });

  it("each one sees its own picks, and the other's so it doesn't repeat them", async () => {
    await tool('recommend_videos', { items: [{ url: 'aaaaaaaaaaa', title: 'From ChatGPT' }] });
    await claudeTool('recommend_videos', { items: [{ url: 'bbbbbbbbbbb', title: 'From Claude' }] });
    const mine = (await claudeTool('get_viewer_profile', {})).structuredContent;
    expect(mine.your_previous_picks.map((p: { title: string }) => p.title)).toEqual(['From Claude']);
    expect(mine.other_assistants_picks).toEqual([expect.objectContaining({ from: 'ChatGPT', title: 'From ChatGPT' })]);
    const theirs = (await tool('get_viewer_profile', {})).structuredContent;
    expect(theirs.your_previous_picks.map((p: { title: string }) => p.title)).toEqual(['From ChatGPT']);
    // The same video from both: the second one is skipped.
    const again = (await claudeTool('recommend_videos', { items: [{ url: 'aaaaaaaaaaa' }] })).structuredContent;
    expect(again.added).toBe(0);
  });

  it("knows Claude's own connector without ?as=claude", async () => {
    await claudeTool('get_viewer_profile', {}, '', { 'User-Agent': 'Claude-User (claude.ai)' });
    expect((await status()).by.Claude.lastSeenAt).toBeTruthy();
  });

  it("Claude can have its own key; its picks are Claude's without ?as=claude, and ChatGPT's key still works", async () => {
    const CLAUDE_KEY = 'c'.repeat(40);
    vi.stubEnv('MYTUBE_CLAUDE_KEY', CLAUDE_KEY);
    const viaClaudeKey = await hub.POST(
      new Request(`https://mytube.test/api/hub?r=mcp&key=${CLAUDE_KEY}`, {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recommend_videos', arguments: { items: [{ url: 'bbbbbbbbbbb' }] } } }),
      }),
    );
    expect(viaClaudeKey.status).toBe(200);
    await tool('recommend_videos', { items: [{ url: 'aaaaaaaaaaa' }] });
    const a = await status();
    expect(a.by.Claude.week.sent).toBe(1);
    expect(a.by.ChatGPT.week.sent).toBe(1);
    expect((await rpc('tools/list', undefined, 'x'.repeat(40))).status).toBe(401);
  });

  it('a short Claude key is ignored', async () => {
    vi.stubEnv('MYTUBE_CLAUDE_KEY', 'short');
    expect((await rpc('tools/list', undefined, 'short')).status).toBe(401);
  });

  it('keeps the check-ins ChatGPT made before Claude could send picks', async () => {
    const { put } = await import('@vercel/blob');
    await tool('get_viewer_profile', {});
    const file = [...store.keys()].find((k) => k.endsWith('state.json'))!;
    const st = JSON.parse(store.get(file)!);
    delete st.assistants;
    st.assistant = { lastSeenAt: '2026-12-01T10:00:00.000Z' };
    await put(file, JSON.stringify(st), {} as never);
    const a = await status();
    expect(a.by.ChatGPT.lastSeenAt).toBe('2026-12-01T10:00:00.000Z');
  });
});

describe('/api/remote (the phone as a remote for the TV)', () => {
  const signedIn = () =>
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ aud: 'client-123', expires_in: '3600' }), { status: 200 })));
  const req = (init: RequestInit = {}) =>
    new Request('https://mytube.test/api/hub?r=remote', { ...init, headers: { Authorization: 'Bearer ya29.device' } });
  const send = (body: unknown) => hub.POST(req({ method: 'POST', body: JSON.stringify(body) }));
  const read = async () => (await hub.GET(req())).json();

  it('keeps every command in order, so quick presses are not lost', async () => {
    signedIn();
    await send({ type: 'toggle' });
    await send({ type: 'seek', by: 30.4 });
    await send({ type: 'queue', videoId: 'https://youtu.be/dQw4w9WgXcQ' });
    const { commands, command } = await read();
    expect(commands.map((c: { type: string }) => c.type)).toEqual(['toggle', 'seek', 'queue']);
    expect(commands[1].by).toBe(30);
    expect(commands[2].videoId).toBe('dQw4w9WgXcQ');
    expect(new Set(commands.map((c: { id: string }) => c.id)).size).toBe(3);
    expect(command).toBeNull(); // nothing for older TV apps, which only know "play this video"
    await send({ videoId: 'dQw4w9WgXcQ', start: 5 });
    expect((await read()).command).toMatchObject({ type: 'open', videoId: 'dQw4w9WgXcQ', start: 5 });
  });

  it('drops a pause after 30 seconds but keeps a queued video for 2 minutes', async () => {
    signedIn();
    vi.useFakeTimers({ toFake: ['Date'] });
    await send({ type: 'pause' });
    await send({ type: 'queue', videoId: 'dQw4w9WgXcQ' });
    vi.setSystemTime(Date.now() + hub.CONTROL_TTL_MS + 1000);
    expect((await read()).commands.map((c: { type: string }) => c.type)).toEqual(['queue']);
    vi.useRealTimers();
  });

  it('still reads the single command saved before the remote existed', async () => {
    signedIn();
    const { put } = await import('@vercel/blob');
    await send({ type: 'hello' }); // creates the file; now replace it with the old shape
    const file = [...store.keys()].find((k) => k.endsWith('remote.json'))!;
    await put(file, JSON.stringify({ id: 'old1', videoId: 'dQw4w9WgXcQ', start: 7, at: Date.now() }), {} as never);
    const { commands } = await read();
    expect(commands).toEqual([expect.objectContaining({ id: 'old1', type: 'open', videoId: 'dQw4w9WgXcQ', start: 7 })]);
  });

  it("refuses commands it doesn't know or that miss what they need", async () => {
    signedIn();
    expect((await send({ type: 'reboot' })).status).toBe(400);
    expect((await send({ type: 'seek' })).status).toBe(400);
    expect((await send({ type: 'queue', videoId: 'nope' })).status).toBe(400);
  });

  it("the TV says what it's playing; the phone reads it until it's 10 minutes old", async () => {
    signedIn();
    vi.useFakeTimers({ toFake: ['Date'] });
    expect((await read()).tv).toBeNull();
    await send({ status: { videoId: 'dQw4w9WgXcQ', title: 'Song', playing: true, pos: 61.8, dur: 212, queued: 2 } });
    const { tv, commands } = await read();
    expect(tv).toMatchObject({ videoId: 'dQw4w9WgXcQ', title: 'Song', playing: true, pos: 61, dur: 212, queued: 2 });
    expect(commands).toEqual([]); // a status isn't a command
    vi.setSystemTime(Date.now() + hub.TV_STATUS_TTL_MS + 1000);
    expect((await read()).tv).toBeNull();
    vi.useRealTimers();
  });
});

describe('/api/saved (Watch later on TV and phone)', () => {
  const signedIn = (aud = 'client-123') =>
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ aud, expires_in: '3600' }), { status: 200 })));
  const req = (init: RequestInit = {}) =>
    new Request('https://mytube.test/api/hub?r=saved', { ...init, headers: { Authorization: 'Bearer ya29.device' } });
  const post = async (body: unknown) => hub.POST(req({ method: 'POST', body: JSON.stringify(body) }));
  const ids = async (res: Response) => ((await res.json()).items as { id: string }[]).map((i) => i.id);

  it('adds videos newest first, moves a re-saved one to the top, and removes', async () => {
    signedIn();
    expect(await ids(await hub.GET(req()))).toEqual([]);
    await post({ action: 'add', videoId: 'aaaaaaaaaaa' });
    await post({ action: 'add', videoId: 'https://www.youtube.com/watch?v=bbbbbbbbbbb' });
    expect(await ids(await post({ action: 'add', videoId: 'aaaaaaaaaaa' }))).toEqual(['aaaaaaaaaaa', 'bbbbbbbbbbb']);
    expect(await ids(await post({ action: 'remove', videoId: 'aaaaaaaaaaa' }))).toEqual(['bbbbbbbbbbb']);
    expect(await ids(await hub.GET(req()))).toEqual(['bbbbbbbbbbb']);
  });

  it('keeps at most 500', async () => {
    signedIn();
    const { put } = await import('@vercel/blob');
    await post({ action: 'add', videoId: 'aaaaaaaaaaa' });
    const file = [...store.keys()].find((k) => k.endsWith('saved.json'))!;
    const many = Array.from({ length: hub.SAVED_MAX }, (_, i) => ({ id: `v${String(i).padStart(10, '0')}`, at: i }));
    await put(file, JSON.stringify({ items: many }), {} as never);
    const res = await ids(await post({ action: 'add', videoId: 'ccccccccccc' }));
    expect(res).toHaveLength(hub.SAVED_MAX);
    expect(res[0]).toBe('ccccccccccc');
  });

  it('needs your sign-in, a real video and add or remove', async () => {
    signedIn('someone-else');
    expect((await hub.GET(req())).status).toBe(401);
    signedIn();
    expect((await post({ action: 'add', videoId: 'nope' })).status).toBe(400);
    expect((await post({ action: 'toggle', videoId: 'aaaaaaaaaaa' })).status).toBe(400);
  });
});

describe('/api/history (same history on TV and phone)', () => {
  const signedIn = () =>
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ aud: 'client-123', expires_in: '3600' }), { status: 200 })));
  const post = (body: unknown) =>
    hub.POST(new Request('https://mytube.test/api/hub?r=history', { method: 'POST', headers: { Authorization: 'Bearer ya29.device' }, body: JSON.stringify(body) }));

  it('keeps what each device sends and returns the combined history', async () => {
    signedIn();
    await post({ items: [{ id: 'tv1', at: 1000, sec: 300, pos: 300, dur: 600 }] });
    const res = await (await post({ items: [{ id: 'ph1', at: 2000, sec: 50, pos: 50, dur: 600 }] })).json();
    expect(res.items.map((w: { id: string }) => w.id)).toEqual(['ph1', 'tv1']);
  });

  it('returns only recent changes when asked', async () => {
    signedIn();
    const now = Date.now();
    await post({ items: [{ id: 'old', at: now - 86_400_000 }, { id: 'new', at: now }] });
    const res = await (await post({ items: [], since: now - 1000 })).json();
    expect(res.items.map((w: { id: string }) => w.id)).toEqual(['new']);
  });

  it('clear wipes it and ignores older entries sent afterwards', async () => {
    signedIn();
    await post({ items: [{ id: 'a', at: Date.now() - 5000 }] });
    const { cleared } = await (await post({ action: 'clear' })).json();
    const res = await (await post({ items: [{ id: 'a', at: cleared - 5000 }] })).json();
    expect(res.items).toEqual([]);
    expect(res.cleared).toBe(cleared);
  });

  it('needs your sign-in', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 400 })));
    expect((await post({ items: [] })).status).toBe(401);
  });
});

describe("assistant status (is ChatGPT's hourly run working?)", () => {
  const tv = () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ aud: 'client-123', expires_in: '3600' }), { status: 200 })));
    return (r: string, init: RequestInit = {}) =>
      new Request(`https://mytube.test/api/hub?r=${r}`, { ...init, headers: { Authorization: 'Bearer ya29.tv-token' } });
  };

  it('records when ChatGPT checks in, and when it last sent picks', async () => {
    await tool('get_viewer_profile', {});
    const req = tv();
    let a = (await (await hub.GET(req('picks'))).json()).assistant;
    expect(a.lastSeenAt).toBeTruthy();
    expect(a.lastPicksAt).toBeUndefined();
    expect(a.week).toEqual({ sent: 0, watched: 0, dismissed: 0, waiting: 0 });

    await tool('recommend_videos', { items: [{ url: 'aaaaaaaaaaa' }, { url: 'bbbbbbbbbbb' }] });
    a = (await (await hub.GET(req('picks'))).json()).assistant;
    expect(a.lastPicksAt).toBeTruthy();
    expect(a.lastPicksAdded).toBe(2);
    expect(a.week.sent).toBe(2);
  });

  it('a run that sends only repeats counts as a check-in, not as new picks', async () => {
    await tool('recommend_videos', { items: [{ url: 'aaaaaaaaaaa' }] });
    const req = tv();
    const first = (await (await hub.GET(req('picks'))).json()).assistant;
    await new Promise((r) => setTimeout(r, 5));
    await tool('recommend_videos', { items: [{ url: 'aaaaaaaaaaa' }] });
    const a = (await (await hub.GET(req('picks'))).json()).assistant;
    expect(a.lastPicksAt).toBe(first.lastPicksAt);
    expect(a.lastPicksAdded).toBe(1);
    expect(a.lastSeenAt > first.lastPicksAt).toBe(true);
  });

  it("counts this week's picks by what happened to them and tells ChatGPT how much was watched", async () => {
    await tool('recommend_videos', { items: [{ url: 'aaaaaaaaaaa' }, { url: 'bbbbbbbbbbb' }, { url: 'ccccccccccc' }] });
    const req = tv();
    await hub.POST(
      req('sync', {
        method: 'POST',
        body: JSON.stringify({
          watches: 2,
          recent: [
            { id: 'aaaaaaaaaaa', title: 'A', channel: 'X', watchedPct: 85, liked: true, at: new Date().toISOString() },
            { id: 'bbbbbbbbbbb', title: 'B', channel: 'X', watchedPct: 5, notInterested: true, at: new Date().toISOString() },
          ],
        }),
      }),
    );
    const a = (await (await hub.GET(req('picks'))).json()).assistant;
    expect(a.week).toEqual({ sent: 3, watched: 1, dismissed: 1, waiting: 1 });

    const p = (await tool('get_viewer_profile', {})).structuredContent;
    const byId = Object.fromEntries(p.your_previous_picks.map((x: { video_id: string }) => [x.video_id, x]));
    expect(byId.aaaaaaaaaaa).toMatchObject({ status: 'watched', watched_pct: 85, liked: true });
    expect(byId.bbbbbbbbbbb).toMatchObject({ status: 'dismissed', watched_pct: 5 });
    expect(byId.ccccccccccc.watched_pct).toBeUndefined();
    expect(p.your_picks_this_week).toEqual({ sent: 3, watched: 1, dismissed: 1, waiting: 1 });
  });

  it('leaves picks older than a week out of the counts', () => {
    const old = new Date(Date.now() - 8 * 86400_000).toISOString();
    const st = hub.assistantStatus({
      picks: [
        { id: '1', type: 'video', videoId: 'aaaaaaaaaaa', source: 'x', addedAt: old, status: 'watched' },
        { id: '2', type: 'video', videoId: 'bbbbbbbbbbb', source: 'x', addedAt: new Date().toISOString(), status: 'new' },
        { id: '3', type: 'live_channel', channel: '@x', source: 'x', addedAt: new Date().toISOString(), status: 'new' },
      ],
    });
    expect(st.week).toEqual({ sent: 1, watched: 0, dismissed: 0, waiting: 1 });
  });
});

describe('assistant status for picks sent before check-ins were recorded', () => {
  it('takes the last picks time from the newest pick', () => {
    const t = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
    const st = hub.assistantStatus({
      picks: [
        { id: '1', type: 'video', videoId: 'aaaaaaaaaaa', source: 'ChatGPT', addedAt: t(5), status: 'new' },
        { id: '2', type: 'video', videoId: 'bbbbbbbbbbb', source: 'ChatGPT', addedAt: t(5), status: 'new' },
        { id: '3', type: 'video', videoId: 'ccccccccccc', source: 'ChatGPT', addedAt: t(30), status: 'watched' },
      ],
    });
    const age = Date.now() - Date.parse(st.lastPicksAt!);
    expect(age).toBeGreaterThanOrEqual(5 * 3600_000);
    expect(age).toBeLessThan(5.1 * 3600_000);
    expect(st.lastPicksAdded).toBe(2);
    expect(st.week.sent).toBe(3);
  });

  it('has no last picks time when nothing was ever sent', () => {
    expect(hub.assistantStatus({ picks: [] }).lastPicksAt).toBeUndefined();
  });
});

describe("Claude's connector address, made by MyTube", () => {
  // tokeninfo says the token is this app's; the YouTube API says whose channel it is.
  const signIn = (channel: string) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (u: string) =>
        String(u).includes('youtube/v3/channels')
          ? new Response(JSON.stringify({ items: [{ id: channel }] }), { status: 200 })
          : new Response(JSON.stringify({ aud: 'client-123', expires_in: '3600' }), { status: 200 }),
      ),
    );
  const ask = async (token = 'ya29.owner') =>
    (await hub.GET(new Request('https://mytube.test/api/hub?r=picks&connectors=1', { headers: { Authorization: `Bearer ${token}` } }))).json();
  const callWith = (address: string) =>
    hub.POST(
      new Request(address.replace('/api/mcp?', '/api/hub?r=mcp&'), {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recommend_videos', arguments: { items: [{ url: 'ccccccccccc' }] } } }),
      }),
    );

  it("gives the owner an address that works for Claude, and the same one next time", async () => {
    signIn('UC-owner');
    const first = (await ask()).connectors.claude as string;
    expect(first).toMatch(/^https:\/\/mytube\.test\/api\/mcp\?key=[0-9a-f]{48}$/);
    expect((await ask()).connectors.claude).toBe(first);
    expect((await callWith(first)).status).toBe(200);
    const a = (await (await hub.GET(new Request('https://mytube.test/api/hub?r=picks', { headers: { Authorization: 'Bearer ya29.owner' } }))).json()).assistant;
    expect(a.by.Claude.week.sent).toBe(1);
  });

  it('shows nothing to another signed-in account', async () => {
    signIn('UC-owner');
    await ask();
    signIn('UC-someone-else');
    expect((await ask('ya29.other')).connectors).toBeUndefined();
    const res = await hub.POST(
      new Request('https://mytube.test/api/hub?r=picks', { method: 'POST', headers: { Authorization: 'Bearer ya29.other' }, body: JSON.stringify({ action: 'new_claude_address' }) }),
    );
    expect(res.status).toBe(403);
  });

  it('is not sent unless asked, and never to a key caller', async () => {
    signIn('UC-owner');
    expect((await (await hub.GET(new Request('https://mytube.test/api/hub?r=picks', { headers: { Authorization: 'Bearer ya29.owner' } }))).json()).connectors).toBeUndefined();
    expect((await (await hub.GET(new Request(`https://mytube.test/api/hub?r=picks&connectors=1&key=${KEY}`))).json()).connectors).toBeUndefined();
  });

  it('a new address stops the old one working', async () => {
    signIn('UC-owner');
    const old = (await ask()).connectors.claude as string;
    const res = await hub.POST(
      new Request('https://mytube.test/api/hub?r=picks', { method: 'POST', headers: { Authorization: 'Bearer ya29.owner' }, body: JSON.stringify({ action: 'new_claude_address' }) }),
    );
    const fresh = (await res.json()).connectors.claude as string;
    expect(fresh).not.toBe(old);
    expect((await callWith(old)).status).toBe(401);
    expect((await callWith(fresh)).status).toBe(200);
  });
});

describe('Claude sees and runs the TV and the phone', () => {
  const device = () => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ aud: 'client-123', expires_in: '3600' }), { status: 200 })));
  const says = (status: unknown, d = '') =>
    hub.POST(new Request(`https://mytube.test/api/hub?r=remote${d}`, { method: 'POST', headers: { Authorization: 'Bearer ya29.tv' }, body: JSON.stringify({ status }) }));
  const tvSays = (status: unknown) => says(status);
  const phoneSays = (status: unknown) => says(status, '&device=phone');
  const checks = async (d = '') =>
    (await hub.GET(new Request(`https://mytube.test/api/hub?r=remote${d}`, { headers: { Authorization: 'Bearer ya29.tv' } }))).json();
  const tvChecks = () => checks();
  const phoneChecks = () => checks('&device=phone');

  it('lists the two player tools', async () => {
    const names = (await rpc('tools/list')).body.result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(expect.arrayContaining(['get_now_playing', 'control_player']));
  });

  it('says when nothing is on', async () => {
    const n = (await tool('get_now_playing', {})).structuredContent;
    expect(n).toMatchObject({ watching_on: null, tv: null, phone: null });
    expect((await tool('get_tv_now_playing', {})).structuredContent.tv_on).toBe(false);
  });

  it('knows the video and works out the minute from the last report', async () => {
    device();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-11T20:00:00Z'));
    await tvSays({ videoId: 'dQw4w9WgXcQ', title: 'Game 12 recap', channelTitle: 'GothamChess', playing: true, pos: 600, dur: 1800 });
    vi.setSystemTime(new Date('2026-12-11T20:02:05Z'));
    const now = (await tool('get_now_playing', {})).structuredContent;
    const old = (await tool('get_tv_now_playing', {})).structuredContent;
    vi.useRealTimers();
    expect(now.watching_on).toBe('tv');
    expect(now.tv).toMatchObject({
      playing: true,
      position_seconds: 725,
      position: '12:05',
      duration: '30:00',
      video: { id: 'dQw4w9WgXcQ', title: 'Game 12 recap', channel: 'GothamChess', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=725s' },
    });
    expect(old).toMatchObject({ tv_on: true, position: '12:05' });
  });

  it('a paused video stays at its minute', async () => {
    device();
    await tvSays({ videoId: 'dQw4w9WgXcQ', playing: false, pos: 65, dur: 100 });
    const now = (await tool('get_now_playing', {})).structuredContent;
    expect(now.tv.position).toBe('1:05');
    expect(now.tv.playing).toBe(false);
  });

  it('sees the phone, and prefers the screen that is playing', async () => {
    device();
    await tvSays({ videoId: 'aaaaaaaaaaa', playing: false, pos: 10 });
    await phoneSays({ videoId: 'bbbbbbbbbbb', title: 'On the phone', playing: true, pos: 30 });
    const now = (await tool('get_now_playing', {})).structuredContent;
    expect(now.watching_on).toBe('phone');
    expect(now.phone.video.title).toBe('On the phone');
    expect(now.tv.video.id).toBe('aaaaaaaaaaa');
    // The phone's report doesn't change what the phone remote sees for the TV.
    expect((await tvChecks()).tv.videoId).toBe('aaaaaaaaaaa');
  });

  it('sends commands to the screen being watched, or the one asked for', async () => {
    device();
    await phoneSays({ videoId: 'bbbbbbbbbbb', playing: true, pos: 30 });
    const r = (await tool('control_player', { action: 'pause' })).structuredContent;
    expect(r).toMatchObject({ sent: true, screen: 'phone', open_on_screen: true });
    await tool('control_player', { action: 'play', video: 'dQw4w9WgXcQ', screen: 'tv' });
    await tool('control_tv', { action: 'next' });
    expect((await phoneChecks()).commands.map((c: { type: string }) => c.type)).toEqual(['pause']);
    expect((await tvChecks()).commands.map((c: { type: string }) => c.type)).toEqual(['open', 'next']);
  });

  it('with nothing on anywhere, sends to the TV', async () => {
    const r = (await tool('control_player', { action: 'play', video: 'dQw4w9WgXcQ' })).structuredContent;
    expect(r).toMatchObject({ screen: 'tv', open_on_screen: false, tv_on: false });
    expect(r.note).toMatch(/2 minutes/);
  });

  const got = (ids: string[], d = '') =>
    hub.POST(new Request(`https://mytube.test/api/hub?r=remote${d}`, { method: 'POST', headers: { Authorization: 'Bearer ya29.tv' }, body: JSON.stringify({ got: ids }) }));
  const waitForCommand = () =>
    vi.waitFor(async () => {
      const { commands } = await tvChecks();
      expect(commands).toHaveLength(1);
      return commands[0] as { id: string; ack?: boolean };
    });

  it('knows the TV is on when it sits on Home with nothing playing', async () => {
    device();
    vi.stubEnv('MYTUBE_ANSWER_WAIT_MS', '3000');
    const sent = tool('control_player', { action: 'play', video: 'dQw4w9WgXcQ' });
    const cmd = await waitForCommand();
    expect(cmd.ack).toBe(true);
    await got([cmd.id]);
    const r = (await sent).structuredContent;
    expect(r).toMatchObject({ screen: 'tv', open_on_screen: true, tv_on: true });
    expect(r.note).toMatch(/picked this up/);
  });

  it('a TV on the older app counts as on once it says what it plays', async () => {
    device();
    vi.stubEnv('MYTUBE_ANSWER_WAIT_MS', '3000');
    const sent = tool('control_player', { action: 'play', video: 'dQw4w9WgXcQ' });
    await waitForCommand();
    await new Promise((r) => setTimeout(r, 5));
    await tvSays({ videoId: 'dQw4w9WgXcQ', playing: true, pos: 0 });
    expect((await sent).structuredContent.tv_on).toBe(true);
  });

  it("an answer from the phone, or to another command, doesn't mean the TV is on", async () => {
    device();
    vi.stubEnv('MYTUBE_ANSWER_WAIT_MS', '1500');
    const sent = tool('control_player', { action: 'play', video: 'dQw4w9WgXcQ', screen: 'tv' });
    const cmd = await waitForCommand();
    await got([cmd.id], '&device=phone');
    await got(['other']);
    expect((await sent).structuredContent.tv_on).toBe(false);
  });

  it('plays, queues, pauses and seeks on the TV, which picks the commands up', async () => {
    device();
    await tvSays({ videoId: 'aaaaaaaaaaa', playing: true, pos: 1 });
    const r = (await tool('control_player', { action: 'play', video: 'https://youtu.be/dQw4w9WgXcQ', start_seconds: 90 })).structuredContent;
    expect(r).toMatchObject({ sent: true, screen: 'tv', tv_on: true });
    await tool('control_player', { action: 'queue', video: 'bbbbbbbbbbb' });
    await tool('control_player', { action: 'seek', seconds: -10 });
    await tool('control_player', { action: 'resume' });
    const { commands } = await tvChecks();
    expect(commands.map((c: { type: string }) => c.type)).toEqual(['open', 'queue', 'seek', 'play']);
    expect(commands[0]).toMatchObject({ videoId: 'dQw4w9WgXcQ', start: 90 });
    expect(commands[2].by).toBe(-10);
  });

  it('explains a bad request instead of sending it', async () => {
    const res = await tool('control_player', { action: 'play' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/video/);
    expect((await tool('control_player', { action: 'dance' })).isError).toBe(true);
  });

  it('needs the key', async () => {
    expect((await rpc('tools/call', { name: 'control_player', arguments: { action: 'pause' } }, null)).status).toBe(401);
  });
});

describe('turning on the TV from Claude', () => {
  let relay: ReturnType<typeof vi.fn>;
  const signIn = (channel = 'UC-owner', status = 200) => {
    relay = vi.fn(async () => new Response('{}', { status }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (u: string, init?: RequestInit) => {
        if (String(u).startsWith('https://ntfy.sh/')) return relay(String(u), init);
        if (String(u).includes('youtube/v3/channels')) return new Response(JSON.stringify({ items: [{ id: channel }] }));
        return new Response(JSON.stringify({ aud: 'client-123', expires_in: '3600' }));
      }),
    );
  };
  const post = (body: unknown, token = 'ya29.tv') =>
    hub.POST(new Request('https://mytube.test/api/hub?r=remote', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
  const commands = async () =>
    (await (await hub.GET(new Request('https://mytube.test/api/hub?r=remote', { headers: { Authorization: 'Bearer ya29.tv' } }))).json()).commands;

  it('says how to set it up when the TV is not listening', async () => {
    signIn();
    const r = await tool('control_player', { action: 'wake' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/Let Claude turn on this TV/);
    expect(relay).not.toHaveBeenCalled();
  });

  it('sends only "wake" to the address the TV listens on, and leaves the video for MyTube', async () => {
    signIn();
    const { address } = await (await post({ wake: 'on' })).json();
    expect(address).toMatch(/^https:\/\/ntfy\.sh\/mytube-[0-9a-f]{48}$/);
    const r = (await tool('control_player', { action: 'wake', video: 'dQw4w9WgXcQ' })).structuredContent;
    expect(r).toMatchObject({ sent: true, screen: 'tv', tv_on: false });
    expect(relay).toHaveBeenCalledTimes(1);
    expect(relay.mock.calls[0]).toMatchObject([address, { method: 'POST', body: 'wake' }]);
    expect(await commands()).toMatchObject([{ type: 'open', videoId: 'dQw4w9WgXcQ', ack: true }]);
  });

  it('playing on the TV turns it on too, even if it said what it played a moment ago', async () => {
    signIn();
    await post({ wake: 'on' });
    await post({ status: { videoId: 'aaaaaaaaaaa', playing: false, pos: 5 } });
    await new Promise((r) => setTimeout(r, 5));
    const r = (await tool('control_player', { action: 'play', video: 'dQw4w9WgXcQ', start_seconds: 30 })).structuredContent;
    expect(relay).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ action: 'play', screen: 'tv', tv_on: false });
    expect(await commands()).toMatchObject([{ type: 'open', videoId: 'dQw4w9WgXcQ', start: 30, ack: true }]);
  });

  it('only playing turns it on: pausing, or playing on the phone, does not', async () => {
    signIn();
    await post({ wake: 'on' });
    await tool('control_player', { action: 'pause', screen: 'tv' });
    await tool('control_player', { action: 'play', video: 'dQw4w9WgXcQ', screen: 'phone' });
    expect(relay).not.toHaveBeenCalled();
  });

  it('still plays when the relay is down', async () => {
    signIn('UC-owner', 503);
    await post({ wake: 'on' });
    const res = await tool('control_player', { action: 'play', video: 'dQw4w9WgXcQ' });
    expect(res.isError).toBe(false);
    expect(res.structuredContent.note).toMatch(/503/);
    expect(await commands()).toHaveLength(1);
    expect((await tool('control_player', { action: 'play' })).isError).toBe(true);
  });

  it('knows the TV came on when MyTube answers', async () => {
    signIn();
    await post({ wake: 'on' });
    vi.stubEnv('MYTUBE_ANSWER_WAIT_MS', '3000');
    const sent = tool('control_player', { action: 'wake' });
    const id = await vi.waitFor(async () => {
      const [c] = await commands();
      expect(c.type).toBe('hello');
      return c.id as string;
    });
    await post({ got: [id] });
    expect((await sent).structuredContent.tv_on).toBe(true);
  });

  it('reports a relay that refuses, instead of saying it was sent', async () => {
    signIn('UC-owner', 429);
    await post({ wake: 'on' });
    const r = await tool('control_player', { action: 'wake' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/429/);
  });

  it('can be turned off, and only the owner can change it', async () => {
    signIn();
    await post({ wake: 'on' });
    signIn('UC-someone-else');
    expect((await post({ wake: 'off' }, 'ya29.other')).status).toBe(403);
    signIn();
    expect((await post({ wake: 'off' })).status).toBe(200);
    expect((await tool('control_player', { action: 'wake' })).isError).toBe(true);
  });
});

describe('checking videos before sending them', () => {
  // Fake YouTube oEmbed, Return YouTube Dislike, SponsorBlock and DeArrow.
  const services = (missing: string[] = []) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (u: string) => {
        const url = String(u);
        const id = (url.match(/(?:v%3D|videoI[Dd]=)([\w-]{11})/) || [])[1] || '';
        const ok = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });
        if (url.includes('youtube.com/oembed'))
          return missing.includes(id) ? new Response('Not Found', { status: 404 }) : ok({ title: `Title ${id}`, author_name: 'Real Engineering', author_url: 'https://www.youtube.com/@RealEngineering' });
        if (url.includes('returnyoutubedislikeapi.com')) return ok({ likes: 40000, dislikes: 1000, viewCount: 1_000_000, rating: 4.9 });
        if (url.includes('/api/skipSegments'))
          return ok([
            { segment: [60, 120], category: 'sponsor', videoDuration: 1200 },
            { segment: [0, 30], category: 'intro', videoDuration: 1200 },
            { segment: [0, 0], category: 'chapter', description: 'Why bridges fail', actionType: 'chapter', videoDuration: 1200 },
          ]);
        if (url.includes('/api/branding')) return ok({ titles: [{ title: 'Why this bridge fell', original: false, votes: 3, locked: false }], videoDuration: 1200 });
        return new Response('{}', { status: 500 });
      }),
    );

  it('gives the quality signals for each video', async () => {
    vi.stubEnv('MYTUBE_CHECK_VIDEOS', 'on');
    services();
    const r = (await tool('check_videos', { videos: ['https://youtu.be/aaaaaaaaaaa'] })).structuredContent;
    expect(r.videos[0]).toMatchObject({
      video_id: 'aaaaaaaaaaa',
      playable: true,
      title: 'Title aaaaaaaaaaa',
      channel: 'Real Engineering',
      duration_seconds: 1200,
      views: 1_000_000,
      likes: 40000,
      like_share: 0.98,
      likes_per_1000_views: 40,
      sponsor_and_selfpromo_seconds: 60,
      intro_outro_filler_seconds: 30,
      sponsor_share: 0.05,
      chapters: ['Why bridges fail'],
      community_title: 'Why this bridge fell',
    });
    expect(r.credits).toMatch(/Return YouTube Dislike/);
  });

  it('says when a video does not exist', async () => {
    vi.stubEnv('MYTUBE_CHECK_VIDEOS', 'on');
    services(['bbbbbbbbbbb']);
    const r = (await tool('check_videos', { videos: ['bbbbbbbbbbb', 'not a video'] })).structuredContent;
    expect(r.videos[0]).toMatchObject({ video_id: 'bbbbbbbbbbb', playable: false });
    expect(r.videos[1].error).toBeTruthy();
  });

  it("won't add a made-up or deleted video as a pick", async () => {
    vi.stubEnv('MYTUBE_CHECK_VIDEOS', 'on');
    services(['bbbbbbbbbbb']);
    const r = (await tool('recommend_videos', { items: [{ url: 'aaaaaaaaaaa' }, { url: 'bbbbbbbbbbb' }] })).structuredContent;
    expect(r.added).toBe(1);
    expect(r.skipped[0]).toMatch(/bbbbbbbbbbb: doesn't exist/);
  });

  it('when YouTube cannot be reached, the pick still goes through', async () => {
    vi.stubEnv('MYTUBE_CHECK_VIDEOS', 'on');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    const r = (await tool('recommend_videos', { items: [{ url: 'aaaaaaaaaaa' }] })).structuredContent;
    expect(r.added).toBe(1);
    const c = (await tool('check_videos', { videos: ['aaaaaaaaaaa'] })).structuredContent;
    expect(c.videos[0].playable).toBe('unknown');
  });
});

describe('the picking playbook', () => {
  it('is sent with the viewer profile, and matches docs/picking-playbook.md', async () => {
    const { readFileSync } = await import('node:fs');
    const doc = readFileSync(new URL('../../docs/picking-playbook.md', import.meta.url), 'utf8');
    expect(hub.PICKING_PLAYBOOK).toBe(doc);
    const r = (await tool('get_viewer_profile', {})).structuredContent;
    expect(r.how_to_pick).toMatch(/check_videos/);
    expect((await rpc('initialize', {})).body.result.instructions).toMatch(/how_to_pick/);
  });
});

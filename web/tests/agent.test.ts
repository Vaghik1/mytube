import { beforeEach, describe, expect, it } from 'vitest';
import { describeAssistant, getLiveNow, getPicks, loadAssistantStatus } from '../src/agent';
import { loadRemotePrefs, saveRemotePrefs } from '../src/config';
import { calls, mockYouTube, signIn, ytVideo } from './youtube-mock';

beforeEach(() => signIn());

const base = {
  subscriptions: () => ({ items: [] }),
  channels: () => ({ items: [] }),
  playlistItems: () => ({ items: [] }),
};

describe('assistant hub client', () => {
  it("stores ChatGPT's preferences that come with the picks", async () => {
    mockYouTube(base, { '/api/picks': () => ({ picks: [], preferences: { interests: ['chess'], hideShorts: true } }) });
    await getPicks(true);
    expect(loadRemotePrefs()).toMatchObject({ interests: ['chess'], hideShorts: true, liveTopics: [] });
  });
});

describe('live topics', () => {
  it('finds streams live right now for a topic, and caches the search', async () => {
    saveRemotePrefs({ liveTopics: ['chess tournament'] });
    const f = mockYouTube(
      {
        ...base,
        search: (p) => {
          expect(p.get('eventType')).toBe('live');
          return { items: [{ id: { videoId: 'live-a' } }, { id: { videoId: 'ended-b' } }] };
        },
        videos: (p) => ({
          items: p
            .get('id')!
            .split(',')
            .map((id) => ytVideo({ id, channelId: 'x', live: id.startsWith('live') ? 'live' : 'none', duration: 'P0D' })),
        }),
      },
      { '/api/picks': () => ({ picks: [] }) },
    );
    const first = await getLiveNow(true);
    expect(first.live.map((v) => v.id)).toEqual(['live-a']); // ended stream is not shown as live
    await getLiveNow(true);
    expect(calls(f, 'search')).toHaveLength(1);
  });

  it('searches at most 3 live topics', async () => {
    saveRemotePrefs({ liveTopics: ['a', 'b', 'c', 'd'] });
    const f = mockYouTube({ ...base, search: () => ({ items: [] }), videos: () => ({ items: [] }) }, { '/api/picks': () => ({ picks: [] }) });
    await getLiveNow(true);
    expect(calls(f, 'search')).toHaveLength(3);
  });
});

describe("ChatGPT's status in Settings", () => {
  const ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

  it('keeps the status that comes with the picks', async () => {
    mockYouTube(base, { '/api/picks': () => ({ picks: [], assistant: { lastPicksAt: ago(1), lastPicksAdded: 6 } }) });
    await getPicks(true);
    expect(loadAssistantStatus()).toMatchObject({ lastPicksAdded: 6 });
  });

  it('shows nothing before the status has been fetched', () => {
    expect(describeAssistant(undefined)).toBeNull();
  });

  it('says when picks last came and how this week went, without a warning', () => {
    const d = describeAssistant({
      lastSeenAt: ago(1),
      lastPicksAt: ago(1),
      lastPicksAdded: 7,
      week: { sent: 30, watched: 11, dismissed: 4, waiting: 15 },
    })!;
    expect(d.lines).toEqual([
      'ChatGPT last sent picks 1 hour ago (7 videos).',
      'Last 7 days: 30 picks, 11 watched, 4 turned down, 15 not watched yet.',
    ]);
    expect(d.warning).toBeUndefined();
  });

  it('warns after 2 hours without new picks', () => {
    const d = describeAssistant({ lastSeenAt: ago(3), lastPicksAt: ago(3) })!;
    expect(d.warning).toMatch(/No new picks for over 2 hours/);
    expect(d.warning).not.toMatch(/checked in/);
  });

  it("says when ChatGPT checked in but found nothing new", () => {
    const d = describeAssistant({ lastSeenAt: ago(0.5), lastPicksAt: ago(5) })!;
    expect(d.warning).toMatch(/checked in 30 minutes ago but sent nothing new/);
  });

  it('suggests setting up the task when ChatGPT has never sent picks', () => {
    const d = describeAssistant({ week: { sent: 0, watched: 0, dismissed: 0, waiting: 0 } })!;
    expect(d.lines).toEqual(["ChatGPT hasn't sent any picks yet."]);
    expect(d.warning).toMatch(/Set up ChatGPT's hourly task/);
  });
});

describe('Claude sending picks too', () => {
  const ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

  it('Settings shows each assistant on its own, ChatGPT first', () => {
    const d = describeAssistant({
      lastPicksAt: ago(0.1),
      by: {
        Claude: { lastSeenAt: ago(0.1), lastPicksAt: ago(0.1), lastPicksAdded: 8, week: { sent: 8, watched: 2, dismissed: 0, waiting: 6 } },
        ChatGPT: { lastSeenAt: ago(1), lastPicksAt: ago(1), lastPicksAdded: 5 },
      },
    })!;
    expect(d.names).toEqual(['ChatGPT', 'Claude']);
    expect(d.lines).toEqual([
      'ChatGPT last sent picks 1 hour ago (5 videos).',
      'Claude last sent picks 6 minutes ago (8 videos).',
      'Claude, last 7 days: 8 picks, 2 watched, 0 turned down, 6 not watched yet.',
    ]);
    expect(d.warning).toBeUndefined();
  });

  it('warns about the one that stopped, by name', () => {
    const d = describeAssistant({
      by: { ChatGPT: { lastPicksAt: ago(5) }, Claude: { lastPicksAt: ago(0.5) } },
    })!;
    expect(d.warning).toBe("No new picks from ChatGPT for over 2 hours: check that ChatGPT's hourly task is still running.");
  });

  it('with only Claude set up, it talks about Claude', () => {
    const d = describeAssistant({ by: { Claude: { lastPicksAt: ago(0.5), lastPicksAdded: 4 } } })!;
    expect(d.names).toEqual(['Claude']);
    expect(d.lines[0]).toBe('Claude last sent picks 30 minutes ago (4 videos).');
  });
});

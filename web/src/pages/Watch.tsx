import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { getChannelVideos, getForYou, getRating, getVideo, getVideos, rate, type Video } from '../api';
import { loadSettings, saveSettings } from '../config';
import { CATEGORY_LABEL, getBranding, getSkipSegments, segmentAt, type Segment } from '../community';
import { loadYTApi } from '../yt';
import { clearPreviewPos, markLiked, notInterested, recordWatch, seenIds, startPoint, startedWatching } from '../history';
import { dismissPick } from '../agent';
import { SubscribeButton } from './Channel';
import type { Queue } from '../components/VideoCard';
import { VideoGrid } from '../components/VideoGrid';
import { focusFirst, isTouch, openInYouTube, pushBackHandler, pushKeyHandler } from '../tv';
import { sendToTv } from '../remote';
import { syncSoon } from '../historySync';
import { fmtCount, fmtDuration, timeAgo } from '../util';


const ERRORS: Record<number, string> = {
  2: 'This video link is invalid.',
  5: 'This video cannot be played in this player.',
  100: 'This video was removed or is private.',
  101: 'The owner does not allow this video to play outside YouTube.',
  150: 'The owner does not allow this video to play outside YouTube.',
  153: 'YouTube refused to play this video here.',
};

type Mode = 'player' | 'details';

/** After a video starts, how long the player keeps applying your subtitle choice (YouTube loads them late). */
export const SUBTITLE_ENFORCE_MS = 5000;
/** Phone: a second tap within this time is a double-tap (jump 10 seconds). */
export const DOUBLE_TAP_MS = 300;

type Track = { languageCode?: string };
const tracksOf = (p: any): Track[] => {
  try {
    return p?.getOption?.('captions', 'tracklist') || [];
  } catch {
    return [];
  }
};
const currentTrack = (p: any): Track | undefined => {
  try {
    return p?.getOption?.('captions', 'track');
  } catch {
    return undefined;
  }
};

/** Turns the player's subtitles on (in your language, else the video's first) or off. */
export function applySubtitles(p: any, on: boolean, lang: string) {
  try {
    if (on) {
      p.loadModule?.('captions');
      const list = tracksOf(p);
      const pick = list.find((t) => t.languageCode === lang)?.languageCode || list[0]?.languageCode || lang;
      if (currentTrack(p)?.languageCode !== pick) p.setOption?.('captions', 'track', { languageCode: pick });
    } else if (currentTrack(p)?.languageCode || (p.getOptions?.() || []).some((m: string) => m === 'captions' || m === 'cc')) {
      p.setOption?.('captions', 'track', {});
      p.unloadModule?.('captions');
      p.unloadModule?.('cc');
    }
  } catch {
    /* player not ready, or the video has no subtitles */
  }
}

export const SAME_CHANNEL_COUNT = 4;

/** Videos to show under a video opened on its own: a few from the channel, then For you. */
export async function relatedVideos(video: Video): Promise<Video[]> {
  const [channel, forYou] = await Promise.all([
    getChannelVideos(video.channelId).then((p) => p.items).catch(() => [] as Video[]),
    getForYou().catch(() => [] as Video[]),
  ]);
  const seen = new Set([video.id, ...seenIds()]);
  const out: Video[] = [];
  const add = (v: Video) => {
    if (seen.has(v.id)) return;
    seen.add(v.id);
    out.push(v);
  };
  channel.slice(0, SAME_CHANNEL_COUNT + 1).forEach(add);
  forYou.forEach(add);
  channel.slice(SAME_CHANNEL_COUNT + 1).forEach(add);
  return out.slice(0, 40);
}

export function Watch() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const location = useLocation();
  const queue = (location.state as { queue?: Queue } | null)?.queue;
  /** Sent from the phone ("Play on TV"): start here. */
  const startAt = (location.state as { start?: number } | null)?.start;
  const fromPhone = (location.state as { fromPhone?: string } | null)?.fromPhone;

  const holder = useRef<HTMLDivElement>(null);
  const player = useRef<any>(null);
  const [ready, setReady] = useState(false);
  const [video, setVideo] = useState<Video>();
  const [mode, setMode] = useState<Mode>('player');
  // TV on-screen controls: hidden until you press a button on the remote (or the video is paused).
  const [osd, setOsd] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState({ cur: 0, dur: 0 });
  const [error, setError] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [betterTitle, setBetterTitle] = useState<string>();
  const segments = useRef<Segment[]>([]);
  const skippedSeg = useRef(new Set<string>());
  const noticeTimer = useRef(0);
  /** Until this time, player state blips (buffering etc.) come from an automatic skip: keep the OSD hidden. */
  const silentUntil = useRef(0);
  const flash = (text: string) => {
    setNotice(text);
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 2500);
  };
  const [rating, setRating] = useState<'like' | 'dislike' | 'none'>('none');
  const [upNext, setUpNext] = useState<Video[]>([]);
  const [descOpen, setDescOpen] = useState(false);
  const osdTimer = useRef<number>(0);
  const [subtitles, setSubtitles] = useState(() => loadSettings().subtitles);
  /** Until when the player keeps applying the subtitle choice for this video (0 = not started yet). */
  const subsUntil = useRef(0);
  const applySubs = () => {
    const s = loadSettings();
    if (player.current) applySubtitles(player.current, s.subtitles, s.subtitleLang);
  };
  // TV: YouTube's controls are hidden, so only your choice counts, always. Phone: after the first
  // seconds, YouTube's own CC button is yours to use.
  const enforcingSubs = () => !isTouch || subsUntil.current === 0 || Date.now() < subsUntil.current;
  /** Phone: remember a choice made with YouTube's own CC button, as YouTube does. */
  const rememberSubs = () => {
    const p = player.current;
    if (!isTouch || !p || enforcingSubs() || !tracksOf(p).length) return; // no subtitles in this video: nothing to learn
    const lang = currentTrack(p)?.languageCode;
    const s = loadSettings();
    if (!!lang !== s.subtitles || (lang && lang !== s.subtitleLang)) {
      saveSettings({ ...s, subtitles: !!lang, subtitleLang: lang || s.subtitleLang });
      setSubtitles(!!lang);
    }
  };
  const toggleSubtitles = () => {
    const s = { ...loadSettings(), subtitles: !loadSettings().subtitles };
    saveSettings(s);
    setSubtitles(s.subtitles);
    if (player.current) applySubtitles(player.current, s.subtitles, s.subtitleLang);
    flash(s.subtitles ? 'Subtitles on' : 'Subtitles off');
    if (s.subtitles) {
      // YouTube lists the tracks only once its captions module is in: check a moment later.
      window.setTimeout(() => {
        const p = player.current;
        if (!loadSettings().subtitles || !p) return;
        if (tracksOf(p).length) applySubtitles(p, true, s.subtitleLang);
        else flash('This video has no subtitles');
      }, 1500);
    }
  };
  const subsRef = useRef({ applySubs, enforcingSubs, rememberSubs, toggleSubtitles });
  subsRef.current = { applySubs, enforcingSubs, rememberSubs, toggleSubtitles };

  const modeRef = useRef(mode);
  modeRef.current = mode;
  const errorRef = useRef(error);
  errorRef.current = error;

  const nextIndex = queue && queue.index + 1 < queue.ids.length ? queue.index + 1 : -1;

  const showOsd = () => {
    setOsd(true);
    window.clearTimeout(osdTimer.current);
    osdTimer.current = window.setTimeout(() => {
      if (player.current?.getPlayerState?.() === 1) setOsd(false);
    }, 4000);
  };

  const goNext = () => {
    if (queue && nextIndex >= 0) {
      nav(`/watch/${queue.ids[nextIndex]}`, { replace: true, state: { queue: { ...queue, index: nextIndex } } });
      return true;
    }
    return false;
  };
  const goNextRef = useRef(goNext);
  goNextRef.current = goNext;

  // Create the player once.
  useEffect(() => {
    let destroyed = false;
    loadYTApi().then(() => {
      if (destroyed || !holder.current) return;
      const el = document.createElement('div');
      holder.current.appendChild(el);
      player.current = new window.YT.Player(el, {
        videoId: id,
        width: '100%',
        height: '100%',
        playerVars: {
          autoplay: 1,
          // Pick up where you left off (like YouTube).
          ...(startAt !== undefined
            ? { start: Math.floor(startAt) }
            : startPoint(id)
              ? { start: Math.floor(startPoint(id)!.pos) }
              : {}),
          // No YouTube controls on top of the video. TV: the remote drives our own.
          // Phone: tap to play/pause, double-tap a side to jump 10 seconds (see onPlayerTap).
          controls: 0,
          disablekb: 1,
          fs: 0,
          rel: 0,
          iv_load_policy: 3,
          ...(loadSettings().subtitles ? { cc_load_policy: 1 } : {}),
          cc_lang_pref: loadSettings().subtitleLang,
          playsinline: 1,
          modestbranding: 1,
          origin: window.location.origin,
        },
        events: {
          onReady: (e: any) => {
            setReady(true);
            subsRef.current.applySubs();
            e.target.playVideo();
          },
          // Subtitles load late (and YouTube may bring back ones a list preview turned on): apply your choice.
          onApiChange: () => subsRef.current.enforcingSubs() && subsRef.current.applySubs(),
          onStateChange: (e: any) => {
            if (e.data === 1 && subsUntil.current === 0) {
              subsUntil.current = Date.now() + SUBTITLE_ENFORCE_MS;
              subsRef.current.applySubs();
            }
            // A sponsor skip seeks, which briefly buffers: don't flash the play button and timeline.
            if (Date.now() < silentUntil.current && e.data !== 0) {
              if (e.data === 1) silentUntil.current = 0;
              return;
            }
            setPlaying(e.data === 1);
            if (e.data === 1) setError(null);
            if (e.data === 0) {
              if (!(loadSettings().autoplayNext && goNextRef.current())) setMode('details');
            }
            if (e.data === 2) setOsd(true); // paused: show where you are
          },
          onError: (e: any) => setError(e.data),
        },
      });
    });
    return () => {
      destroyed = true;
      subsRef.current.rememberSubs(); // before the player goes away
      try {
        player.current?.destroy();
      } catch {
        /* ignore */
      }
      player.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The phone sent the video that's already playing: jump to where the phone was.
  useEffect(() => {
    if (fromPhone && ready && startAt !== undefined) {
      player.current?.seekTo?.(startAt, true);
      player.current?.playVideo?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromPhone]);

  // Load video data + switch player when the id changes.
  useEffect(() => {
    subsUntil.current = 0; // a new video: apply the subtitle choice again when it starts
    setVideo(undefined);
    setError(null);
    setMode('player');
    setRating('none');
    setOsd(false); // opening a video: just the video, no controls on top
    if (ready) {
      const r = startAt !== undefined ? { pos: startAt } : startPoint(id);
      player.current?.loadVideoById(r ? { videoId: id, startSeconds: Math.floor(r.pos) } : id);
    }
    getVideo(id).then(setVideo).catch(() => {});
    getRating(id).then(setRating).catch(() => {});
    segments.current = [];
    skippedSeg.current = new Set();
    getSkipSegments(id).then((s) => (segments.current = s));
    setBetterTitle(undefined);
    if (loadSettings().betterTitles) getBranding(id).then((b) => setBetterTitle(b.title));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // "Up next": the rest of the list you came from. Otherwise, like YouTube, a few more from this
  // channel followed by your For you feed.
  useEffect(() => {
    if (!video) return;
    let alive = true;
    setDescOpen(false);
    const load = queue && nextIndex >= 0
      ? getVideos(queue.ids.slice(nextIndex, nextIndex + 24))
      : relatedVideos(video);
    load.then((v) => alive && setUpNext(v)).catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video?.id]);

  // Progress polling + learning: count the seconds you actually watch.
  const videoRef = useRef<Video | undefined>(undefined);
  videoRef.current = video;
  const watched = useRef(0);
  const lastSaved = useRef(0);
  const started = useRef(false);
  useEffect(() => {
    const t = window.setInterval(() => {
      const p = player.current;
      if (!p?.getCurrentTime) return;
      setTime({ cur: p.getCurrentTime() || 0, dur: p.getDuration() || 0 });
      if (p.getPlayerState?.() === 1) {
        // SponsorBlock: jump over sponsor reads etc. (each segment once, so you can go back to it)
        const seg = segmentAt(segments.current, p.getCurrentTime() || 0, skippedSeg.current);
        if (seg) {
          skippedSeg.current.add(seg.id);
          silentUntil.current = Date.now() + 3000;
          p.seekTo(seg.end, true);
          flash(CATEGORY_LABEL[seg.category] || 'Skipped segment');
        }
        watched.current += 0.5;
        if (videoRef.current && !started.current && watched.current >= 3) {
          started.current = true;
          startedWatching(videoRef.current);
        }
        if (videoRef.current && watched.current - lastSaved.current >= 15) {
          lastSaved.current = watched.current;
          recordWatch(videoRef.current, watched.current, p.getCurrentTime?.());
        }
      }
    }, 500);
    return () => window.clearInterval(t);
  }, []);
  // Save what was watched when switching video or leaving the player.
  useEffect(() => {
    watched.current = 0;
    lastSaved.current = 0;
    started.current = false;
    return () => {
      subsRef.current.rememberSubs();
      if (videoRef.current) {
        const p = player.current;
        // Ended: count as finished even if YouTube reports a time just short of the end.
        const pos = p?.getPlayerState?.() === 0 ? videoRef.current.duration : p?.getCurrentTime?.();
        recordWatch(videoRef.current, watched.current, pos);
        if (watched.current >= 3) clearPreviewPos(videoRef.current.id); // the watch position is newer now
        syncSoon(); // let the other device know
      }
    };
  }, [id]);

  // Remote control keys while the video is in front.
  useEffect(() => {
    if (isTouch) return;
    const off = pushKeyHandler((e) => {
      if (modeRef.current !== 'player' || errorRef.current) return false;
      const p = player.current;
      if (!p?.getPlayerState) return false;
      silentUntil.current = 0; // you pressed something: show what really happens
      const seek = (d: number) => {
        p.seekTo(Math.max(0, (p.getCurrentTime() || 0) + d), true);
        showOsd();
      };
      switch (e.key) {
        case 'Enter':
        case ' ':
        case 'MediaPlayPause':
          p.getPlayerState() === 1 ? p.pauseVideo() : p.playVideo();
          showOsd();
          return true;
        case 'MediaPlay':
          p.playVideo();
          return true;
        case 'MediaPause':
          p.pauseVideo();
          return true;
        case 'ArrowLeft':
          seek(-10);
          return true;
        case 'ArrowRight':
          seek(10);
          return true;
        case 'MediaRewind':
          seek(-30);
          return true;
        case 'MediaFastForward':
          seek(30);
          return true;
        case 'MediaTrackNext':
          goNextRef.current();
          return true;
        case 'ArrowUp':
          showOsd();
          return true;
        case 'ArrowDown':
          setMode('details');
          return true;
        case 'ClosedCaptionToggle':
        case 'Subtitle':
          subsRef.current.toggleSubtitles();
          showOsd();
          return true;
      }
      return false;
    });
    const offBack = pushBackHandler(() => {
      // TV: Back first closes the details panel. Phones go straight back (Android back gesture).
      if (!isTouch && modeRef.current === 'details') {
        setMode('player');
        showOsd();
        return true;
      }
      return false;
    });
    return () => {
      off();
      offBack();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (mode === 'details') requestAnimationFrame(() => focusFirst());
    else (document.activeElement as HTMLElement | null)?.blur();
  }, [mode]);

  const toggleRate = async (r: 'like' | 'dislike') => {
    const nextR = rating === r ? 'none' : r;
    setRating(nextR);
    if (video) markLiked(video, nextR === 'like');
    if (video && nextR === 'dislike') notInterested(video);
    rate(id, nextR).catch(() => setRating(rating));
  };

  // Phone: the video has no controls on it. One tap plays/pauses; a quick second tap on the
  // left or right half jumps 10 seconds back or forward instead (like YouTube's double-tap).
  const lastTap = useRef({ at: 0, timer: 0 });
  const onPlayerTap = (e: MouseEvent<HTMLDivElement>) => {
    const p = player.current;
    if (!isTouch || !p?.getPlayerState) return;
    const now = Date.now();
    const t = lastTap.current;
    if (now - t.at < DOUBLE_TAP_MS) {
      window.clearTimeout(t.timer);
      t.at = 0;
      const r = e.currentTarget.getBoundingClientRect();
      const back = e.clientX - r.left < r.width / 2;
      p.seekTo(Math.max(0, (p.getCurrentTime?.() || 0) + (back ? -10 : 10)), true);
      flash(back ? '« 10 seconds' : '10 seconds »');
      return;
    }
    t.at = now;
    t.timer = window.setTimeout(() => {
      t.at = 0;
      p.getPlayerState() === 1 ? p.pauseVideo() : p.playVideo();
    }, DOUBLE_TAP_MS);
  };

  const pct = time.dur ? (time.cur / time.dur) * 100 : 0;

  return (
    <div className={`watch${isTouch ? ' web' : ''}`}>
      <div className="player" ref={holder} onClick={onPlayerTap} />
      {notice && (
        <div className="skip-notice" role="status">
          {notice}
        </div>
      )}

      {!isTouch && mode === 'player' && !error && osd && (
        <div className="osd">
          <div className="osd-top">
            <div className="osd-title">{video?.title}</div>
            <div className="card-meta">{video?.channelTitle}</div>
          </div>
          <div className="osd-bottom">
            <div className="osd-state">{playing ? '❚❚' : '▶'}</div>
            <div className="progress">
              <div className="progress-fill" style={{ width: `${pct}%` }} />
            </div>
            <div className="osd-time">
              {fmtDuration(time.cur) || '0:00'} / {fmtDuration(time.dur)}
            </div>
            {subtitles && <div className="osd-cc">CC</div>}
          </div>
          <div className="osd-hint">OK play/pause • ◀ ▶ 10s • ▼ more &amp; subtitles</div>
        </div>
      )}

      {error && (isTouch || mode === 'player') && (
        <div className="player-error" data-focus-trap>
          <p>{ERRORS[error] || `Playback error (${error}).`}</p>
          <div className="row">
            <button className="btn primary focusable" data-autofocus onClick={() => openInYouTube(id)}>
              Open in YouTube app
            </button>
            {nextIndex >= 0 && (
              <button className="btn focusable" onClick={goNext}>
                Next video
              </button>
            )}
            <button className="btn focusable" onClick={() => setMode('details')}>
              Details
            </button>
          </div>
        </div>
      )}

      {(isTouch || mode === 'details') && (
        <div className="details" data-focus-trap>
          <div className="details-inner">
            <h1>{betterTitle || video?.title}</h1>
            {!isTouch && (
              <div className="card-meta">
                {video && `${fmtCount(video.views)} views • ${timeAgo(video.publishedAt)}`}
              </div>
            )}
            <div className="row actions">
              {!isTouch && (
                <button className="btn focusable" data-autofocus onClick={() => setMode('player')}>
                  ▲ Back to video
                </button>
              )}
              <button className={`btn focusable${rating === 'like' ? ' on' : ''}`} onClick={() => toggleRate('like')}>
                👍 {video ? fmtCount(video.likes) : ''}
              </button>
              <button className={`btn focusable${rating === 'dislike' ? ' on' : ''}`} onClick={() => toggleRate('dislike')}>
                👎
              </button>
              {video && (
                <button className="btn focusable" onClick={() => nav(`/channel/${video.channelId}`)}>
                  {video.channelTitle}
                </button>
              )}
              {video && <SubscribeButton channelId={video.channelId} />}
              <button className={`btn focusable${subtitles ? ' on' : ''}`} onClick={toggleSubtitles}>
                Subtitles: {subtitles ? 'On' : 'Off'}
              </button>
              {isTouch && (
                <button
                  className="btn focusable"
                  onClick={() => {
                    const at = player.current?.getCurrentTime?.() || 0;
                    sendToTv(id, at)
                      .then(() => {
                        player.current?.pauseVideo?.();
                        flash('Playing on your TV');
                      })
                      .catch(() => flash("Couldn't reach the TV"));
                  }}
                >
                  📺 Play on TV
                </button>
              )}
              <button className="btn focusable" onClick={() => openInYouTube(id)}>
                Open in YouTube
              </button>
              {video && (
                <button
                  className="btn focusable"
                  onClick={() => {
                    notInterested(video);
                    dismissPick({ videoId: video.id });
                    if (!goNext()) nav(-1);
                  }}
                >
                  Not interested
                </button>
              )}
            </div>
            {isTouch ? (
              video && (
                // Like YouTube: a small box with views and two lines of description; tap for the rest.
                <button className={`desc-box${descOpen ? ' open' : ''}`} onClick={() => setDescOpen(!descOpen)}>
                  <span className="desc-meta">
                    {fmtCount(video.views)} views • {timeAgo(video.publishedAt)}
                  </span>
                  {video.description && <span className="description">{video.description}</span>}
                  {video.description && <span className="desc-more">{descOpen ? 'Show less' : '…more'}</span>}
                </button>
              )
            ) : (
              video?.description && <p className="description">{video.description.slice(0, 700)}</p>
            )}
            {upNext.length > 0 && (
              <>
                <h2 className="section-title">{queue && nextIndex >= 0 ? 'Up next' : isTouch ? 'Up next' : `More from ${video?.channelTitle}`}</h2>
                <VideoGrid videos={upNext} title="Up next" />
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

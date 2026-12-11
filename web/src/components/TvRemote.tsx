import { useEffect, useRef, useState } from 'react';
import { getTvStatus, sendRemote, type RemoteType, type TvStatus } from '../remote';
import { fmtDuration } from '../util';

/** How often the open remote asks what the TV is playing. */
export const STATUS_POLL_MS = 2500;
/** No word from the TV after this long: MyTube probably isn't open on it. */
export const TV_SILENT_MS = 9000;

/**
 * Phone: a remote for the TV. Shows what the TV is playing and sends play/pause, seek and next.
 * The TV picks commands up within a second or two once the remote is open.
 */
export function TvRemote({ onClose }: { onClose: () => void }) {
  const [tv, setTv] = useState<TvStatus | null>(null);
  const [opened] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const optimistic = useRef<boolean | null>(null);

  useEffect(() => {
    let alive = true;
    // Wake the TV up so it checks quickly and says what it's playing.
    sendRemote({ type: 'hello' }).catch(() => alive && setError("Couldn't reach your MyTube server"));
    const poll = () =>
      getTvStatus()
        .then((st) => {
          if (!alive) return;
          setTv(st && st.at >= opened - 60_000 ? st : null);
          optimistic.current = null;
        })
        .catch(() => {});
    poll();
    const t = window.setInterval(() => {
      setNow(Date.now());
      poll();
    }, STATUS_POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [opened]);

  const send = (type: RemoteType, by?: number) => {
    setBusy(true);
    if (type === 'toggle' && tv) optimistic.current = !(optimistic.current ?? tv.playing);
    sendRemote({ type, by })
      .then(() => setError(undefined))
      .catch(() => setError("Couldn't reach the TV"))
      .finally(() => setBusy(false));
  };

  const playing = optimistic.current ?? tv?.playing;
  const pos = tv?.pos !== undefined ? Math.min(tv.dur || Infinity, tv.pos + (tv.playing ? Math.max(0, now - tv.at) / 1000 : 0)) : 0;
  const waiting = !tv && now - opened > TV_SILENT_MS;

  return (
    <div className="tv-remote" role="dialog" aria-label="TV remote">
      <div className="tv-remote-head">
        <span className="tv-remote-label">📺 TV remote</span>
        <button className="tv-remote-close" onClick={onClose} aria-label="Close remote">
          ✕
        </button>
      </div>
      <div className="tv-remote-now">
        {tv?.videoId ? (
          <>
            <div className="tv-remote-title">{tv.title || 'Playing on your TV'}</div>
            <div className="card-meta">
              {tv.channelTitle ? `${tv.channelTitle} • ` : ''}
              {fmtDuration(pos) || '0:00'} / {fmtDuration(tv.dur || 0)}
              {tv.queued ? ` • ${tv.queued} queued` : ''}
            </div>
          </>
        ) : (
          <div className="card-meta">
            {tv
              ? 'Nothing is playing on the TV. Use Play on TV or Queue on TV on a video.'
              : waiting
                ? 'No answer from the TV yet. Is MyTube open on it?'
                : 'Connecting to your TV…'}
          </div>
        )}
      </div>
      <div className="tv-remote-buttons">
        <button className="btn" disabled={busy} onClick={() => send('seek', -10)} aria-label="Back 10 seconds">
          ⏪ 10
        </button>
        <button className="btn primary" disabled={busy} onClick={() => send('toggle')} aria-label={playing ? 'Pause' : 'Play'}>
          {playing ? '❚❚' : '▶'}
        </button>
        <button className="btn" disabled={busy} onClick={() => send('seek', 10)} aria-label="Forward 10 seconds">
          10 ⏩
        </button>
        <button className="btn" disabled={busy} onClick={() => send('next')} aria-label="Next video">
          ⏭
        </button>
      </div>
      {error && (
        <div className="tv-remote-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { clearCache } from '../api';
import { signOut } from '../auth';
import { loadRemotePrefs, defaultSettings, loadSettings, saveSettings, type RemotePrefs, type Settings as S } from '../config';
import { android, focusEl, isTouch, isTVApp } from '../tv';
import { buildProfile, clearHistory } from '../history';
import {
  assistantSummaries,
  clearAssistantShorts,
  getClaudeAddress,
  getPicks,
  loadAssistantStatus,
  newClaudeAddress,
  removeAssistantPref,
  resetAssistantPrefs,
  type AssistantSummary,
  type PrefList,
} from '../agent';
import { clearHistoryEverywhere, syncSoon } from '../historySync';
import { importTakeoutFile } from '../ytImport';
import { canSelfUpdate, checkForUpdate, installUpdate, installedVersion, useUpdate } from '../update';
import { timeAgo } from '../util';
import { canWake, turnWakeOff, turnWakeOn, wakeCanOpen, wakeOn } from '../wake';

// ── Small building blocks ──────────────────────────────────────

const ICONS: Record<string, string> = {
  play: 'M8 5v14l11-7z',
  spark: 'M12 2l2.4 6.6L21 11l-6.6 2.4L12 20l-2.4-6.6L3 11l6.6-2.4z',
  link: 'M3.9 12a3.1 3.1 0 013.1-3.1h4V7H7a5 5 0 000 10h4v-1.9H7A3.1 3.1 0 013.9 12zM8 13h8v-2H8v2zm9-6h-4v1.9h4a3.1 3.1 0 010 6.2h-4V17h4a5 5 0 000-10z',
  history:
    'M13 3a9 9 0 00-9 9H1l3.89 3.89.07.14L9 12H6c0-3.87 3.13-7 7-7s7 3.13 7 7-3.13 7-7 7c-1.93 0-3.68-.79-4.94-2.06l-1.42 1.42A8.95 8.95 0 0013 21a9 9 0 000-18zm-1 5v5l4.28 2.54.72-1.21-3.5-2.08V8H12z',
  download: 'M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z',
  person: 'M12 12a4 4 0 100-8 4 4 0 000 8zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z',
  block: 'M12 2a10 10 0 100 20 10 10 0 000-20zM4 12a8 8 0 0112.9-6.3L5.7 16.9A7.95 7.95 0 014 12zm8 8a7.95 7.95 0 01-4.9-1.7L18.3 7.1A8 8 0 0112 20z',
};

function CardIcon({ name }: { name: string }) {
  return (
    <span className="settings-card-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24">
        <path d={ICONS[name]} fill="currentColor" />
      </svg>
    </span>
  );
}

/** One group of settings: a rounded card with a title. */
function Card({ title, sub, icon, children, className = '' }: { title: string; sub?: ReactNode; icon: string; children: ReactNode; className?: string }) {
  return (
    <section className={`settings-card ${className}`} aria-label={title}>
      <header className="settings-card-head">
        <CardIcon name={icon} />
        <div>
          <h2>{title}</h2>
          {sub && <div className="settings-card-sub">{sub}</div>}
        </div>
      </header>
      {children}
    </section>
  );
}

/** A whole row you press (or tap) to turn something on or off. */
function Toggle({ label, hint, on, onChange }: { label: string; hint?: ReactNode; on: boolean; onChange: () => void }) {
  return (
    <button className="toggle-row focusable" role="switch" aria-checked={on} onClick={onChange}>
      <span className="toggle-text">
        <span className="toggle-label">{label}</span>
        {hint && <span className="toggle-hint">{hint}</span>}
      </span>
      <span className="switch" aria-hidden="true" />
    </button>
  );
}

/**
 * A button that asks first: pressing it shows the question with "Cancel" and the real action.
 * On the TV the remote lands on Cancel, so a stray OK never does the risky thing.
 */
export function ConfirmButton({
  label,
  question,
  confirmLabel,
  onConfirm,
  danger = false,
}: {
  label: string;
  question: string;
  confirmLabel: string;
  onConfirm: () => void;
  danger?: boolean;
}) {
  const [asking, setAsking] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const wasAsking = useRef(false);
  useEffect(() => {
    if (asking) focusEl(cancel.current, false);
    else if (wasAsking.current) focusEl(trigger.current, false);
    wasAsking.current = asking;
  }, [asking]);
  if (!asking)
    return (
      <button ref={trigger} className={`btn focusable${danger ? ' warn' : ''}`} onClick={() => setAsking(true)}>
        {label}
      </button>
    );
  return (
    <div className="confirm-box" role="group" aria-label={label}>
      <p>{question}</p>
      <div className="confirm-actions">
        <button ref={cancel} className="btn focusable" onClick={() => setAsking(false)}>
          Cancel
        </button>
        <button
          className={`btn focusable ${danger ? 'danger' : 'primary'}`}
          onClick={() => {
            setAsking(false);
            onConfirm();
          }}
        >
          {confirmLabel}
        </button>
      </div>
    </div>
  );
}

/** Interests, channels and so on as chips. Press one to remove it (press again to confirm). */
function TagList({ items, onRemove, limit = 12 }: { items: string[]; onRemove?: (item: string) => void; limit?: number }) {
  const [all, setAll] = useState(false);
  const [armed, setArmed] = useState<string>();
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(undefined), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  const shown = all ? items : items.slice(0, limit);
  return (
    <div className="tag-chips">
      {shown.map((item) =>
        onRemove ? (
          <button
            key={item}
            className={`tag focusable${armed === item ? ' armed' : ''}`}
            title={armed === item ? `Press again to remove ${item}` : `Remove ${item}`}
            onClick={() => (armed === item ? (setArmed(undefined), onRemove(item)) : setArmed(item))}
            onBlur={() => armed === item && setArmed(undefined)}
          >
            {armed === item ? `Remove ${item}?` : item}
            <span className="x" aria-hidden="true">
              ×
            </span>
          </button>
        ) : (
          <span key={item} className="tag static">
            {item}
          </span>
        ),
      )}
      {items.length > limit && (
        <button className="tag more focusable" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${items.length}`}
        </button>
      )}
    </div>
  );
}

// ── Sections ───────────────────────────────────────────────────

/** Import what you watched in YouTube itself (Google Takeout), so For you knows your habits there too. */
function YouTubeImport({ onDone }: { onDone: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [msg, setMsg] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [steps, setSteps] = useState(false);
  const pick = async (file?: File) => {
    if (!file) return;
    setBusy(true);
    setMsg('Reading…');
    try {
      const { found, added } = await importTakeoutFile(file);
      setMsg(
        found === 0
          ? 'No YouTube videos found in this file.'
          : `Imported ${added} videos you watched in YouTube${added < found ? ` (of ${found}: older than 4 months, already known, or over 500 skipped)` : ''}.`,
      );
      clearCache('fy.');
      syncSoon(500); // the TV gets them too
      onDone();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };
  return (
    <div className="settings-sub">
      <h3>Your YouTube watch history</h3>
      <p className="muted small">
        YouTube doesn't share your watch history with apps. Import it from Google so "For you" knows which channels you always watch.
      </p>
      {isTouch ? (
        <>
          {steps && (
            <ol className="steps">
              <li>Open takeout.google.com, tap "Deselect all" and select only "YouTube and YouTube Music".</li>
              <li>Under "All YouTube data included", keep only "history".</li>
              <li>Under "Multiple formats", set History to JSON.</li>
              <li>Create the export, download the .zip and choose it here.</li>
            </ol>
          )}
          <input ref={input} type="file" accept=".zip,.json,application/zip,application/json" hidden onChange={(e) => pick(e.target.files?.[0])} />
          <div className="settings-actions">
            <button className="btn focusable" disabled={busy} onClick={() => input.current?.click()}>
              Import YouTube history
            </button>
            <button className="btn link focusable" aria-expanded={steps} onClick={() => setSteps(!steps)}>
              {steps ? 'Hide steps' : 'How to get the file'}
            </button>
          </div>
        </>
      ) : (
        <p className="muted small">Import it on your phone (MyTube, Settings); it shows up here on the TV by itself.</p>
      )}
      {msg && (
        <p className="muted small" role="status">
          {msg}
        </p>
      )}
    </div>
  );
}

function AppUpdates() {
  const u = useUpdate();
  const installed = installedVersion();
  if (installed === null) return null;
  const line =
    u.status === 'checking' ? 'Checking…'
    : u.status === 'none' ? 'You have the latest version.'
    : u.status === 'available' ? `Version 1.${u.update!.version} is available.`
    : u.status === 'downloading' ? `Downloading… ${Math.round(u.progress || 0)}%`
    : u.status === 'permission' ? 'Allow MyTube to install apps, then come back.'
    : u.status === 'confirm' ? 'Confirm the install on screen.'
    : u.status === 'error' ? `Couldn't update: ${u.error}`
    : '';
  return (
    <Card title="App updates" icon="download" sub={`Installed: version 1.${installed}`}>
      {line && <p className="muted update-line">{line}</p>}
      <div className="settings-actions">
        {u.status === 'available' && canSelfUpdate() ? (
          <button className="btn primary focusable" onClick={installUpdate}>
            Update now
          </button>
        ) : (
          <button className="btn focusable" onClick={() => checkForUpdate()}>
            Check for updates
          </button>
        )}
      </div>
    </Card>
  );
}

/** TV only: let Claude turn this TV on. */
function TurnOnFromClaude() {
  const [on, setOn] = useState(wakeOn);
  const [canOpen, setCanOpen] = useState(wakeCanOpen);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Back from Android's permission screen: see whether it was allowed.
  useEffect(() => {
    const look = () => document.visibilityState === 'visible' && setCanOpen(wakeCanOpen());
    document.addEventListener('visibilitychange', look);
    return () => document.removeEventListener('visibilitychange', look);
  }, []);
  if (!canWake()) return null;
  const change = async () => {
    if (busy) return;
    const next = !on;
    setBusy(true);
    setError(undefined);
    try {
      await (next ? turnWakeOn() : turnWakeOff());
      setOn(next);
    } catch (e) {
      setOn(next && wakeOn());
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Turn on from Claude" icon="link" sub='Say "turn on the TV" in Claude'>
      <Toggle
        label="Let Claude turn on this TV"
        hint="MyTube keeps a small connection open (through ntfy.sh) while the TV sleeps"
        on={on}
        onChange={change}
      />
      {on && !canOpen && (
        <>
          <p className="assistant-warning">To open by itself, MyTube needs "Display over other apps" in Android's settings.</p>
          <div className="settings-actions">
            <button className="btn focusable" onClick={() => android?.askWakePermission?.()}>
              Open Android settings
            </button>
          </div>
        </>
      )}
      {error && (
        <p className="assistant-warning" role="alert">
          That didn't work: {error}
        </p>
      )}
    </Card>
  );
}

/** One assistant's picks at a glance: when it last sent some and how this week went. */
function AssistantPanel({ a }: { a: AssistantSummary }) {
  const w = a.week || { sent: 0, watched: 0, dismissed: 0, waiting: 0 };
  const state = !a.lastPicksAt ? 'idle' : a.ok ? 'ok' : 'warn';
  return (
    <div className="assistant-panel" role="group" aria-label={a.name}>
      <div className="assistant-head">
        <span className="assistant-name">
          <span className={`assistant-avatar ${a.name.toLowerCase()}`} aria-hidden="true">
            {a.name[0]}
          </span>
          {a.name}
        </span>
        <span className={`pill ${state}`}>{state === 'ok' ? 'Sending picks' : state === 'warn' ? 'Needs a look' : 'Not set up'}</span>
      </div>
      <p className="assistant-last">
        {a.lastPicksAt
          ? `Last picks ${timeAgo(a.lastPicksAt)}${a.lastPicksAdded ? ` · ${a.lastPicksAdded} ${a.lastPicksAdded === 1 ? 'video' : 'videos'}` : ''}`
          : 'No picks yet'}
      </p>
      <div className="stat-grid">
        {(
          [
            ['Picks', w.sent],
            ['Watched', w.watched],
            ['Turned down', w.dismissed],
            ['Waiting', w.waiting],
          ] as const
        ).map(([label, n]) => (
          <div key={label} className="stat">
            <b>{n}</b>
            <span>{label}</span>
          </div>
        ))}
      </div>
      <p className="stat-caption">Last 7 days</p>
      {a.warning && (
        <p className="assistant-warning" role="alert">
          {a.warning}
        </p>
      )}
    </div>
  );
}

/** Claude's connector address, copied on the phone and pasted into Claude's "Add custom connector". */
export function ConnectClaude({ canCopy = !isTVApp, connected = false }: { canCopy?: boolean; connected?: boolean }) {
  const [address, setAddress] = useState<string | null>(null);
  const [state, setState] = useState<'idle' | 'copied' | 'failed' | 'none' | 'renewed'>('idle');
  const [open, setOpen] = useState(!connected);
  useEffect(() => setOpen(!connected), [connected]);
  useEffect(() => {
    if (!canCopy) return;
    let live = true;
    getClaudeAddress()
      .then((a) => live && (a ? setAddress(a) : setState('none')))
      .catch(() => live && setState('none'));
    return () => {
      live = false;
    };
  }, [canCopy]);
  const copy = (a: string) =>
    navigator.clipboard
      .writeText(a)
      .then(() => setState('copied'))
      .catch(() => setState('failed'));

  return (
    <Card title="Claude connection" icon="link" sub={connected ? 'Connected. Claude is sending picks.' : 'Not connected yet'} className="connect-claude">
      {!canCopy ? (
        <p className="muted small">To connect Claude, open MyTube Settings on your phone and copy Claude's address.</p>
      ) : state === 'none' ? (
        <p className="muted small">Claude's address is only shown to the account that set up MyTube.</p>
      ) : (
        <>
          {connected && (
            <div className="settings-actions">
              <button className="btn focusable" aria-expanded={open} onClick={() => setOpen(!open)}>
                {open ? 'Hide connection settings' : 'Manage connection'}
              </button>
            </div>
          )}
          {open && (
            <div className="connect-body">
              <ol className="steps">
                <li>In Claude, open Settings, then Connectors.</li>
                <li>Add a custom connector named MyTube.</li>
                <li>Paste the address you copy here.</li>
              </ol>
              <p className="muted small">Keep the address private: anyone who has it can add picks.</p>
              <div className="settings-actions">
                <button className="btn primary focusable" disabled={!address} onClick={() => address && copy(address)}>
                  {state === 'copied' ? 'Copied' : 'Copy address for Claude'}
                </button>
                {address && (
                  <ConfirmButton
                    label="New address"
                    danger
                    question="Make a new address? The old one stops working, so Claude is disconnected until you paste the new one into Claude."
                    confirmLabel="Make new address"
                    onConfirm={() =>
                      newClaudeAddress()
                        .then((a) => (a ? (setAddress(a), setState('renewed')) : setState('none')))
                        .catch(() => setState('failed'))
                    }
                  />
                )}
              </div>
              {state === 'renewed' && (
                <p className="assistant-warning" role="status">
                  New address made. Copy it and paste it into Claude to reconnect.
                </p>
              )}
            </div>
          )}
          {state === 'failed' && <p className="assistant-warning">That didn't work. Try again in a moment.</p>}
        </>
      )}
    </Card>
  );
}

const PREF_GROUPS: [PrefList, string][] = [
  ['interests', 'Interests'],
  ['favoriteChannels', 'Favourite channels'],
  ['liveTopics', 'Live topics'],
  ['dislikedTopics', 'Hidden topics'],
  ['blockedChannels', 'Blocked channels'],
  ['blockedWords', 'Blocked words'],
];

/** What ChatGPT and Claude set (interests, channels, hidden topics), as chips you can remove. */
function AssistantPrefs({ remote, setRemote, names }: { remote: RemotePrefs; setRemote: (r: RemotePrefs) => void; names: string }) {
  const [error, setError] = useState(false);
  const groups = PREF_GROUPS.filter(([key]) => remote[key].length);
  const remove = (key: PrefList, item: string) => {
    // Show it gone at once; the hub's answer replaces it.
    setRemote({ ...remote, [key]: remote[key].filter((x) => x !== item) });
    setError(false);
    removeAssistantPref(key, item)
      .then((r) => {
        setRemote(r);
        clearCache('fy.');
      })
      .catch(() => (setError(true), setRemote(loadRemotePrefs())));
  };
  if (!groups.length && remote.hideShorts === undefined)
    return <p className="muted small">Nothing yet. Ask {names.replace(' and ', ' or ')}, e.g. "add chess and physics to my MyTube interests".</p>;
  return (
    <>
      {groups.map(([key, label]) => (
        <div key={key} className="pref-group">
          <h3 className="pref-label">
            {label} <span className="count">{remote[key].length}</span>
          </h3>
          <TagList items={remote[key]} onRemove={(item) => remove(key, item)} />
        </div>
      ))}
      {remote.hideShorts !== undefined && (
        <p className="muted small">Shorts: {remote.hideShorts ? 'hidden' : 'shown'} by your assistant. You can change this under Playback.</p>
      )}
      {groups.length > 0 && <p className="muted tiny">Press a chip to remove it, then press it again to confirm.</p>}
      {error && <p className="assistant-warning">Couldn't remove that. Try again in a moment.</p>}
      <div className="settings-actions">
        <ConfirmButton
          label={`Reset ${names} preferences`}
          danger
          question={`Clear everything ${names} set here: interests, channels, hidden topics and the Shorts choice?`}
          confirmLabel="Reset preferences"
          onConfirm={() => {
            resetAssistantPrefs()
              .then(setRemote)
              .catch(() => {});
            clearCache('fy.');
          }}
        />
      </div>
    </>
  );
}

// ── The page ───────────────────────────────────────────────────

export function Settings() {
  const [s, setS] = useState<S>(loadSettings);
  const [profile, setProfile] = useState(buildProfile);
  const [remote, setRemote] = useState(loadRemotePrefs);
  const [assistant, setAssistant] = useState(loadAssistantStatus);
  const [refreshed, setRefreshed] = useState(false);
  useEffect(() => {
    let live = true;
    getPicks(true)
      .then(() => live && (setAssistant(loadAssistantStatus()), setRemote(loadRemotePrefs())))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  const summaries = assistantSummaries(assistant);
  const names = summaries.map((a) => a.name).join(' and ') || 'ChatGPT';
  const claudeConnected = !!summaries.find((a) => a.name === 'Claude')?.lastPicksAt;
  const update = (patch: Partial<S>) => {
    const next = { ...s, ...patch };
    setS(next);
    saveSettings(next);
    clearCache();
  };
  const shortsByAssistant = remote.hideShorts !== undefined;
  const shortsHidden = remote.hideShorts ?? s.hideShorts;

  return (
    <div className="page settings">
      <h1 className="settings-title">Settings</h1>

      <Card title="Playback" icon="play">
        <Toggle
          label="Hide Shorts"
          on={shortsHidden}
          hint={shortsByAssistant ? 'Set by your assistant. Changing it here takes the choice back.' : 'Keep Shorts out of your feeds'}
          onChange={() => {
            if (shortsByAssistant) {
              setRemote({ ...remote, hideShorts: undefined });
              clearAssistantShorts()
                .then(setRemote)
                .catch(() => {});
            }
            update({ hideShorts: !shortsHidden });
          }}
        />
        <Toggle label="Autoplay next" hint="Play the next video when one ends" on={s.autoplayNext} onChange={() => update({ autoplayNext: !s.autoplayNext })} />
        {isTouch && (
          <Toggle
            label="Previews while browsing"
            hint="Play a silent preview as you scroll"
            on={s.previewOnBrowse}
            onChange={() => update({ previewOnBrowse: !s.previewOnBrowse })}
          />
        )}
        {isTouch && (
          <Toggle
            label="Enlarge previews"
            hint="Grow the preview into the middle of the screen"
            on={s.zoomPreviews}
            onChange={() => update({ zoomPreviews: !s.zoomPreviews })}
          />
        )}
        <Toggle label="Subtitles" hint="Show captions when a video has them" on={s.subtitles} onChange={() => update({ subtitles: !s.subtitles })} />
        <Toggle label="Skip sponsors" hint="Jump over sponsor segments (SponsorBlock)" on={s.skipSponsors} onChange={() => update({ skipSponsors: !s.skipSponsors })} />
        <Toggle label="Better titles" hint="Fewer clickbait titles and thumbnails (DeArrow)" on={s.betterTitles} onChange={() => update({ betterTitles: !s.betterTitles })} />
        <p className="muted tiny">SponsorBlock and DeArrow are community projects (sponsor.ajay.app), data under CC BY-NC-SA 4.0.</p>
      </Card>

      <Card title={names} icon="spark" sub="The picks they send you, and what they've learned you like">
        {summaries.length > 0 && (
          <div className="assistant-grid">
            {summaries.map((a) => (
              <AssistantPanel key={a.name} a={a} />
            ))}
          </div>
        )}
        <AssistantPrefs remote={remote} setRemote={setRemote} names={names} />
      </Card>

      <ConnectClaude connected={claudeConnected} />

      <TurnOnFromClaude />

      <Card title="Watch history" icon="history" sub={`${profile.watches} ${profile.watches === 1 ? 'video' : 'videos'} watched in MyTube`}>
        {profile.watches < 3 ? (
          <p className="muted small">Watch a few videos and "For you" will start adapting to you.</p>
        ) : (
          <>
            <div className="pref-group">
              <h3 className="pref-label">Top channels</h3>
              <TagList items={profile.channels.slice(0, 6).map((c) => c.title)} />
            </div>
            <div className="pref-group">
              <h3 className="pref-label">Top topics</h3>
              <TagList items={profile.terms.slice(0, 10).map((t) => t.term)} />
            </div>
          </>
        )}
        <div className="settings-actions">
          <ConfirmButton
            label="Clear watch history"
            danger
            question='Clear your watch history on the TV and phone? "For you" starts learning again from scratch.'
            confirmLabel="Clear history"
            onConfirm={() => {
              clearHistory();
              clearHistoryEverywhere().catch(() => {});
              clearCache('fy.');
              setProfile(buildProfile());
            }}
          />
        </div>
        <YouTubeImport onDone={() => setProfile(buildProfile())} />
      </Card>

      {(s.blockedChannels.length > 0 || s.blockedKeywords.length > 0) && (
        <Card title="Blocked" icon="block" sub="Edit these in config.ts">
          {s.blockedChannels.length > 0 && (
            <div className="pref-group">
              <h3 className="pref-label">Channels</h3>
              <TagList items={s.blockedChannels} />
            </div>
          )}
          {s.blockedKeywords.length > 0 && (
            <div className="pref-group">
              <h3 className="pref-label">Words</h3>
              <TagList items={s.blockedKeywords} />
            </div>
          )}
        </Card>
      )}

      <AppUpdates />

      <Card title="Account" icon="person">
        <div className="settings-actions">
          <button
            className="btn focusable"
            onClick={() => {
              clearCache();
              setRefreshed(true);
            }}
          >
            {refreshed ? 'Feeds refreshed' : 'Refresh feeds'}
          </button>
          <ConfirmButton
            label="Reset settings"
            question="Put the Playback settings back to how they started? Your history and picks stay."
            confirmLabel="Reset settings"
            onConfirm={() => update({ ...defaultSettings })}
          />
          <ConfirmButton label="Sign out" danger question="Sign out of MyTube on this device?" confirmLabel="Sign out" onConfirm={signOut} />
          {android && (
            <button className="btn focusable" onClick={() => android!.exitApp()}>
              Exit app
            </button>
          )}
        </div>
      </Card>

      <p className="settings-footer">
        App version {android?.appVersion?.() || 'web'} · web build {__BUILD__}
      </p>
    </div>
  );
}

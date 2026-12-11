import { useEffect, useState } from 'react';
import { Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { isSignedIn, onAuthChange } from './auth';
import { syncProfile } from './agent';
import { startPreviews } from './preview';
import { addToTvQueue, listenForTvCommands, reportTvStatus, runControl, type Control } from './remote';
import { fetchSaved } from './saved';
import { startHistorySync } from './historySync';
import { isTVApp } from './tv';
import { Sidebar } from './components/Sidebar';
import { PhoneChrome } from './components/PhoneChrome';
import { UpdateBanner } from './components/UpdateBanner';
import { Channel } from './pages/Channel';
import { Home } from './pages/Home';
import { History } from './pages/History';
import { Library, Playlist } from './pages/Library';
import { Login } from './pages/Login';
import { Search } from './pages/Search';
import { Settings } from './pages/Settings';
import { Subscriptions } from './pages/Subscriptions';
import { Watch } from './pages/Watch';

export function App() {
  const [signedIn, setSignedIn] = useState(isSignedIn);
  const { pathname } = useLocation();
  const navigate = useNavigate();
  useEffect(() => onAuthChange(() => setSignedIn(isSignedIn())), []);
  // Muted previews while browsing lists (not on the player page).
  const onPlayer = pathname.startsWith('/watch/');
  useEffect(() => (signedIn && !onPlayer ? startPreviews() : undefined), [signedIn, onPlayer]);

  // Share the taste profile with the assistant hub now and then.
  useEffect(() => {
    if (!signedIn) return;
    const run = () => {
      syncProfile().catch(() => {});
      fetchSaved().catch(() => {}); // Watch later, with what the other device saved
    };
    run();
    const t = window.setInterval(run, 5 * 60_000);
    return () => window.clearInterval(t);
  }, [signedIn]);

  // Same watch history on the TV and the phone.
  useEffect(() => (signedIn ? startHistorySync() : undefined), [signedIn]);

  // TV: the phone as a remote (Play on TV, Queue on TV, pause, seek, next). TV and phone: Claude's
  // commands (each screen has its own list).
  useEffect(() => {
    if (!signedIn) return;
    return listenForTvCommands((c) => {
      const watching = location.pathname.startsWith('/watch/');
      if (c.type === 'open' || (c.type === 'queue' && !watching)) {
        if (c.videoId)
          navigate(`/watch/${c.videoId}`, { replace: watching, state: { start: c.start, fromPhone: c.id } });
      } else if (c.type === 'queue') {
        if (c.videoId) addToTvQueue(c.videoId);
      } else if (c.type !== 'hello') {
        runControl({ type: c.type as Control, by: c.by });
      }
      // Nothing playing: say so, so the phone doesn't wait for an answer.
      if (!watching && c.type !== 'open' && c.type !== 'queue') reportTvStatus({ playing: false });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn]);

  if (!signedIn) return <Login />;

  if (pathname.startsWith('/watch/'))
    return (
      <Routes>
        <Route path="/watch/:id" element={<Watch />} />
      </Routes>
    );

  return (
    <div className="layout">
      <Sidebar />
      <main key={pathname + location.search}>
        <PhoneChrome />
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/search" element={<Search />} />
          <Route path="/subscriptions" element={<Subscriptions />} />
          <Route path="/library" element={<Library />} />
          <Route path="/history" element={<History />} />
          <Route path="/playlist/:id" element={<Playlist />} />
          <Route path="/channel/:id" element={<Channel />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="*" element={<Home />} />
        </Routes>
      </main>
      <UpdateBanner />
    </div>
  );
}

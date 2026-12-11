import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { getLiked, getMyPlaylists, getPlaylistInfo, getPlaylistVideos, getVideos, type Page, type Playlist as PL, type Video } from '../api';
import { PagedGrid, Status } from '../components/VideoGrid';
import { fetchSaved, loadSaved, useSavedList } from '../saved';

const PAGE = 24;
/** Watch later, newest first, a page at a time. The first page asks the server for the latest list. */
export async function getWatchLater(pageToken?: string): Promise<Page<Video>> {
  const from = Number(pageToken) || 0;
  const items = from ? loadSaved() : await fetchSaved().catch(() => loadSaved());
  const ids = items.slice(from, from + PAGE).map((s) => s.id);
  const videos = ids.length ? await getVideos(ids) : [];
  return { items: videos, next: from + PAGE < items.length ? String(from + PAGE) : undefined };
}

export function Library() {
  const nav = useNavigate();
  const [lists, setLists] = useState<PL[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const saved = useSavedList();
  useEffect(() => {
    fetchSaved().catch(() => {});
    getMyPlaylists()
      .then(setLists)
      .catch(setError)
      .finally(() => setLoading(false));
  }, []);

  const tiles: PL[] = [
    { id: 'later', title: 'Watch later', thumb: saved[0] ? `https://i.ytimg.com/vi/${saved[0].id}/mqdefault.jpg` : '', count: saved.length },
    { id: 'liked', title: 'Liked videos', thumb: '', count: -1 },
    ...lists,
  ];
  return (
    <div className="page">
      <h2 className="section-title">Library</h2>
      <div className="grid">
        {tiles.map((p) => (
          <button key={p.id} className="card focusable" onClick={() => nav(`/playlist/${p.id}`)}>
            <div className="thumb">
              {p.thumb ? <img src={p.thumb} alt="" loading="lazy" /> : <div className="thumb-placeholder">{p.id === 'later' ? '🕒' : '👍'}</div>}
              {p.count >= 0 && <span className="badge">{p.count} videos</span>}
            </div>
            <div className="card-title">{p.title}</div>
          </button>
        ))}
      </div>
      <Status loading={loading} error={error} />
    </div>
  );
}

export function Playlist() {
  const { id = '' } = useParams();
  const [title, setTitle] = useState(id === 'liked' ? 'Liked videos' : id === 'later' ? 'Watch later' : '');
  useEffect(() => {
    if (id !== 'liked' && id !== 'later') getPlaylistInfo(id).then((p) => p && setTitle(p.title)).catch(() => {});
  }, [id]);
  return (
    <div className="page">
      <h2 className="section-title">{title}</h2>
      <PagedGrid
        load={(t) => (id === 'liked' ? getLiked(t) : id === 'later' ? getWatchLater(t) : getPlaylistVideos(id, t))}
        deps={[id]}
        title={title}
        empty={id === 'later' ? 'Nothing saved yet. Use Save on a video to keep it here for later.' : 'This playlist is empty'}
      />
    </div>
  );
}

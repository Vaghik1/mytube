// Watch later: one list of saved videos, the same on the TV and the phone (kept on your MyTube server).
import { useEffect, useState } from 'react';
import { getAccessToken } from './auth';

export type SavedItem = { id: string; at: number };
const KEY = 'mytube.saved';

const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());

/** The list as this device last saw it (newest first). */
export function loadSaved(): SavedItem[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function store(items: SavedItem[]) {
  localStorage.setItem(KEY, JSON.stringify(items));
  changed();
}
export const isSaved = (id: string) => loadSaved().some((s) => s.id === id);

async function call(init: RequestInit = {}) {
  const token = await getAccessToken();
  if (!token) throw new Error('Not signed in');
  const res = await fetch('/api/saved', {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return (Array.isArray(data.items) ? data.items : []) as SavedItem[];
}

/** Gets the list from the server (with what the other device saved). */
export async function fetchSaved(): Promise<SavedItem[]> {
  const items = await call();
  store(items);
  return items;
}

/** Saves or removes a video, on every device. Shows the change at once; undoes it if the server can't be reached. */
export async function setSaved(id: string, on: boolean): Promise<void> {
  const before = loadSaved();
  store(on ? [{ id, at: Date.now() }, ...before.filter((s) => s.id !== id)] : before.filter((s) => s.id !== id));
  try {
    store(await call({ method: 'POST', body: JSON.stringify({ action: on ? 'add' : 'remove', videoId: id }) }));
  } catch (e) {
    store(before);
    throw e;
  }
}

/** React: whether this video is in Watch later, kept up to date. */
export function useSaved(id: string) {
  const [on, setOn] = useState(() => isSaved(id));
  useEffect(() => {
    const f = () => setOn(isSaved(id));
    f();
    listeners.add(f);
    return () => void listeners.delete(f);
  }, [id]);
  return on;
}

/** React: the whole list, kept up to date. */
export function useSavedList() {
  const [items, setItems] = useState(loadSaved);
  useEffect(() => {
    const f = () => setItems(loadSaved());
    listeners.add(f);
    return () => void listeners.delete(f);
  }, []);
  return items;
}

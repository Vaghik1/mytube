// "Let Claude turn on this TV" in Settings, inside the TV app.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const app = vi.hoisted(() => {
  delete (window as any).ontouchstart;
  const state = { address: '', canOpen: false, asked: 0 };
  (window as any).MyTubeAndroid = {
    isTv: () => true,
    openInYouTube() {},
    exitApp() {},
    wakeAddress: () => state.address,
    setWakeAddress: (a: string) => void (state.address = a),
    wakeCanOpen: () => state.canOpen,
    askWakePermission: () => void state.asked++,
  };
  return state;
});

import { Settings } from '../src/pages/Settings';
import { mockYouTube, signIn } from './youtube-mock';

const ADDRESS = 'https://ntfy.sh/mytube-abc';
let answer: () => unknown;
beforeEach(() => {
  Object.assign(app, { address: '', canOpen: false, asked: 0 });
  answer = () => ({ ok: true, address: ADDRESS });
  signIn();
  Element.prototype.scrollIntoView = vi.fn();
  mockYouTube({}, { '/api/picks': () => ({ picks: [], preferences: {} }), '/api/remote': () => answer() });
});
afterEach(() => cleanup());

const toggle = () => screen.getByRole('switch', { name: /Let Claude turn on this TV/ });
const show = () =>
  render(
    <MemoryRouter>
      <Settings />
    </MemoryRouter>,
  );

it('turning it on starts listening and asks Android to let MyTube open', async () => {
  show();
  fireEvent.click(toggle());
  await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('true'));
  expect(app.address).toBe(ADDRESS);
  expect(app.asked).toBe(1);
  expect(screen.getByText('Open Android settings')).toBeTruthy();
});

it('turning it off stops listening even when the server fails', async () => {
  app.address = ADDRESS;
  answer = () => new Response(JSON.stringify({ error: 'down' }), { status: 500 });
  show();
  fireEvent.click(toggle());
  await screen.findByText(/That didn't work: down/);
  expect(app.address).toBe('');
  expect(toggle().getAttribute('aria-checked')).toBe('false');
});

it('stays off when the server refuses', async () => {
  answer = () => new Response(JSON.stringify({ error: 'no' }), { status: 403 });
  show();
  fireEvent.click(toggle());
  await screen.findByText(/That didn't work: no/);
  expect(toggle().getAttribute('aria-checked')).toBe('false');
  expect(app.address).toBe('');
});

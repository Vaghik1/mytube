// Settings on a TV (remote control, no touch screen): risky buttons ask first, and the remote lands on Cancel.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  delete (window as any).ontouchstart;
});

import { loadSettings } from '../src/config';
import { Settings } from '../src/pages/Settings';
import { isTouch } from '../src/tv';
import { mockYouTube, signIn } from './youtube-mock';

beforeEach(() => {
  signIn();
  Element.prototype.scrollIntoView = vi.fn();
  mockYouTube({}, { '/api/picks': () => ({ picks: [], preferences: {} }) });
});
afterEach(() => cleanup());

const renderSettings = () =>
  render(
    <MemoryRouter>
      <Settings />
    </MemoryRouter>,
  );

describe('Settings on a TV', () => {
  it('runs in remote-control mode', () => expect(isTouch).toBe(false));

  it('every button and switch can be reached with the remote', () => {
    renderSettings();
    const all = [...document.querySelectorAll('main, .settings')[0].querySelectorAll('button')];
    expect(all.length).toBeGreaterThan(5);
    for (const b of all) expect(b.classList.contains('focusable')).toBe(true);
  });

  it('a stray OK on Sign out only opens the question, with the remote on Cancel', () => {
    renderSettings();
    fireEvent.click(screen.getByText('Sign out'));
    expect(document.activeElement?.textContent).toBe('Cancel');
    fireEvent.click(document.activeElement!);
    expect(document.activeElement?.textContent).toBe('Sign out');
    expect(localStorage.getItem('mytube.tokens')).not.toBeNull();
  });

  it('hides the phone-only switches', () => {
    renderSettings();
    expect(screen.queryByRole('switch', { name: /Previews while browsing/ })).toBeNull();
    expect(screen.getByRole('switch', { name: /Subtitles/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: /Subtitles/ }));
    expect(loadSettings().subtitles).toBe(true);
  });
});

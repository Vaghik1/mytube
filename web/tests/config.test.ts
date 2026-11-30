import { describe, expect, it } from 'vitest';
import { loadSettings, saveSettings } from '../src/config';

describe('settings', () => {
  it('autoplay next is off by default', () => expect(loadSettings().autoplayNext).toBe(false));

  it('older saved settings drop the old "autoplay on" default once, keeping everything else', () => {
    localStorage.setItem('mytube.settings', JSON.stringify({ autoplayNext: true, hideShorts: true }));
    expect(loadSettings()).toMatchObject({ autoplayNext: false, hideShorts: true });
  });

  it('turning autoplay on after that sticks', () => {
    localStorage.setItem('mytube.settings', JSON.stringify({ autoplayNext: true }));
    saveSettings({ ...loadSettings(), autoplayNext: true });
    expect(loadSettings().autoplayNext).toBe(true);
    saveSettings(loadSettings());
    expect(loadSettings().autoplayNext).toBe(true);
  });
});

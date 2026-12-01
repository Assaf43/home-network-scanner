import { describe, expect, it } from 'vitest';

import { relativeTime } from './relative-time';

const NOW = 1_000_000;
const ago = (s: number) => relativeTime(NOW, NOW - s);

describe('relativeTime', () => {
  it('says just now for the future and for under 5 seconds', () => {
    expect(relativeTime(NOW, NOW + 30)).toBe('just now');
    expect(ago(0)).toBe('just now');
    expect(ago(4)).toBe('just now');
  });

  it('counts seconds from 5 to 59', () => {
    expect(ago(5)).toBe('5 s ago');
    expect(ago(12)).toBe('12 s ago');
    expect(ago(59)).toBe('59 s ago');
  });

  it('counts minutes from 1 to 59, flooring', () => {
    expect(ago(60)).toBe('1 min ago');
    expect(ago(119)).toBe('1 min ago');
    expect(ago(300)).toBe('5 min ago');
    expect(ago(3599)).toBe('59 min ago');
  });

  it('counts hours from 1 to 23, flooring', () => {
    expect(ago(3600)).toBe('1 h ago');
    expect(ago(7199)).toBe('1 h ago');
    expect(ago(3 * 3600)).toBe('3 h ago');
    expect(ago(86399)).toBe('23 h ago');
  });

  it('says 1 day ago for exactly one day, then counts days', () => {
    expect(ago(86400)).toBe('1 day ago');
    expect(ago(86400 * 2 - 1)).toBe('1 day ago');
    expect(ago(86400 * 2)).toBe('2 days ago');
    expect(ago(86400 * 4 + 5000)).toBe('4 days ago');
  });
});

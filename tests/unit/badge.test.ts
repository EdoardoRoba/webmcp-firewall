import { describe, expect, it } from 'vitest';
import { ACTIVE_COLOR, badgeFor, GREY_COLOR } from '../../src/engine/badge';

describe('badgeFor', () => {
  it('uses the documented colours', () => {
    expect(GREY_COLOR).toBe('#777777');
    expect(ACTIVE_COLOR).toBe('#b3261e');
  });

  it.each([
    ['active', 0, { text: '', color: '#b3261e', grey: false }],
    ['active', 3, { text: '3', color: '#b3261e', grey: false }],
    ['idle', 0, { text: '', color: '#b3261e', grey: false }],
    ['idle', 3, { text: '3', color: '#b3261e', grey: false }],
    ['inactive', 0, { text: '!', color: '#777777', grey: true }],
    ['inactive', 3, { text: '!', color: '#777777', grey: true }],
    ['kill-switch', 0, { text: 'off', color: '#777777', grey: true }],
    ['kill-switch', 3, { text: 'off', color: '#777777', grey: true }],
  ] as const)('%s with %i pending', (status, pending, expected) => {
    expect(badgeFor(status, pending)).toEqual(expected);
  });

  it('a large count is capped at 99+', () => {
    expect(badgeFor('active', 250).text).toBe('99+');
  });
});

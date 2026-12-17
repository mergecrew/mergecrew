import { describe, expect, it } from 'vitest';
import { TRACKERS, isOfferedTracker, trackerNote } from '../src/lib/trackers';

describe('issue-tracker picker', () => {
  it('offers only GitHub Issues', () => {
    expect(TRACKERS.map((t) => t.id)).toEqual(['github-issues']);
    expect(isOfferedTracker('github-issues')).toBe(true);
    expect(isOfferedTracker('linear')).toBe(false);
    expect(isOfferedTracker(undefined)).toBe(false);
  });

  it('flags a saved Linear tracker and says what runs do with it', () => {
    expect(trackerNote('linear')).toMatch(/^Linear isn't supported yet\./);
    expect(trackerNote('linear')).toMatch(/can't read or file issues/);
    expect(trackerNote('constructor')).toMatch(/^constructor isn't supported yet/);
    expect(trackerNote('github-issues')).toBeNull();
    expect(trackerNote(null)).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import {
  baseName,
  childrenOf,
  contextValue,
  crumbs,
  searchTree,
  taskIssueLink,
  taskStatus,
  type RepoTreeEntry,
} from '../src/lib/tasks';

const tree: RepoTreeEntry[] = [
  { path: 'README.md', type: 'file' },
  { path: 'docs', type: 'dir' },
  { path: 'docs/MISSION.md', type: 'file' },
  { path: 'docs/specs', type: 'dir' },
  { path: 'docs/specs/api.md', type: 'file' },
  { path: 'docs/specs/billing.md', type: 'file' },
  { path: 'specs', type: 'dir' },
  { path: 'specs/mission-control.md', type: 'file' },
];

describe('context picker tree', () => {
  it('lists a folder: subfolders first, then files', () => {
    expect(childrenOf(tree, '').map((e) => e.path)).toEqual(['docs', 'specs', 'README.md']);
    expect(childrenOf(tree, 'docs').map((e) => e.path)).toEqual(['docs/specs', 'docs/MISSION.md']);
  });

  it('stores folders with a trailing slash', () => {
    expect(contextValue({ path: 'docs/specs', type: 'dir' })).toBe('docs/specs/');
    expect(contextValue({ path: 'docs/MISSION.md', type: 'file' })).toBe('docs/MISSION.md');
    expect(baseName('docs/specs/')).toBe('specs');
  });

  it('searches every word, case-insensitively, name matches first', () => {
    expect(searchTree(tree, 'mission').map((e) => e.path)).toEqual([
      'docs/MISSION.md',
      'specs/mission-control.md',
    ]);
    expect(searchTree(tree, 'specs api').map((e) => e.path)).toEqual(['docs/specs/api.md']);
    expect(searchTree(tree, '   ')).toEqual([]);
  });

  it('builds breadcrumbs for a folder', () => {
    expect(crumbs('')).toEqual([]);
    expect(crumbs('docs/specs')).toEqual([
      { label: 'docs', dir: 'docs' },
      { label: 'specs', dir: 'docs/specs' },
    ]);
  });
});

describe('taskStatus', () => {
  it('describes each state in plain words', () => {
    expect(taskStatus('queued').label).toBe('Queued');
    expect(taskStatus('cancelled').label).toBe('Cancelled');
    expect(taskStatus('picked_up', 'running').label).toBe('In progress');
    expect(taskStatus('picked_up', 'paused_gate').label).toBe('Waiting on you');
    expect(taskStatus('picked_up', 'done')).toMatchObject({ label: 'Done', kind: 'low' });
    expect(taskStatus('picked_up', 'failed')).toMatchObject({ label: 'Run failed', kind: 'high' });
    expect(taskStatus('picked_up', null).label).toBe('Picked up');
  });
});

describe('issue-backed tasks', () => {
  it('says why the issue sync cancelled a task', () => {
    expect(taskStatus('cancelled', null, 'issue_closed').hint).toMatch(/issue was closed/);
    expect(taskStatus('cancelled', null, 'issue_not_approved').hint).toMatch(/approval label was removed/);
    expect(taskStatus('cancelled', 'cancelled', 'issue_claimed').hint).toMatch(/Someone else took/);
    expect(taskStatus('cancelled', null, 'user').hint).toBe('Withdrawn before a run picked it up.');
  });

  it('links only https GitHub issue URLs', () => {
    expect(taskIssueLink({ issueUrl: 'https://github.com/acme/web/issues/4', issueNumber: 4 })).toEqual({
      href: 'https://github.com/acme/web/issues/4',
      number: 4,
    });
    expect(taskIssueLink({ issueUrl: 'https://github.com/acme/web/issues/9' })?.number).toBe(9);
    expect(taskIssueLink({ issueUrl: 'javascript:alert(1)' })).toBeNull();
    expect(taskIssueLink({ issueUrl: 'https://evil.example/acme/web/issues/4' })).toBeNull();
    expect(taskIssueLink({ issueUrl: null })).toBeNull();
  });
});

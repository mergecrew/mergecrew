/**
 * The body of a pull request the runner opens for a changeset: title,
 * why, test summary, a reviewer note when it edits backlog-style files
 * while the project has a tracker, and a `Closes #<n>` line for each
 * issue (on the same repo) the run's tasks came from, so merging the PR
 * closes them.
 */
export function buildPrBody(
  cs: { title: string; whyParagraph: string | null; testSummary: unknown; id: string },
  /** Issues (same repo) the run's tasks came from: closed when the PR merges. */
  closesIssues: number[] = [],
  /** Reviewer heads-ups. `backlogFiles`: backlog / TODO / roadmap files edited while a tracker is configured. */
  warnings: { backlogFiles?: string[] } = {},
): string {
  const lines: string[] = [];
  lines.push(`<!-- Mergecrew changeset ${cs.id} -->`);
  lines.push('');
  lines.push(`## ${cs.title}`);
  lines.push('');
  if (cs.whyParagraph) {
    lines.push('### Why');
    lines.push('');
    lines.push(cs.whyParagraph);
    lines.push('');
  }
  if (cs.testSummary) {
    const ts = cs.testSummary as { passed?: number; failed?: number; suites?: Array<{ name: string; passed: number; failed: number }> };
    lines.push('### Tests');
    lines.push('');
    lines.push(`Total: ${ts.passed ?? 0} passed, ${ts.failed ?? 0} failed`);
    if (ts.suites && ts.suites.length > 0) {
      lines.push('');
      for (const s of ts.suites) {
        lines.push(`- \`${s.name}\` — ${s.passed} passed, ${s.failed} failed`);
      }
    }
    lines.push('');
  }
  const backlog = warnings.backlogFiles ?? [];
  if (backlog.length > 0) {
    lines.push('### Reviewer note');
    lines.push('');
    lines.push(
      'This change edits backlog-style files. This project tracks follow-ups as tracker issues, so check whether these edits belong in issues instead:',
    );
    lines.push('');
    for (const f of backlog.slice(0, 10)) lines.push(`- \`${f}\``);
    if (backlog.length > 10) lines.push(`- …and ${backlog.length - 10} more`);
    lines.push('');
  }
  for (const n of closesIssues) lines.push(`Closes #${n}`);
  if (closesIssues.length > 0) lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('_Authored by a Mergecrew agent. Review and promote, defer, or rollback in the daily digest._');
  return lines.join('\n');
}

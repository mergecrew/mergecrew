/**
 * The body of a pull request the runner opens for a changeset: title,
 * why, test summary, and a `Closes #<n>` line for each issue (on the
 * same repo) the run's tasks came from, so merging the PR closes them.
 */
export function buildPrBody(
  cs: { title: string; whyParagraph: string | null; testSummary: unknown; id: string },
  /** Issues (same repo) the run's tasks came from: closed when the PR merges. */
  closesIssues: number[] = [],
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
  for (const n of closesIssues) lines.push(`Closes #${n}`);
  if (closesIssues.length > 0) lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('_Authored by a Mergecrew agent. Review and promote, defer, or rollback in the daily digest._');
  return lines.join('\n');
}

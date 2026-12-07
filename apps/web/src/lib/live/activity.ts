/**
 * Plain-words activity lines for the Live page (#957): turn a tool call
 * ("repo.edit_file", "edited src/a.ts (1 replacement)") into what a
 * person would say ("editing src/a.ts").
 */

function firstMatch(re: RegExp, s: string | undefined): string | null {
  if (!s) return null;
  const m = re.exec(s);
  return m?.[1] ?? null;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}

function clip(s: string, max = 80): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function describeTool(name: string | undefined, brief?: string, isError?: boolean): string {
  const n = name ?? '';
  let text: string;
  if (n === 'repo.read_file') {
    const p = firstMatch(/^read (\S+)/, brief);
    text = p ? `reading ${p}` : 'reading files';
  } else if (n === 'repo.edit_file') {
    const p = firstMatch(/^edited (\S+)/, brief);
    text = p ? `editing ${p}` : 'editing files';
  } else if (n === 'repo.write_file') {
    const p = firstMatch(/^wrote (\S+)/, brief);
    text = p ? `writing ${p}` : 'writing a file';
  } else if (n === 'repo.delete_file') {
    const p = firstMatch(/^deleted (\S+)$/, brief);
    text = p ? `deleting ${p}` : 'deleting files';
  } else if (n === 'repo.move_file') {
    const p = firstMatch(/^moved (\S+) to/, brief);
    text = p ? `moving ${p}` : 'moving a file';
  } else if (n === 'repo.search') {
    text = 'searching the code';
  } else if (n === 'repo.list_paths') {
    text = 'looking around the repo';
  } else if (n === 'repo.git.commit') {
    const msg = firstMatch(/^commit [0-9a-f]+ (.+)$/, brief);
    text = msg ? `committing “${clip(msg, 60)}”` : 'committing the changes';
  } else if (n === 'web.search') {
    text = 'searching the web';
  } else if (n === 'web.fetch') {
    // Anthropic's server-side web fetch; its brief is just "fetched".
    text = 'reading a web page';
  } else if (n === 'web.fetch_url') {
    const url = firstMatch(/(https?:\/\/\S+)/, brief);
    const host = url ? hostOf(url) : null;
    text = host ? `reading a page on ${host}` : 'reading a web page';
  } else if (n.startsWith('tracker.')) {
    text = 'updating the issue tracker';
  } else if (n.startsWith('shell.') || n.startsWith('exec.') || n === 'run_command') {
    text = 'running a command';
  } else if (n) {
    text = `using ${n}`;
  } else {
    text = 'working';
  }
  return isError ? `${text} (that failed, trying again)` : text;
}

/** What an agent is doing before its first tool call. */
export function startingActivity(kind: string): string {
  if (kind === 'Planner') return 'reading the task';
  if (kind === 'Coder') return 'getting started on the changes';
  if (kind === 'Reviewer') return 'reading the changes';
  return 'getting started';
}

/** One line for a run that has no agent at work right now. */
export function runStatusLine(status: string, reason?: string | null): string {
  switch (status) {
    case 'pending':
      return 'Waiting for a free runner';
    case 'paused_rate_limit':
      return 'Paused: the model provider is rate limiting. It resumes on its own.';
    case 'paused_gate':
      return 'Waiting for your approval';
    case 'paused_budget':
      return 'Paused: the spending cap was reached';
    case 'done':
      return 'Finished';
    case 'failed':
      return reason ? `Failed: ${reason}` : 'Failed';
    case 'cancelled':
      return 'Cancelled';
    default:
      return 'Getting the next agent ready';
  }
}

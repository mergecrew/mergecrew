/**
 * Pure helpers for blocked changesets: reading the stored
 * `blockedReason`, what the detail endpoint may show of it, and the
 * pull request text when a person opens the PR anyway. No I/O.
 */
import { matchPathRule, withClosingKeywords } from '@mergecrew/domain';
import type { PatchFile } from '@mergecrew/adapters-vcs';

export interface DeniedHit {
  path: string;
  glob: string;
}

/** The blast-radius block the runner stores (only denied-path hits block now). */
export interface BlastRadiusBlock {
  kind: 'blast_radius';
  deniedHits: DeniedHit[];
  /** Transcript-store URL of the kept patch; absent on older blocks. */
  patchUrl: string | null;
  raw: Record<string, unknown>;
}

/** The blast-radius block in `blockedReason`, or null for any other (or no) block. */
export function blastRadiusBlock(reason: unknown): BlastRadiusBlock | null {
  if (!reason || typeof reason !== 'object' || Array.isArray(reason)) return null;
  const r = reason as Record<string, unknown>;
  if (r.kind !== 'blast_radius') return null;
  const hits = Array.isArray(r.deniedHits)
    ? (r.deniedHits as unknown[]).flatMap((h) => {
        const o = (h ?? {}) as Record<string, unknown>;
        return typeof o.path === 'string' && typeof o.glob === 'string'
          ? [{ path: o.path, glob: o.glob }]
          : [];
      })
    : [];
  return {
    kind: 'blast_radius',
    deniedHits: hits,
    patchUrl: typeof r.patchUrl === 'string' && r.patchUrl.length > 0 ? r.patchUrl : null,
    raw: r,
  };
}

/**
 * `blockedReason` as the detail endpoint returns it: the storage URL of
 * the kept patch is replaced by `patchKept`, so clients never see where
 * it lives.
 */
export function publicBlockedReason(reason: unknown): unknown {
  if (!reason || typeof reason !== 'object' || Array.isArray(reason)) return reason ?? null;
  const { patchUrl, ...rest } = reason as Record<string, unknown>;
  if ((rest as { kind?: unknown }).kind !== 'blast_radius') return rest;
  return { ...rest, patchKept: typeof patchUrl === 'string' && patchUrl.length > 0 };
}

/** Paths in a patch that are secret files (keys, `.env`, credentials): never pushed. */
export function secretPathsIn(files: Pick<PatchFile, 'path' | 'oldPath'>[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    for (const p of [f.path, f.oldPath]) {
      if (p && matchPathRule(p, { levels: ['secret'] })) out.add(p);
    }
  }
  return [...out].sort();
}

/** The denied glob a path hit, from the stored hits. */
export function deniedGlobFor(
  hits: DeniedHit[],
  ...paths: Array<string | null | undefined>
): string | null {
  for (const p of paths) {
    const hit = p ? hits.find((h) => h.path === p) : undefined;
    if (hit) return hit.glob;
  }
  return null;
}

/** Body of the draft PR a person opens for a blocked changeset. */
export function blockedPrBody(opts: {
  whyParagraph: string | null;
  deniedHits: DeniedHit[];
  baseBranch: string;
  closesIssues: number[];
}): string {
  const hits = opts.deniedHits.slice(0, 30).map((h) => `- \`${h.path}\` (matched \`${h.glob}\`)`);
  if (opts.deniedHits.length > hits.length)
    hits.push(`- …and ${opts.deniedHits.length - hits.length} more`);
  const parts = [
    opts.whyParagraph?.trim() ?? '',
    [
      '> [!WARNING]',
      "> **Opened by a person from a blocked change.** Mergecrew's blast-radius guardrail kept this change from being pushed because it touches paths the project denies to agents:",
      '>',
      ...hits.map((h) => `> ${h}`),
      '>',
      `> A project admin chose to open it anyway. Mergecrew applied the agents' change on top of \`${opts.baseBranch}\` as one commit. It stays a draft, waits for approval, and is never merged automatically. Review it carefully before merging.`,
    ].join('\n'),
  ].filter(Boolean);
  return withClosingKeywords(parts.join('\n\n'), opts.closesIssues);
}

/** Commit message for the single commit made from the kept patch. */
export function blockedCommitMessage(title: string, whyParagraph: string | null): string {
  const why = whyParagraph?.trim();
  return why ? `${title}\n\n${why}` : title;
}

'use client';

import { useState, useTransition } from 'react';
import { Button } from '@/components/ui';
import {
  DeployTargetFormFor,
  defaultConfigFor,
  type AdapterId,
} from '@/components/deploy-target-forms';
import { deployTargetNote, isOfferedAdapter, offeredAdapters } from '@/lib/deploy-targets';
import { upsertDeployTargetAction, deleteDeployTargetAction } from './settings-actions';

type Kind = 'dev' | 'staging' | 'prod';

export interface DeployTargetRow {
  id: string;
  kind: Kind;
  adapterId: string;
  config: Record<string, unknown>;
}

// (#500 phase 1) Default to dev + prod — most teams don't run a
// staging environment, and the empty staging row was visual noise.
// Existing projects that already have a saved staging target keep it
// visible via the `union with initial[].kind` below.
const DEFAULT_KINDS: Kind[] = ['dev', 'prod'];

/**
 * V2.z deploy-target editor (#266).
 *
 * One row per kind. The adapter picker swaps in the matching typed form
 * from `@/components/deploy-target-forms/` so an operator never has to
 * paste raw jsonb to wire a new target. The API surface is unchanged —
 * each adapter form returns the same Record<string, unknown> the upsert
 * endpoint already accepts.
 *
 * `kinds` defaults to all three kinds; the inline onboarding wizard
 * passes `kinds={['dev']}` to render only the dev row, since that's the
 * only target the wizard step covers (#455).
 *
 * `installFrom='wizard'` (#467) collapses the row to just the URL field
 * for the `external-ci` adapter — the wizard assumes the user already
 * has their own CI/CD wired up and just needs mergecrew to know where
 * the preview is published. Setting page keeps the full picker.
 *
 * `operatorAdaptersAllowed` comes from the deploy-targets list: without
 * it the picker hides Vercel, Netlify, Render and AWS, which the API only
 * saves for trusted orgs.
 */
export function DeployTargetForm({
  slug,
  projectSlug,
  initial,
  kinds = DEFAULT_KINDS,
  installFrom = 'settings',
  baseBranch,
  operatorAdaptersAllowed = false,
}: {
  slug: string;
  projectSlug: string;
  initial: DeployTargetRow[];
  kinds?: Kind[];
  installFrom?: 'wizard' | 'settings';
  /**
   * The base branch from the connected repo (#467). In wizard mode we
   * render it as a read-only confirmation so the user sees which branch
   * their CI/CD will be deploying after merge.
   */
  baseBranch?: string;
  operatorAdaptersAllowed?: boolean;
}) {
  // Union the requested kinds with any extra kinds already saved on
  // the project (#500). This keeps an existing staging row visible
  // after the default flipped from dev/staging/prod → dev/prod — the
  // operator who wired staging earlier doesn't suddenly lose access
  // to it. Preserves stable display order: dev → staging → prod →
  // anything else.
  const ORDER: Kind[] = ['dev', 'staging', 'prod'];
  const renderedKinds = Array.from(new Set<Kind>([...kinds, ...initial.map((t) => t.kind)])).sort(
    (a, b) => ORDER.indexOf(a) - ORDER.indexOf(b),
  );
  return (
    <div className="space-y-4">
      {renderedKinds.map((kind) => (
        <KindRow
          key={kind}
          slug={slug}
          projectSlug={projectSlug}
          kind={kind}
          existing={initial.find((t) => t.kind === kind)}
          installFrom={installFrom}
          baseBranch={baseBranch}
          operatorAdaptersAllowed={operatorAdaptersAllowed}
        />
      ))}
    </div>
  );
}

function KindRow({
  slug,
  projectSlug,
  kind,
  existing,
  installFrom,
  baseBranch,
  operatorAdaptersAllowed,
}: {
  slug: string;
  projectSlug: string;
  kind: Kind;
  existing?: DeployTargetRow;
  installFrom: 'wizard' | 'settings';
  baseBranch?: string;
  operatorAdaptersAllowed: boolean;
}) {
  const isWizard = installFrom === 'wizard';
  const defaultAdapter: AdapterId = isWizard ? 'external-ci' : 'github-actions';
  const [editing, setEditing] = useState(!existing);
  const offered = isOfferedAdapter(existing?.adapterId, operatorAdaptersAllowed);
  const [adapterId, setAdapterId] = useState<AdapterId>(
    offered ? (existing!.adapterId as AdapterId) : defaultAdapter,
  );
  // A saved row on an adapter the picker doesn't offer (Fly.io, Railway,
  // or an operator-credential adapter on an untrusted org) starts from
  // the default adapter's empty config.
  const [config, setConfig] = useState<Record<string, unknown>>(
    existing && offered ? existing.config : defaultConfigFor(adapterId),
  );
  const note = deployTargetNote(kind, existing?.adapterId, operatorAdaptersAllowed);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const onSave = () => {
    setError(null);
    startTransition(async () => {
      const r = await upsertDeployTargetAction(slug, projectSlug, { kind, adapterId, config });
      if (r.ok) setEditing(false);
      else setError(r.error);
    });
  };

  const onDelete = () => {
    setError(null);
    startTransition(async () => {
      const r = await deleteDeployTargetAction(slug, projectSlug, kind);
      if (!r.ok) {
        setError(r.error);
        return;
      }
      setConfig(defaultConfigFor(adapterId));
      setEditing(true);
    });
  };

  return (
    <div className="rounded border p-3 ">
      <div className="flex items-baseline justify-between">
        <div>
          <span className="font-mono text-sm font-semibold uppercase">{kind}</span>
          {existing && !editing && (
            <span className="ml-3 text-xs text-muted">{existing.adapterId}</span>
          )}
        </div>
        <div className="flex gap-2">
          {existing && !editing && (
            <Button variant="secondary" onClick={() => setEditing(true)} disabled={pending}>
              Edit
            </Button>
          )}
          {existing && (
            <Button variant="secondary" onClick={onDelete} disabled={pending}>
              Remove
            </Button>
          )}
        </div>
      </div>

      {note && <p className="mt-2 text-xs text-muted">{note}</p>}

      {editing && (
        <div className="mt-3 space-y-3">
          {isWizard && baseBranch && (
            <div className="rounded bg-bg p-2 text-xs ">
              <span className="text-muted">Mergecrew opens PRs against</span>{' '}
              <span className="font-mono">{baseBranch}</span>
              <span className="text-muted">
                . After merge, your CI/CD deploys to the URL below.
              </span>
            </div>
          )}

          {!isWizard && (
            <label className="block text-sm">
              <span className="text-ink-2">Adapter</span>
              <select
                className="mt-2 w-full border border-hair bg-paper-2 px-3 py-[7px] text-[13.5px] text-ink outline-hidden transition-[border-color,box-shadow] duration-100 focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)] "
                value={adapterId}
                onChange={(e) => {
                  const next = e.target.value as AdapterId;
                  setAdapterId(next);
                  setConfig(defaultConfigFor(next));
                }}
              >
                {offeredAdapters(operatorAdaptersAllowed).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
            </label>
          )}

          <DeployTargetFormFor adapterId={adapterId} config={config} onChange={setConfig} />

          {isWizard && (
            <p className="text-xs text-muted">
              Want Mergecrew to start or follow the deploy, for example a GitHub Actions workflow?
              You can switch adapter later in{' '}
              <a className="underline" href={`/orgs/${slug}/projects/${projectSlug}/settings`}>
                project settings
              </a>
              . See the{' '}
              <a
                className="underline"
                href="https://github.com/mergecrew/mergecrew/blob/main/docs/connect-repo.md#deploy-targets"
                target="_blank"
                rel="noreferrer"
              >
                deploy-targets cookbook
              </a>{' '}
              for which adapter fits each setup.
            </p>
          )}

          <div className="flex gap-2">
            <Button variant="primary" onClick={onSave} disabled={pending}>
              {pending ? 'Saving…' : 'Save'}
            </Button>
            {existing && (
              <Button variant="secondary" onClick={() => setEditing(false)} disabled={pending}>
                Cancel
              </Button>
            )}
          </div>

          {error && (
            <div role="alert" className="border border-energy bg-energy-soft p-3 text-[12.5px] text-energy-deep">
              {error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}


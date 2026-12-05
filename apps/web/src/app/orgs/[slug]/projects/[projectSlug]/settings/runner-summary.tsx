'use client';

/**
 * Read-only summary of the project's runner.* config (#576-derived UI
 * discoverability pass). Shows operators *what their sandbox looks
 * like* — image, resources, setup, cache, egress — alongside concrete
 * copy-paste YAML examples for each setting so they don't have to dig
 * through the docs to flip one knob.
 *
 * Edits go through the lifecycle YAML editor (linked at the bottom of
 * the card). A future iteration may add dedicated forms for the
 * egress allowlist (the only field that lives in a Project column) +
 * a sandbox-driver-mode indicator surfaced from the supervisor's
 * RUNNER_SANDBOX env.
 */

import Link from 'next/link';

/** The `runner:` block as the lifecycle schema defines it (packages/domain/src/lifecycle.ts). */
interface RunnerConfig {
  image?: string;
  resources?: {
    cpu?: number;
    /** k8s-style: `512Mi`, `2Gi`. */
    memory?: string;
    /** Per-command wall clock: `30m`, `1h`. */
    timeout?: string;
    pids?: number;
  };
  setup?: string[];
  cache?: {
    paths?: string[];
  };
  egress?: {
    allow?: string[];
    registries?: boolean;
  };
}

const EXAMPLES: Array<{ title: string; description: string; yaml: string }> = [
  {
    title: 'Pin a specific runner image',
    description:
      'Use a stock image (`ghcr.io/mergecrew/runner-python:3.14`) or your own `ghcr.io/your-org/runner:tag`, from a registry the operator allows. For a private registry, the operator logs the runner host in to it; credentials never reach the sandbox.',
    yaml: `runner:\n  image: ghcr.io/mergecrew/runner-polyglot:lts`,
  },
  {
    title: 'Tighten resource limits',
    description:
      'CPU, memory, processes and per-command wall clock for each sandbox. Requests above the operator ceilings are lowered to them.',
    yaml: `runner:\n  resources:\n    cpu: 2\n    memory: 2Gi\n    pids: 512\n    timeout: 30m`,
  },
  {
    title: 'Setup commands (run once per workspace)',
    description:
      'Shell commands run in the sandbox before the first agent step, and again only when the list changes. The root filesystem is read-only: write to the checkout or the home directory. `.tool-versions` / `.mise.toml` are installed for you.',
    yaml: `runner:\n  setup:\n    - pip install -e '.[dev]'\n    - pnpm config set store-dir /workspace/.pnpm-store`,
  },
  {
    title: 'Cache mounts (persist between runs)',
    description:
      'Per-project directories that survive across sandbox lifetimes. `~/` is the sandbox home; relative paths are in the checkout. Tagged on the host by (org, project) so they never cross tenant boundaries.',
    yaml: `runner:\n  cache:\n    paths:\n      - ~/.cache/pip\n      - ~/.local/share/mise\n      - .next/cache`,
  },
  {
    title: 'Sandbox egress',
    description:
      'Build commands reach the package registries for your stack (npm, PyPI, Go, crates.io, RubyGems, Maven, Packagist, NuGet) through the egress proxy when the runner has one. `allow` adds hosts; `registries: false` turns the registries off. `*.example.com` matches strict subdomains.',
    yaml: `runner:\n  egress:\n    allow:\n      - api.github.com\n      - "*.githubusercontent.com"\n    registries: true`,
  },
];

function fmtList(items: string[] | undefined, empty: string): string {
  if (!items || items.length === 0) return empty;
  return items.join(', ');
}


export function RunnerSummary({
  orgSlug,
  projectSlug,
  runner,
}: {
  orgSlug: string;
  projectSlug: string;
  runner: RunnerConfig | null;
}) {
  const lifecycleHref = `/orgs/${orgSlug}/projects/${projectSlug}/lifecycle`;
  if (!runner) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-ink-2">
          This project has no <code className="font-mono text-xs">runner.*</code> config in
          mergecrew.yaml — the sandbox uses the runner&apos;s defaults (its default image, no
          allowlist, no setup commands, no caches).
        </p>
        <p className="text-sm text-ink-2">
          To customize, edit{' '}
          <Link className="text-accent underline-offset-[3px] hover:underline" href={lifecycleHref}>
            your lifecycle YAML
          </Link>
          . Common patterns below.
        </p>
        <Examples />
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <table className="w-full text-sm">
        <tbody>
          <Row label="Image" value={runner.image ?? "(the runner's default image)"} />
          <Row
            label="CPU"
            value={
              runner.resources?.cpu != null ? String(runner.resources.cpu) : 'unset (host default)'
            }
          />
          <Row
            label="Memory"
            value={
              runner.resources?.memory != null ? runner.resources.memory : 'unset (host default)'
            }
          />
          <Row
            label="Processes"
            value={
              runner.resources?.pids != null
                ? String(runner.resources.pids)
                : 'unset (host default)'
            }
          />
          <Row label="Command timeout" value={runner.resources?.timeout ?? 'unset (20m default)'} />
          <Row label="Setup commands" value={fmtList(runner.setup, '(none)')} />
          <Row label="Cache paths" value={fmtList(runner.cache?.paths, '(none)')} />
          <Row label="Egress allowlist" value={fmtList(runner.egress?.allow, '(none)')} />
          <Row
            label="Package registries"
            value={
              runner.egress?.registries === false
                ? 'off'
                : 'on (for the detected stack, when the runner has the egress proxy)'
            }
          />
        </tbody>
      </table>
      <p className="text-xs text-muted">
        Edit these values from{' '}
        <Link className="text-accent underline-offset-[3px] hover:underline" href={lifecycleHref}>
          your lifecycle YAML
        </Link>
        . Which substrate runs the step (this org's built-in driver, an agent on your own machine,
        AWS Fargate, etc.) is chosen in{' '}
        <Link
          className="text-accent underline-offset-[3px] hover:underline"
          href={`/orgs/${orgSlug}/settings/runner`}
        >
          org settings → Runner
        </Link>
        .
      </p>
      <Examples />
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <tr className="border-t border-zinc-100 align-baseline ">
      <td className="py-2 pr-4 text-xs uppercase tracking-wide text-muted">{label}</td>
      <td className="py-2 font-mono text-zinc-800 dark:text-zinc-200">{value}</td>
    </tr>
  );
}

function Examples() {
  return (
    <details>
      <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-muted hover:text-zinc-700 dark:hover:text-muted-2">
        Common runner.* config patterns ({EXAMPLES.length})
      </summary>
      <div className="mt-3 grid gap-3 md:grid-cols-2">
        {EXAMPLES.map((ex) => (
          <div key={ex.title} className="rounded border border-zinc-200 p-3 ">
            <div className="text-sm font-medium">{ex.title}</div>
            <p className="mt-1 text-xs text-ink-2">{ex.description}</p>
            <pre className="mt-2 overflow-x-auto rounded bg-bg p-2 text-[11px] leading-snug text-zinc-700  dark:text-muted-2">
              {ex.yaml}
            </pre>
          </div>
        ))}
      </div>
    </details>
  );
}

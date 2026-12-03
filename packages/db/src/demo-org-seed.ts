import type { Organization, PrismaClient } from '@prisma/client';

/**
 * Fixed id of the local-stack `demo` org.
 *
 * Built-in runner trust is keyed on the organization **UUID**
 * (ADR-0006), and the orchestrator resets every `instance_builtin`
 * profile whose org id isn't in `MERGECREW_TRUSTED_ORG_IDS` /
 * `MERGECREW_OWNER_ORG_ID` to `none` at boot. A demo org created with a
 * random id can never be pre-listed, so its profile was reset a moment
 * after the seed wrote it and "Run now" was refused. Creating the demo
 * org with this well-known id lets `docker-compose.full.yml` default
 * `MERGECREW_OWNER_ORG_ID` to it, so the trial stack can run the demo
 * out of the box. Production stacks don't set it and stay BYO-only.
 */
export const DEMO_ORG_ID = '00000000-0000-4000-8000-00000000de01';
export const DEMO_ORG_SLUG = 'demo';
export const DEMO_ORG_NAME = 'Demo Org';

type Env = Record<string, string | undefined>;

/**
 * Same allowlist rule as `isTrustedOrgId` in `@mergecrew/domain` (kept
 * local so the seed has no runtime dependency on the domain package;
 * a test pins the two together).
 */
export function isOrgIdTrustedByEnv(organizationId: string, env: Env = process.env): boolean {
  const id = organizationId.trim().toLowerCase();
  const listed = [...(env.MERGECREW_TRUSTED_ORG_IDS ?? '').split(','), env.MERGECREW_OWNER_ORG_ID ?? '']
    .map((s) => s.trim().toLowerCase())
    .filter((s) => UUID_RE.test(s));
  return listed.includes(id);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface EnsureDemoOrgOptions {
  /** Defaults to `demo`; tests pass a unique slug. */
  slug?: string;
  /** Id used when the org is created. Defaults to {@link DEMO_ORG_ID}. */
  id?: string;
  name?: string;
  timezone?: string;
  env?: Env;
  log?: (msg: string) => void;
}

/**
 * Create (or find) the demo org and give it a runner profile.
 *
 * The profile is `instance_builtin` only when the org id is trusted by
 * the current env; otherwise it is `none`. Writing `instance_builtin`
 * for an untrusted org is pointless: the orchestrator downgrades it at
 * boot and the API refuses to dispatch to it, which is exactly the
 * "profile flips back to none a second after seeding" failure.
 *
 * An existing profile is upgraded from `none` to `instance_builtin`
 * when the org has since become trusted (e.g. the operator set
 * `MERGECREW_OWNER_ORG_ID` after a first boot), but a profile the
 * operator explicitly switched to another kind is left alone.
 */
export async function ensureDemoOrg(
  prisma: PrismaClient,
  opts: EnsureDemoOrgOptions = {},
): Promise<{ organization: Organization; runnerKind: string; trusted: boolean }> {
  const env = opts.env ?? process.env;
  const slug = opts.slug ?? DEMO_ORG_SLUG;
  const org = await prisma.organization.upsert({
    where: { slug },
    update: {},
    create: {
      id: opts.id ?? DEMO_ORG_ID,
      slug,
      name: opts.name ?? DEMO_ORG_NAME,
      timezone: opts.timezone ?? 'America/Sao_Paulo',
    },
  });

  const trusted = isOrgIdTrustedByEnv(org.id, env);
  const wanted = trusted ? 'instance_builtin' : 'none';
  const existing = await prisma.runnerProfile.findUnique({
    where: { organizationId: org.id },
    select: { kind: true },
  });
  let runnerKind: string;
  if (!existing) {
    const created = await prisma.runnerProfile.create({
      data: { organizationId: org.id, kind: wanted },
      select: { kind: true },
    });
    runnerKind = created.kind;
  } else if (existing.kind === 'none' && trusted) {
    const updated = await prisma.runnerProfile.update({
      where: { organizationId: org.id },
      data: { kind: 'instance_builtin' },
      select: { kind: true },
    });
    runnerKind = updated.kind;
  } else {
    runnerKind = existing.kind;
  }

  if (!trusted) {
    opts.log?.(
      `demo org ${org.id} is not in MERGECREW_OWNER_ORG_ID / MERGECREW_TRUSTED_ORG_IDS, ` +
        `so it can't use the built-in runner (runner profile: ${runnerKind}). ` +
        'Set MERGECREW_OWNER_ORG_ID to this id to run the demo on the built-in runner.',
    );
  }
  return { organization: org, runnerKind, trusted };
}

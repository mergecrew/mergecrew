import type { Logger } from 'pino';
import { withSystem, withTenant } from '@mergecrew/db';
import type { Eventlog } from '@mergecrew/eventlog';
import { SlackClient } from '@mergecrew/adapters-comms';
import { OrgRole, roleAtLeast } from '@mergecrew/domain';

type DigestAction = 'promote' | 'rollback' | 'defer';

interface BlockAction {
  action_id?: string;
  value?: string;
}

interface BlockActionsPayload {
  type: string;
  user?: { id?: string; email?: string };
  response_url?: string;
  actions?: BlockAction[];
}

const DIGEST_PREFIX = 'digest:';

/** Parse `digest:{action}:{changesetId}` into its parts. */
export function parseDigestActionValue(value: string | undefined): { action: DigestAction; changesetId: string } | null {
  if (!value || !value.startsWith(DIGEST_PREFIX)) return null;
  const rest = value.slice(DIGEST_PREFIX.length);
  const idx = rest.indexOf(':');
  if (idx <= 0) return null;
  const action = rest.slice(0, idx);
  const changesetId = rest.slice(idx + 1);
  if (!changesetId) return null;
  if (action !== 'promote' && action !== 'rollback' && action !== 'defer') return null;
  return { action, changesetId };
}

interface InteractivityDeps {
  logger: Logger;
  eventlog: Eventlog;
}

export async function handleSlackInteractivity(payload: unknown, deps: InteractivityDeps): Promise<void> {
  const { logger } = deps;
  const ev = payload as BlockActionsPayload | undefined;
  if (!ev || ev.type !== 'block_actions' || !Array.isArray(ev.actions)) {
    logger.info({ type: ev?.type }, 'slack interactivity: ignoring non-block_actions payload');
    return;
  }
  if (!ev.user?.id) {
    logger.warn('slack interactivity: missing user id');
    return;
  }

  const slackUserId = ev.user.id;
  const userId = await resolveUserFromSlack(slackUserId, ev.user.email, logger);
  if (!userId) {
    logger.warn({ slackUserId }, 'slack interactivity: cannot resolve to mergecrew user');
    if (ev.response_url) await postEphemeral(ev.response_url, 'Could not match your Slack account to a Mergecrew user.');
    return;
  }

  for (const action of ev.actions) {
    const parsed = parseDigestActionValue(action.value);
    if (!parsed) {
      logger.info({ value: action.value }, 'slack interactivity: skipping non-digest action');
      continue;
    }

    try {
      await applyDigestDecision({
        userId,
        changesetId: parsed.changesetId,
        action: parsed.action,
        deps,
      });
      if (ev.response_url) {
        await postReplace(ev.response_url, digestDecisionReply(parsed.action, parsed.changesetId));
      }
    } catch (err) {
      const msg = (err as Error)?.message ?? String(err);
      logger.warn({ err: msg, changesetId: parsed.changesetId }, 'slack interactivity: decision failed');
      if (ev.response_url) await postEphemeral(ev.response_url, `:warning: ${capitalize(parsed.action)} failed: ${msg}`);
    }
  }
}

/** Mergecrew user id for the Slack user, matched by email. */
async function resolveUserFromSlack(
  slackUserId: string,
  payloadEmail: string | undefined,
  logger: Logger,
): Promise<string | null> {
  let email = payloadEmail;
  if (!email && process.env.SLACK_BOT_TOKEN) {
    try {
      const r = await fetch(`https://slack.com/api/users.info?user=${encodeURIComponent(slackUserId)}`, {
        headers: { authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` },
      });
      const j = (await r.json()) as any;
      if (j.ok) email = j.user?.profile?.email;
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'slack users.info failed');
    }
  }
  if (!email) return null;

  const user = await withSystem((tx) => tx.user.findFirst({ where: { email } }));
  return user?.id ?? null;
}

/** What the Slack message says once a digest button was handled. */
export function digestDecisionReply(action: DigestAction, changesetId: string): string {
  if (action === 'rollback') {
    return `Roll back \`${changesetId}\` from its changeset page in Mergecrew.`;
  }
  if (action === 'promote') {
    return `:white_check_mark: Approval recorded for \`${changesetId}\`. Nothing ships until someone runs Build release in Mergecrew.`;
  }
  return `:white_check_mark: Defer recorded for \`${changesetId}\`. It stays in Ready to promote.`;
}

/**
 * The role each digest button needs: the same rules as the HTTP routes
 * (POST .../decisions is operator, POST .../rollback is admin).
 */
export const DIGEST_ACTION_ROLE: Record<DigestAction, OrgRole> = {
  promote: 'operator',
  defer: 'operator',
  rollback: 'admin',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ApplyArgs {
  userId: string;
  changesetId: string;
  action: DigestAction;
  deps: InteractivityDeps;
}

export async function applyDigestDecision(args: ApplyArgs): Promise<void> {
  const { userId, changesetId, action, deps } = args;
  if (!UUID_RE.test(changesetId)) throw new Error('changeset not found');

  // The changeset decides the org; the user's role is their membership in
  // that org, never in some other org they also belong to.
  const target = await withSystem((tx) =>
    tx.changeset.findFirst({
      where: { id: changesetId },
      select: { organizationId: true, project: { select: { demo: true } } },
    }),
  );
  if (!target) throw new Error('changeset not found');
  const organizationId = target.organizationId;

  const membership = await withSystem((tx) =>
    tx.membership.findFirst({ where: { userId, organizationId }, select: { role: true } }),
  );
  // Not a member: same answer as a missing changeset.
  if (!membership) throw new Error('changeset not found');
  const role = OrgRole.safeParse(membership.role);
  const need = DIGEST_ACTION_ROLE[action];
  if (!role.success || !roleAtLeast(role.data, need)) {
    throw new Error(`${action} requires the ${need} role`);
  }
  // Demo projects are read-only, as over HTTP (DemoProjectGuard).
  if (target.project?.demo && process.env.MERGECREW_DEMO_MODE !== '1') {
    throw new Error('This is a read-only demo project.');
  }

  // Slack can't open a revert pull request. Digests only list changes
  // that haven't shipped anyway; older messages still carry the button.
  if (action === 'rollback') {
    throw new Error(
      'roll back from the changeset page in Mergecrew, which opens the revert pull request',
    );
  }

  const cs = await withTenant(organizationId, (tx) =>
    tx.changeset.findFirst({ where: { id: changesetId, organizationId } }),
  );
  if (!cs) throw new Error('changeset not found');

  // Approve and Defer record a decision only. Status is left alone so the
  // change stays in Ready to promote; Build release is what ships it.
  const decision = await withTenant(organizationId, (tx) =>
    tx.decision.create({
      data: {
        organizationId,
        changesetId,
        userId,
        kind: action,
        comment: null,
      },
    }),
  );

  await deps.eventlog.emit({
    organizationId,
    projectId: cs.projectId,
    dailyRunId: cs.dailyRunId,
    changesetId,
    type: 'AGENT_DECISION',
    actor: { kind: 'user', id: userId },
    payload: { kind: action, source: 'slack', decisionId: decision.id },
  });
}

async function postReplace(responseUrl: string, text: string): Promise<void> {
  await fetch(responseUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ replace_original: true, text, blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }] }),
  }).catch(() => undefined);
}

async function postEphemeral(responseUrl: string, text: string): Promise<void> {
  await fetch(responseUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ response_type: 'ephemeral', text }),
  }).catch(() => undefined);
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Re-export so callers don't need to know about the SlackClient just to wire deps.
export { SlackClient };

import type { Logger } from 'pino';
import { mintEphemeralAgent, revokeStepAgent } from './agent-tokens.js';

/**
 * Launches an ECS task in the user's AWS account that runs
 * `mergecrew/runner-agent`, then returns so the supervisor can
 * proceed with its `HttpSandboxDriver` against the still-launching
 * agent (V2.ag step 6 / #786 / ADR-0007).
 *
 * Trust posture:
 *   - The supervisor does an STS:AssumeRole into the org's role
 *     using the per-org `awsExternalId` saved on the RunnerProfile
 *     row (ADR-0007). No long-lived AWS keys are stored on the
 *     deployment — every dispatch gets fresh hour-scoped creds.
 *   - The agent inside the ECS task receives a one-time exchange
 *     code via the task's environment and redeems it at startup for
 *     a token bound to this step, with an expiry, revoked when the
 *     step ends (see `agent-tokens.ts`). The deployment stores only
 *     sha256 hashes.
 *
 * Leak surface: the code is visible in the task's env to anyone in the
 * user's AWS account with `ecs:DescribeTasks`; once the agent has
 * redeemed it, it can't be used again.
 */

export interface FargateByoProfile {
  awsRoleArn: string;
  awsExternalId: string;
  awsRegion: string;
  fargateCluster: string;
  fargateTaskDefinition: string;
  fargateSubnets: string[];
  fargateSecurityGroups: string[];
}

export interface FargateLaunchArgs {
  organizationId: string;
  organizationSlug: string;
  stepId: string;
  runId: string;
  profile: FargateByoProfile;
  apiBaseUrl: string;
  logger: Logger;
}

export interface FargateLaunchResult {
  taskArn: string;
  agentId: string;
}

/**
 * Re-export so existing callers (and tests) keep working without
 * an import change. New code should import from `./agent-tokens`.
 */
export { mintEphemeralAgent };

/**
 * Assume the user's IAM role + launch the ECS task. Doesn't wait
 * for RUNNING — the agent inside the task phones home via /hello
 * → /poll, so the supervisor's HttpSandboxDriver wakes up
 * naturally once the agent picks up the claim from the per-org
 * queue.
 */
export async function launchFargateAgent(
  args: FargateLaunchArgs,
): Promise<FargateLaunchResult> {
  const { organizationId, organizationSlug, stepId, profile, apiBaseUrl, logger } = args;

  // Mint the exchange code first so a launch failure doesn't
  // leave a no-op task with no agent to talk to.
  const { code, agentId } = await mintEphemeralAgent({
    organizationId,
    organizationSlug,
    stepId,
    source: 'fargate',
  });

  let taskArn: string;
  try {
    // Lazy-load the SDK clients so the unsandboxed instance-builtin
    // codepath stays SDK-free at startup.
    const stsModule = await import('@aws-sdk/client-sts');
    const sts = new stsModule.STSClient({ region: profile.awsRegion });
    const assumed = await sts.send(
      new stsModule.AssumeRoleCommand({
        RoleArn: profile.awsRoleArn,
        RoleSessionName: `mergecrew-${organizationSlug}-${stepId}`,
        ExternalId: profile.awsExternalId,
        DurationSeconds: 3600,
      }),
    );
    const creds = assumed.Credentials;
    if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
      throw new Error('fargate-byo: STS AssumeRole returned incomplete credentials');
    }

    const ecsModule = await import('@aws-sdk/client-ecs');
    const ecs = new ecsModule.ECSClient({
      region: profile.awsRegion,
      credentials: {
        accessKeyId: creds.AccessKeyId,
        secretAccessKey: creds.SecretAccessKey,
        sessionToken: creds.SessionToken,
      },
    });

    const r = await ecs.send(
      new ecsModule.RunTaskCommand({
        cluster: profile.fargateCluster,
        taskDefinition: profile.fargateTaskDefinition,
        launchType: 'FARGATE',
        count: 1,
        tags: [
          { key: 'mergecrew:org', value: organizationSlug },
          { key: 'mergecrew:step', value: stepId },
        ],
        networkConfiguration: {
          awsvpcConfiguration: {
            subnets: profile.fargateSubnets,
            securityGroups:
              profile.fargateSecurityGroups.length > 0 ? profile.fargateSecurityGroups : undefined,
            assignPublicIp: 'ENABLED',
          },
        },
        overrides: {
          containerOverrides: [
            {
              name: 'runner-agent',
              environment: [
                // One-time exchange code; the agent trades it for its token.
                { name: 'MERGECREW_AGENT_TOKEN', value: code },
                { name: 'MERGECREW_API_URL', value: apiBaseUrl },
                { name: 'MERGECREW_AGENT_NAME', value: `fargate-${stepId}` },
                { name: 'MERGECREW_AGENT_DRIVER', value: 'process' },
              ],
            },
          ],
        },
      }),
    );

    const launched = r.tasks?.[0]?.taskArn;
    if (!launched) {
      const reason = r.failures?.[0]?.reason ?? 'unknown';
      throw new Error(`fargate-byo: RunTask returned no taskArn (${reason})`);
    }
    taskArn = launched;
    logger.info(
      { stepId, taskArn, agentId, region: profile.awsRegion },
      'fargate-byo: ECS task launched; awaiting agent /hello',
    );
  } catch (err) {
    // Nothing will redeem the code; don't leave a live credential behind.
    await revokeStepAgent(agentId).catch(() => {});
    throw err;
  }
  return { taskArn, agentId };
}

import Link from 'next/link';
import { LinkButton } from '@/components/ui';
import { RUNNER_AGENT_DOC_URL, runnerAgentCommand, runnerStepState } from '@/lib/runner-setup';
import { sentence } from '@/lib/run-readiness';

/**
 * The setup wizard's runner step (#868, #871). New organizations bring
 * their own runner: one container on any machine with Docker. The step
 * says so up front, shows the command, and stays pending until a runner
 * has checked in (or the built-in runner is available and picked).
 */
export function RunnerStep({
  orgSlug,
  actionUrl,
  blocker,
  builtinAvailable,
  apiUrl,
}: {
  orgSlug: string;
  /** Runner profile page, with `returnTo` back to the wizard. */
  actionUrl: string;
  /** Why the step is pending (readiness blocker), if the API said. */
  blocker: { code: string; message: string } | null;
  /** The built-in runner can be used by this org. */
  builtinAvailable: boolean;
  /** The URL a runner on another machine reaches Mergecrew at. */
  apiUrl: string;
}) {
  const state = runnerStepState(blocker?.code);
  const tokensUrl = `/orgs/${orgSlug}/settings/runner-agents`;
  const command = runnerAgentCommand({ apiUrl, orgSlug });

  if (state === 'connect' && builtinAvailable) {
    return (
      <div className="space-y-3 text-[13.5px] text-ink-2">
        <p className="m-0">
          This organization can use the built-in runner. Pick <strong>Built-in runner</strong> on
          the runner page and save; you&apos;ll come straight back here.
        </p>
        <LinkButton href={actionUrl} variant="accent" size="sm">
          Choose a runner →
        </LinkButton>
      </div>
    );
  }

  if (state === 'other') {
    return (
      <div className="space-y-3 text-[13.5px] text-ink-2">
        {blocker && <p className="m-0">{sentence(blocker.message)}.</p>}
        <LinkButton href={actionUrl} variant="accent" size="sm">
          Open the runner profile →
        </LinkButton>
      </div>
    );
  }

  return (
    <div className="space-y-3 text-[13.5px] text-ink-2">
      {state === 'connect' ? (
        <p className="m-0">
          <strong className="text-ink">Connect your own runner.</strong> Agents edit your code and
          run its tests on a runner you control: one container on any machine with Docker and
          outbound HTTPS (a laptop, a cloud VM, a CI box). Nothing connects in to it.
        </p>
      ) : blocker?.code === 'runner_offline' ? (
        <p className="m-0" role="status">
          <strong className="text-ink">Your runner is offline.</strong> {sentence(blocker.message)}.
          This step completes once a runner checks in again; reload this page to check.
        </p>
      ) : (
        <p className="m-0" role="status">
          <strong className="text-ink">Waiting for your runner to check in.</strong> Start it with a
          token from Agent tokens. This step completes once it has checked in; reload this page to
          check.
        </p>
      )}
      <ol className="m-0 list-decimal space-y-1 pl-5">
        {state === 'connect' && (
          <li>
            On the{' '}
            <Link href={actionUrl} className="text-accent underline-offset-[3px] hover:underline">
              runner profile
            </Link>
            , pick <strong>Your own runner (self-hosted)</strong> and save.
          </li>
        )}
        <li>
          On{' '}
          <Link href={tokensUrl} className="text-accent underline-offset-[3px] hover:underline">
            Agent tokens
          </Link>
          , enrol a runner and copy its command. The token is shown once.
        </li>
        <li>Run it on your machine. It looks like this:</li>
      </ol>
      <pre className="m-0 overflow-x-auto border border-hair bg-paper-2 p-3 font-mono text-[11.5px] leading-[1.5] text-ink">
        {command}
      </pre>
      <p className="m-0 text-[12.5px] text-muted">
        The image is published for amd64 and arm64. Docker Compose and systemd examples, network
        requirements and troubleshooting are in the{' '}
        <a
          href={RUNNER_AGENT_DOC_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="text-accent underline-offset-[3px] hover:underline"
        >
          self-hosted runner guide
        </a>
        .
      </p>
      <div className="flex flex-wrap gap-3">
        <LinkButton href={state === 'connect' ? actionUrl : tokensUrl} variant="accent" size="sm">
          {state === 'connect' ? 'Set up your runner →' : 'Open Agent tokens →'}
        </LinkButton>
      </div>
    </div>
  );
}

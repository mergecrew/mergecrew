import { INSTALL_TROUBLESHOOTING_DOC_URL, githubInstallErrorMessage } from '@/lib/repo-connection';

/**
 * Why the GitHub App install didn't finish (#873). The API callback and
 * the web install routes send the browser back with
 * `?github_install_error=<code>`; this says what happened and how to fix
 * it, in the words of the troubleshooting table in docs/connect-repo.md.
 */
export function GitHubInstallError({ code }: { code: unknown }) {
  const error = githubInstallErrorMessage(code);
  if (!error) return null;
  return (
    <div role="alert" className="mb-6 border border-energy bg-energy-soft p-4">
      <div className="text-[13.5px] font-medium text-energy-deep">
        The GitHub App install didn&apos;t finish
      </div>
      <p className="mt-1 text-[12.5px] text-energy-deep/80">
        {error.message}{' '}
        <a
          href={INSTALL_TROUBLESHOOTING_DOC_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="underline underline-offset-[3px]"
        >
          Troubleshooting
        </a>{' '}
        <span className="font-mono text-[11px]">({error.code})</span>
      </p>
    </div>
  );
}

import { Controller, ForbiddenException, Headers, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { createBoundGitHubProvider, getGitHubAppCredentials, type GitHubProvider } from '@mergecrew/adapters-vcs';
import { QueueService } from '../../common/queue.service.js';
import { GitHubInstallationService } from '../integration/github-installation.service.js';
import { requireRawBody, requireWebhookSecret, verifyGitHubSignature } from './signature.js';

@Controller('v1/webhooks/github')
export class GitHubWebhookController {
  private _gh: GitHubProvider | null = null;

  constructor(
    private queue: QueueService,
    private installations: GitHubInstallationService,
  ) {}

  private gh(): GitHubProvider {
    if (this._gh) return this._gh;
    const creds = getGitHubAppCredentials();
    if (!creds) {
      throw new ForbiddenException('GitHub App not configured');
    }
    // Parse-only: this instance must never mint an installation token.
    this._gh = createBoundGitHubProvider({
      ...creds,
      authorizeInstallation: async () => {
        throw new Error('webhook parser does not mint installation tokens');
      },
    });
    return this._gh;
  }

  @Post()
  async receive(@Headers() headers: Record<string, string>, @Req() req: Request) {
    const body = requireRawBody((req as any).body);
    const secret = requireWebhookSecret('GITHUB_APP_WEBHOOK_SECRET', 'github');
    if (!verifyGitHubSignature(headers, body, secret)) throw new ForbiddenException('invalid signature');
    const event = this.gh().parseWebhookEvent(headers, body);
    // Keep org ↔ installation bindings in sync with GitHub: an
    // uninstalled or suspended installation must stop being usable.
    await this.syncInstallationState(headers['x-github-event'], event);
    await this.queue.get('webhook.inbound').add(
      'github',
      { event },
      { removeOnComplete: 5000, removeOnFail: 1000 },
    );
    return { ok: true };
  }

  /**
   * Keep bindings and connected repos in sync with GitHub (signature
   * already verified):
   *   installation.deleted/suspend/unsuspend → binding removed / paused / resumed
   *   installation_repositories.removed      → connected repos + trackers dropped
   *   repository.transferred                 → connected repos + trackers disabled
   *   installation_target.renamed            → binding account login updated
   */
  private async syncInstallationState(eventName: string | undefined, event: { kind: string; raw?: unknown }) {
    const raw = (event.raw ?? {}) as {
      action?: string;
      installation?: { id?: unknown };
      repositories_removed?: Array<{ id?: unknown; full_name?: unknown }>;
      repository?: { id?: unknown };
      account?: { login?: unknown };
    };
    const installationId = raw.installation?.id != null ? String(raw.installation.id) : undefined;
    if (eventName === 'installation') {
      await this.installations.handleInstallationEvent(raw.action, installationId);
    } else if (eventName === 'installation_repositories' && raw.action === 'removed') {
      const removed = (raw.repositories_removed ?? []).map((r) => ({
        id: String(r?.id ?? ''),
        fullName: typeof r?.full_name === 'string' ? r.full_name : null,
      }));
      await this.installations.handleRepositoriesRemoved(installationId, removed);
    } else if (eventName === 'repository' && raw.action === 'transferred') {
      await this.installations.handleRepositoryTransferred(raw.repository?.id != null ? String(raw.repository.id) : undefined);
    } else if (eventName === 'installation_target' && raw.action === 'renamed') {
      const login = typeof raw.account?.login === 'string' ? raw.account.login : undefined;
      await this.installations.handleInstallationTargetRenamed(installationId, login);
    }
  }
}

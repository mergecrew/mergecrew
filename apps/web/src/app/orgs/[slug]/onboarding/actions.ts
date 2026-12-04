'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { api } from '@/lib/api';
import { requireSession } from '@/lib/session';
import { slugify, slugProblem } from '@/lib/slugify';
import {
  actionErrorMessage,
  actionFailure,
  type ActionFailure,
  type ActionResult,
} from '@/lib/action-result';

/**
 * Server actions for the onboarding wizard's inline steps. Each returns
 * `{ ok: false, error }` on failure so the step shows why inline (Next
 * hides the message of a thrown server-action error in production, and
 * an uncaught one crashes the page). On success the wizard route is
 * revalidated and the next step opens.
 */

export async function addLlmProviderAction(formData: FormData): Promise<ActionResult> {
  const slug = String(formData.get('slug') ?? '');
  const kind = String(formData.get('kind') ?? '') as 'anthropic' | 'openai' | 'bedrock' | 'ollama';
  const field = (k: string) => String(formData.get(k) ?? '').trim();
  const apiKey = field('apiKey');
  const endpoint = field('endpoint');
  const awsAccessKeyId = field('awsAccessKeyId');
  const awsSecretAccessKey = field('awsSecretAccessKey');
  const awsRegion = field('awsRegion');
  if (!slug || !['anthropic', 'openai', 'bedrock', 'ollama'].includes(kind)) {
    return { ok: false, error: 'Pick a provider.' };
  }
  // Ollama: the endpoint URL is the credential. Bedrock: the tenant's own
  // AWS access key ID + secret + region. Others: an API key.
  if (kind === 'ollama' && !endpoint) return { ok: false, error: 'Enter the Ollama endpoint URL.' };
  if (kind === 'bedrock' && (!awsAccessKeyId || !awsSecretAccessKey || !awsRegion)) {
    return { ok: false, error: 'Enter the AWS access key ID, secret access key and region.' };
  }
  if ((kind === 'anthropic' || kind === 'openai') && !apiKey) {
    return { ok: false, error: 'Paste an API key.' };
  }
  const session = await requireSession();
  try {
    await api(`/v1/orgs/${slug}/llm/providers`, {
      method: 'POST',
      body: JSON.stringify({
        kind,
        label: kind === 'ollama' ? 'Ollama' : `${kind} (added via wizard)`,
        // Probe with a one-token call; a key that fails is not saved (#871).
        validate: true,
        ...(kind === 'bedrock'
          ? { awsAccessKeyId, awsSecretAccessKey, awsRegion }
          : kind === 'ollama'
            ? { endpoint }
            : { apiKey }),
      }),
      session,
    });
  } catch (e) {
    return actionFailure(e, "Couldn't check or save the provider. Try again in a moment.");
  }
  revalidatePath(`/orgs/${slug}/onboarding`);
  return { ok: true };
}

export async function createFirstProjectAction(formData: FormData): Promise<ActionResult> {
  const slug = String(formData.get('orgSlug') ?? '');
  const name = String(formData.get('name') ?? '').trim();
  const projectSlug = slugify(String(formData.get('slug') ?? ''));
  if (!slug) return { ok: false, error: 'Missing organization.' };
  if (!name) return { ok: false, error: 'Enter a project name.' };
  const problem = slugProblem('project', projectSlug);
  if (problem) return { ok: false, error: problem };
  const session = await requireSession();
  try {
    await api(`/v1/orgs/${slug}/projects`, {
      method: 'POST',
      body: JSON.stringify({ name, slug: projectSlug }),
      session,
    });
  } catch (e) {
    return actionFailure(e, "Couldn't create the project. Try again in a moment.");
  }
  // Stay on the wizard — next step expands inline after revalidation.
  revalidatePath(`/orgs/${slug}/onboarding`);
  return { ok: true };
}

/**
 * A failed "Save and run". `intentId` is set when the first task was
 * saved but the run didn't start, so a retry starts the run for that
 * task instead of queueing it twice.
 */
export type SeedGoalFailure = ActionFailure & { intentId?: string };

/**
 * Seed-goal capture (#493). Final wizard step: short free-form
 * description of what mergecrew should work on first. Persisted as a
 * queued IntentInboxItem so the planner picks it up on the next run
 * (see `synthesizeAgentInput` in apps/runner/src/step.ts) and produces
 * a real plan instead of asking the LLM "what would you like me to
 * do?". A "Save and run" click also fires the manual run so the
 * operator sees output immediately; we redirect to the run-detail
 * page so the timeline streams in front of them.
 */
export async function createSeedGoalAndRunAction(formData: FormData): Promise<SeedGoalFailure> {
  const slug = String(formData.get('orgSlug') ?? '');
  const projectSlug = String(formData.get('projectSlug') ?? '').trim();
  const goal = String(formData.get('goal') ?? '').trim();
  let intentId = String(formData.get('intentId') ?? '').trim() || undefined;
  if (!slug || !projectSlug) return { ok: false, error: 'Missing project.' };
  if (!goal && !intentId) return { ok: false, error: 'Describe a first task.' };
  const session = await requireSession();
  if (!intentId) {
    try {
      const created = await api<{ id?: string }>(`/v1/orgs/${slug}/projects/${projectSlug}/intent-inbox`, {
        method: 'POST',
        body: JSON.stringify({ body: goal }),
        session,
      });
      intentId = created?.id;
    } catch (e) {
      return actionFailure(e, "Couldn't save the first task. Try again in a moment.");
    }
  }
  let runId: string | undefined;
  try {
    const r = await api<{ runId: string }>(`/v1/orgs/${slug}/projects/${projectSlug}/runs`, {
      method: 'POST',
      body: JSON.stringify(intentId ? { intentId } : {}),
      session,
    });
    runId = r?.runId;
  } catch (e) {
    const why = actionErrorMessage(e, 'Try again in a moment.');
    return { ok: false, error: `Your first task is saved, but the run didn't start. ${why}`, intentId };
  }
  redirect(
    runId ? `/orgs/${slug}/projects/${projectSlug}/runs/${runId}` : `/orgs/${slug}/projects/${projectSlug}`,
  );
}

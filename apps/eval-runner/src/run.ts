/**
 * Eval runner library entry (#303). Exported so the cron tick in
 * worker-cron can invoke the same code path the CLI uses, without
 * subprocess management or duplicate logic.
 */

import { createDecipheriv } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { orgSpendLimitStatus, spendLimitStopReason, withSystem, withTenant } from '@mergecrew/db';
import { PLANNER_SYSTEM_PROMPT, REVIEWER_SYSTEM_PROMPT } from '@mergecrew/agent-runtime';
import {
  compareSnapshot,
  listFixtures,
  loadFixture,
  type LoadedFixture,
  type SnapshotMismatch,
} from '@mergecrew/eval-fixtures';
import {
  ProviderRegistry,
  chat,
  estimateUsd,
  priceFor,
  normalizePreferenceOrder,
  providerConfigFromRow,
  selectDefaultProfile,
  type ProviderConfig,
} from '@mergecrew/llm';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { resolveEvalModel } from './model-ref.js';
import { scorePlan, scoreReview, scoringFor, type CaseScore } from './score.js';

export interface RunEvalsArgs {
  orgSlug: string;
  profileId?: string;
  fixtureIds?: string[];
  source: 'cli' | 'cron' | 'ab';
}

export interface RunEvalsResult {
  evalRunId: string;
  pass: number;
  fail: number;
  error: number;
  totalCases: number;
  totalUsd: number;
  totalLatencyMs: number;
}

function decryptDevOnly(blob: Uint8Array): string {
  const v = process.env.KMS_MASTER_KEY ?? '';
  const buf = Buffer.from(v.replace(/^base64:/, ''), 'base64');
  if (buf.length !== 32) return '';
  if (blob[0] !== 1) return '';
  let pos = 1;
  const wrapIv = blob.subarray(pos, pos + 12); pos += 12;
  const wrapTag = blob.subarray(pos, pos + 16); pos += 16;
  const wrapped = blob.subarray(pos, pos + 32); pos += 32;
  const iv = blob.subarray(pos, pos + 12); pos += 12;
  const tag = blob.subarray(pos, pos + 16); pos += 16;
  const ct = blob.subarray(pos);
  const wrap = createDecipheriv('aes-256-gcm', buf, wrapIv);
  wrap.setAuthTag(wrapTag);
  const dataKey = Buffer.concat([wrap.update(wrapped), wrap.final()]);
  const dec = createDecipheriv('aes-256-gcm', dataKey, iv);
  dec.setAuthTag(tag);
  return Buffer.concat([dec.update(ct), dec.final()]).toString('utf8');
}

const NO_TOOLS_NOTE =
  'This is an evaluation case: you have no tools. Everything you need is in this message. Reply with your final output only.';

/** The prompt for one case; what it asks for follows the fixture's scoring. */
function buildPrompt(
  fixture: LoadedFixture,
  treeSummary: string,
  fileContents: string,
): { system: string; human: string } {
  const m = fixture.manifest;
  const scoring = scoringFor(m);
  if (scoring === 'plan') {
    return {
      system: `${PLANNER_SYSTEM_PROMPT}\n\n${NO_TOOLS_NOTE}`,
      human: [
        `# Task`,
        m.intent,
        ``,
        `# Working tree`,
        treeSummary,
        ``,
        `# Files`,
        fileContents,
      ].join('\n'),
    };
  }
  if (scoring === 'verdict') {
    return {
      system: `${REVIEWER_SYSTEM_PROMPT}\n\n${NO_TOOLS_NOTE}`,
      human: [
        `# Task`,
        m.intent,
        ``,
        `# Plan`,
        m.planMarkdown ?? '',
        ``,
        `# Diff`,
        '```diff',
        (m.diffMarkdown ?? '').trimEnd(),
        '```',
      ].join('\n'),
    };
  }
  const system = [
    'You are an autonomous coding agent running an evaluation case.',
    'You will be given an intent and a brief summary of the working tree.',
    'Produce a SINGLE unified diff (git-format) that satisfies the intent.',
    'Output ONLY the diff between ```diff fences — no explanation, no extra commentary.',
    'Touch only files reasonably implied by the intent. Do not modify package.json, lockfiles, configs, or test files unless the intent says so.',
  ].join('\n');
  const human = [
    `# Intent`,
    m.intent,
    ``,
    // Coder fixtures carry the plan a planner would have written.
    ...(m.planMarkdown ? [`# Plan`, m.planMarkdown, ``] : []),
    `# Working tree (top-level)`,
    treeSummary,
    ``,
    `# Required files`,
    m.expectedFiles.length > 0
      ? m.expectedFiles.map((f) => `- ${f}`).join('\n')
      : '(no specific files required — let the intent guide you)',
  ].join('\n');
  return { system, human };
}

/** Cap on the file contents a planner case sends (fixtures are small). */
const PLANNER_FILES_MAX_CHARS = 40_000;

/** The fixture's files with their contents, for planner cases. */
async function readTreeFiles(workspacePath: string, tree: string): Promise<string> {
  const path = await import('node:path');
  const parts: string[] = [];
  let used = 0;
  for (const rel of tree.split('\n')) {
    if (!rel || rel.endsWith('/')) continue;
    const body = await fs.readFile(path.join(workspacePath, rel), 'utf8').catch(() => null);
    if (body === null) continue;
    const block = ['## ' + rel, '```', body.trimEnd(), '```'].join('\n');
    if (used + block.length > PLANNER_FILES_MAX_CHARS) break;
    parts.push(block);
    used += block.length;
  }
  return parts.join('\n\n') || '(no files)';
}

async function listTreeTop(workspacePath: string): Promise<string> {
  const path = await import('node:path');
  async function walk(dir: string, prefix = ''): Promise<string[]> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const lines: string[] = [];
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith('.')) continue;
      if (e.name === 'node_modules') continue;
      const p = path.join(prefix, e.name);
      if (e.isDirectory()) {
        lines.push(`${p}/`);
        const sub = await walk(path.join(dir, e.name), p);
        lines.push(...sub.slice(0, 20));
      } else {
        lines.push(p);
      }
    }
    return lines;
  }
  const all = await walk(workspacePath);
  return all.slice(0, 80).join('\n');
}

function summarizeMismatches(mismatches: SnapshotMismatch[]): string {
  if (mismatches.length === 0) return '';
  return mismatches
    .map((m) => {
      switch (m.kind) {
        case 'missing_required_file':
          return `missing required file: ${m.path}`;
        case 'unexpected_file':
          return `unexpected file: ${m.path}`;
        case 'untouched_expected_file':
          return `untouched expected file: ${m.path}`;
        case 'low_overlap':
          return `low overlap on ${m.path}: ${m.overlap.toFixed(2)} < ${m.threshold}`;
      }
    })
    .join('; ');
}

interface RunForProfileInput {
  organizationId: string;
  configs: ProviderConfig[];
  registry: ProviderRegistry;
  profileRow: { id: string; name: string; preferenceOrder: unknown };
  fixtureIds: string[];
  source: 'cli' | 'cron' | 'ab';
  log: (msg: string) => void;
}

export async function runFixturesForProfile(input: RunForProfileInput): Promise<RunEvalsResult> {
  const { organizationId, configs, registry, profileRow, fixtureIds, source, log } = input;
  const pref = normalizePreferenceOrder(profileRow.preferenceOrder);
  const firstPref = pref[0];
  if (!firstPref) {
    throw new Error(`profile ${profileRow.id} has no usable preferenceOrder`);
  }
  const resolved = resolveEvalModel(configs, firstPref);
  if (!resolved) {
    throw new Error(
      `no provider matches ${firstPref}, the first entry of profile ${profileRow.name}`,
    );
  }
  const { provider: providerCfg, modelId } = resolved;

  const evalRun = await withTenant(organizationId, (tx) =>
    tx.evalRun.create({
      data: {
        organizationId,
        llmProfileId: profileRow.id,
        source,
        totalCases: fixtureIds.length,
      },
    }),
  );
  log(
    `evalRun ${evalRun.id}: ${fixtureIds.length} fixtures, profile=${profileRow.name}, provider=${providerCfg.kind}/${modelId}`,
  );

  let passCount = 0;
  let failCount = 0;
  let errorCount = 0;
  let totalUsd = 0;
  let totalLatencyMs = 0;

  for (const id of fixtureIds) {
    const caseStart = Date.now();
    try {
      // Eval calls count toward the org's monthly spend limit; once it's
      // reached the remaining cases aren't sent.
      const spend = await withTenant(organizationId, (tx) =>
        orgSpendLimitStatus(tx, organizationId),
      );
      if (spend.reached) throw new Error(spendLimitStopReason(spend));
      const fixture = await loadFixture(id);
      const scoring = scoringFor(fixture.manifest);
      const tree = await listTreeTop(fixture.workspacePath);
      const files = scoring === 'plan' ? await readTreeFiles(fixture.workspacePath, tree) : '';
      const { system, human } = buildPrompt(fixture, tree, files);
      const result = await chat({
        registry,
        providerId: providerCfg.id,
        modelId,
        messages: [new SystemMessage(system), new HumanMessage(human)],
        maxTokens: 2000,
      });
      // Unpriced models are charged at a conservative stand-in rate, never $0.
      const priced = await priceFor(organizationId, providerCfg.kind, modelId, new Date());
      const usd = estimateUsd(priced.price, result.usage);
      totalUsd += usd;
      totalLatencyMs += result.latencyMs;
      // The org's spend ledger: limits and cost pages count eval calls too.
      // Evals belong to no project or run.
      await withTenant(organizationId, (tx) =>
        tx.llmInvocation.create({
          data: {
            organizationId,
            projectId: null,
            providerId: providerCfg.id,
            modelId,
            inputTokens: result.usage.inputTokens,
            outputTokens: result.usage.outputTokens,
            cacheReadTokens: result.usage.cacheReadTokens ?? 0,
            cacheWriteTokens: result.usage.cacheWriteTokens ?? 0,
            thinkingTokens: result.usage.thinkingTokens ?? null,
            latencyMs: result.latencyMs,
            usdEstimate: usd,
          },
        }),
      );
      let verdict: CaseScore;
      if (scoring === 'plan') {
        verdict = scorePlan(result.content, fixture.manifest.expectedFiles);
      } else if (scoring === 'verdict') {
        verdict = scoreReview(result.content, fixture.manifest.expectedVerdict);
      } else {
        const expectedDiff = await fs.readFile(fixture.expectedDiffPath, 'utf8');
        const snapshot = compareSnapshot(result.content, expectedDiff, fixture.manifest.tolerances);
        verdict = snapshot.pass
          ? { pass: true }
          : { pass: false, detail: summarizeMismatches(snapshot.mismatches) };
      }
      let status: 'pass' | 'fail';
      let errorMessage: string | undefined;
      if (verdict.pass) {
        passCount++;
        status = 'pass';
      } else {
        failCount++;
        status = 'fail';
        errorMessage = verdict.detail;
      }
      await withTenant(organizationId, (tx) =>
        tx.evalCase.create({
          data: {
            evalRunId: evalRun.id,
            fixtureId: id,
            status,
            agentDiff: result.content,
            ...(errorMessage ? { errorMessage } : {}),
            usdEstimate: usd as any,
            latencyMs: result.latencyMs,
          },
        }),
      );
      log(`  ${id}: ${verdict.pass ? 'pass' : `fail · ${errorMessage}`} · ${result.latencyMs}ms · $${usd.toFixed(4)}`);
    } catch (err) {
      errorCount++;
      const message = err instanceof Error ? err.message : String(err);
      totalLatencyMs += Date.now() - caseStart;
      await withTenant(organizationId, (tx) =>
        tx.evalCase.create({
          data: {
            evalRunId: evalRun.id,
            fixtureId: id,
            status: 'error',
            errorMessage: message,
            latencyMs: Date.now() - caseStart,
          },
        }),
      );
      log(`  ${id}: error · ${message}`);
    }
  }

  await withTenant(organizationId, (tx) =>
    tx.evalRun.update({
      where: { id: evalRun.id },
      data: {
        finishedAt: new Date(),
        passCount,
        failCount,
        errorCount,
        totalUsd: totalUsd as any,
        totalLatencyMs,
      },
    }),
  );

  return {
    evalRunId: evalRun.id,
    pass: passCount,
    fail: failCount,
    error: errorCount,
    totalCases: fixtureIds.length,
    totalUsd,
    totalLatencyMs,
  };
}

/**
 * High-level entry — resolves org / providers / profile and runs the
 * full corpus (or a subset) for the chosen profile. Used by both the
 * CLI's default mode and the worker-cron nightly tick.
 */
export async function runEvalsForOrg(
  args: RunEvalsArgs,
  log: (msg: string) => void = console.log,
): Promise<RunEvalsResult> {
  const org = await withSystem((tx) =>
    tx.organization.findUnique({ where: { slug: args.orgSlug } }),
  );
  if (!org) throw new Error(`org not found: ${args.orgSlug}`);
  const organizationId = org.id;

  const providers = await withTenant(organizationId, (tx) =>
    tx.llmProvider.findMany({ where: { organizationId } }),
  );
  if (providers.length === 0) {
    throw new Error(`no LLM providers registered for org ${args.orgSlug}`);
  }

  const configs: ProviderConfig[] = providers.map((p) => providerConfigFromRow(p, decryptDevOnly));
  const registry = new ProviderRegistry(configs);

  // Without --profile: the org's default profile, the one runs use.
  const profileRow = args.profileId
    ? await withTenant(organizationId, (tx) => tx.llmProfile.findUnique({ where: { id: args.profileId! } }))
    : selectDefaultProfile(
        await withTenant(organizationId, (tx) =>
          tx.llmProfile.findMany({ where: { organizationId } }),
        ),
        org.defaultLlmProfileId,
      );
  if (!profileRow) {
    throw new Error(`no LLM profile available for org ${args.orgSlug}`);
  }

  const allIds = await listFixtures();
  const fixtureIds =
    args.fixtureIds && args.fixtureIds.length > 0
      ? args.fixtureIds.filter((id) => allIds.includes(id))
      : allIds;
  if (fixtureIds.length === 0) {
    throw new Error('no fixtures matched');
  }

  return runFixturesForProfile({
    organizationId,
    configs,
    registry,
    profileRow,
    fixtureIds,
    source: args.source,
    log,
  });
}

/**
 * Resolve the configs + registry for an org without running anything.
 * The A/B compare path uses this to avoid loading twice.
 */
export async function buildOrgRegistry(orgSlug: string): Promise<{
  organizationId: string;
  configs: ProviderConfig[];
  registry: ProviderRegistry;
}> {
  const org = await withSystem((tx) =>
    tx.organization.findUnique({ where: { slug: orgSlug } }),
  );
  if (!org) throw new Error(`org not found: ${orgSlug}`);
  const organizationId = org.id;
  const providers = await withTenant(organizationId, (tx) =>
    tx.llmProvider.findMany({ where: { organizationId } }),
  );
  const configs: ProviderConfig[] = providers.map((p) => providerConfigFromRow(p, decryptDevOnly));
  return { organizationId, configs, registry: new ProviderRegistry(configs) };
}

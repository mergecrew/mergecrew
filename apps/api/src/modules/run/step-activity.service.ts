import { Injectable, Logger } from '@nestjs/common';
import { NotFoundError, ValidationError } from '@mergecrew/domain';
import { transcriptReaderFromEnv } from '@mergecrew/transcript-store';
import { PrismaService } from '../../common/prisma.service.js';
import { TenantContextService } from '../../common/tenant-context.service.js';
import { USAGE_SUM } from '../../common/spend.js';
import { usageFromGroup } from './run-cost.js';
import { RunService } from './run.service.js';
import {
  LIVE_STEP_STATUSES,
  STEP_OUTPUT_CAP,
  TOOL_CALL_PAGE,
  TOOL_IO_CAP,
  capJson,
  parseAfterSequence,
  transcriptMessages,
  type TranscriptMessage,
} from './step-activity.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ActivityToolCall {
  id: string;
  sequence: number;
  name: string;
  input: unknown;
  inputTruncated: boolean;
  output: unknown;
  outputTruncated: boolean;
  isError: boolean;
  sideEffectClass: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
}

/**
 * Where the agent's messages stand: `available` (in `messages`),
 * `pending` (the step is still running; the transcript is written when
 * it ends), `missing` (none was saved for this step) or `unavailable`
 * (saved, but this server can't read it).
 */
export type TranscriptState = 'available' | 'pending' | 'missing' | 'unavailable';

export interface StepActivity {
  step: {
    id: string;
    runId: string;
    kind: string;
    agentRef: string;
    status: string;
    live: boolean;
    startedAt: string | null;
    finishedAt: string | null;
    failureReason: string | null;
    usd: number;
    modelCalls: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
  toolCalls: ActivityToolCall[];
  /** Highest sequence returned so far: pass it back as `afterSequence`. */
  lastSequence: number;
  /** More tool calls than one page: ask again with `afterSequence=lastSequence`. */
  hasMore: boolean;
  output: unknown;
  outputTruncated: boolean;
  transcript: TranscriptState;
  messages: TranscriptMessage[];
  /** Earlier messages left out to keep the response small. */
  messagesOmitted: number;
}

/**
 * One agent step's activity for the panel on the Live and run pages:
 * the step, its tool calls in order (inputs and outputs capped), its
 * structured output and, once it has ended, the agent's own messages
 * from the stored transcript.
 *
 * Scoped like the rest of the run API: the run must belong to the tenant
 * org and the URL's project, and the step to that run. Read-only, so any
 * org member who can see the run can see this.
 */
@Injectable()
export class StepActivityService {
  private readonly logger = new Logger(StepActivityService.name);

  constructor(
    private prisma: PrismaService,
    private tenant: TenantContextService,
    private runs: RunService,
  ) {}

  async activity(
    projectSlug: string,
    runId: string,
    stepId: string,
    rawAfterSequence?: unknown,
  ): Promise<StepActivity> {
    const afterSequence = parseAfterSequence(rawAfterSequence);
    if (afterSequence === null)
      throw new ValidationError('afterSequence must be a non-negative integer.');
    if (!UUID_RE.test(runId) || !UUID_RE.test(stepId)) throw new NotFoundError();

    const orgId = this.tenant.require().organizationId;
    const run = await this.runs.get(runId, projectSlug);

    // Sequential on the one transaction client (#902).
    const { step, rows, usage } = await this.prisma.withTenant(orgId, async (tx) => {
      const step = await tx.agentStep.findFirst({
        where: {
          id: stepId,
          organizationId: orgId,
          workflowRun: { dailyRunId: run.id, organizationId: orgId },
        },
        select: {
          id: true,
          agentKind: true,
          graphNodeKey: true,
          input: true,
          status: true,
          output: true,
          failureReason: true,
          startedAt: true,
          finishedAt: true,
          transcriptUrl: true,
        },
      });
      if (!step) return { step: null, rows: [], usage: null };
      const rows = await tx.toolCall.findMany({
        where: {
          organizationId: orgId,
          agentStepId: step.id,
          ...(afterSequence !== undefined ? { sequence: { gt: afterSequence } } : {}),
        },
        orderBy: { sequence: 'asc' },
        take: TOOL_CALL_PAGE + 1,
        select: {
          id: true,
          sequence: true,
          skillName: true,
          input: true,
          output: true,
          isError: true,
          sideEffectClass: true,
          startedAt: true,
          finishedAt: true,
        },
      });
      // Live cost: the step's own totals are only written when it ends.
      const usage = await tx.llmInvocation.aggregate({
        where: { organizationId: orgId, runId: run.id, agentStepId: step.id },
        _sum: USAGE_SUM,
        _count: { _all: true },
      });
      return { step, rows, usage };
    });
    if (!step) throw new NotFoundError();

    const hasMore = rows.length > TOOL_CALL_PAGE;
    const page = hasMore ? rows.slice(0, TOOL_CALL_PAGE) : rows;
    const toolCalls = page.map((r): ActivityToolCall => {
      const input = capJson(r.input, TOOL_IO_CAP);
      const output = capJson(r.output, TOOL_IO_CAP);
      return {
        id: r.id,
        sequence: r.sequence,
        name: r.skillName,
        input: input.value,
        inputTruncated: input.truncated,
        output: output.value,
        outputTruncated: output.truncated,
        isError: r.isError,
        sideEffectClass: r.sideEffectClass,
        startedAt: r.startedAt.toISOString(),
        finishedAt: r.finishedAt?.toISOString() ?? null,
        durationMs: r.finishedAt ? r.finishedAt.getTime() - r.startedAt.getTime() : null,
      };
    });

    const live = LIVE_STEP_STATUSES.has(step.status) && !step.finishedAt;
    const out = capJson(step.output ?? null, STEP_OUTPUT_CAP);
    const u = usage ? usageFromGroup(usage) : null;
    const inputRef = (step.input as { agentRef?: unknown } | null)?.agentRef;

    // The transcript is written when the step ends; read it on the last
    // page only, so paging through tool calls doesn't re-read it.
    let transcript: TranscriptState = live ? 'pending' : 'missing';
    let messages: TranscriptMessage[] = [];
    let messagesOmitted = 0;
    if (!live && !hasMore && step.transcriptUrl) {
      const doc = await this.readTranscript(step.transcriptUrl);
      const own = doc as { stepId?: unknown; organizationId?: unknown } | null;
      // Belt and braces: the stored document must be this step's.
      if (
        doc &&
        (own?.stepId === undefined || own.stepId === step.id) &&
        (own?.organizationId === undefined || own.organizationId === orgId)
      ) {
        const m = transcriptMessages(doc);
        transcript = 'available';
        messages = m.messages;
        messagesOmitted = m.omitted;
      } else {
        transcript = 'unavailable';
      }
    }

    return {
      step: {
        id: step.id,
        runId: run.id,
        kind: step.agentKind,
        agentRef: (typeof inputRef === 'string' && inputRef) || step.graphNodeKey || step.agentKind,
        status: step.status,
        live,
        startedAt: step.startedAt?.toISOString() ?? null,
        finishedAt: step.finishedAt?.toISOString() ?? null,
        failureReason: step.failureReason ?? null,
        usd: u?.usd ?? 0,
        modelCalls: u?.calls ?? 0,
        inputTokens: u?.inputTokens ?? 0,
        outputTokens: u?.outputTokens ?? 0,
        cacheReadTokens: u?.cacheReadTokens ?? 0,
        cacheWriteTokens: u?.cacheWriteTokens ?? 0,
      },
      toolCalls,
      lastSequence:
        toolCalls.length > 0 ? toolCalls[toolCalls.length - 1]!.sequence : (afterSequence ?? 0),
      hasMore,
      output: out.value,
      outputTruncated: out.truncated,
      transcript,
      messages,
      messagesOmitted,
    };
  }

  /**
   * Load a step's stored transcript through the configured store. Null
   * when no store is configured here, the URL points elsewhere, or the
   * read fails; the panel then says the messages aren't available.
   */
  async readTranscript(url: string): Promise<unknown | null> {
    const reader = transcriptReaderFromEnv();
    if (!reader) return null;
    try {
      return await reader.get(url);
    } catch (err) {
      this.logger.warn(`transcript read failed: ${(err as Error)?.message ?? String(err)}`);
      return null;
    }
  }
}

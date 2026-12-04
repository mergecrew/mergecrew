import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { RunnerAgentService } from './runner-agent.service.js';

class HelloDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  agentVersion?: string;
}

class ExchangeDto {
  @IsString()
  @MaxLength(128)
  code!: string;
}

const DEFAULT_POLL_TIMEOUT_SEC = 30;
const MAX_POLL_TIMEOUT_SEC = 30;

/**
 * Agent-side public endpoints (V2.af / #765, #766). Not org-scoped via
 * URL; authenticated via the `Authorization: Bearer mca_…` header.
 * Falls through the tenant middleware (which only matches `/v1/orgs/*`)
 * and resolves to an org via the agent token.
 *
 * `/hello` checks the token, `/poll` hands out jobs, and `/exchange`
 * trades a per-step agent's one-time code for its token. Step progress
 * and outcomes are reported by the supervisor, never by the agent: the
 * agent only executes sandbox ops (see `sandbox-ops.controller.ts`).
 */
@Controller('v1/runner-agent')
export class RunnerAgentPublicController {
  constructor(private readonly agents: RunnerAgentService) {}

  private async resolveBearer(authHeader: string | undefined, agentVersion?: string) {
    const bearer = authHeader?.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim()
      : undefined;
    if (!bearer) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED' });
    }
    return this.agents.resolveAgent(bearer, agentVersion);
  }

  /**
   * Per-step agents (GitHub Actions, Fargate BYO) are launched with a
   * one-time code rather than a token, so a code that ends up in a
   * workflow log or task definition is useless once the agent started.
   * No bearer: the code is the credential.
   */
  @Post('exchange')
  @HttpCode(200)
  async exchange(@Body() body: ExchangeDto) {
    const { token, expiresAt } = await this.agents.exchangeCode(body.code);
    return { token, expiresAt: expiresAt?.toISOString() ?? null };
  }

  @Post('hello')
  async hello(
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: HelloDto,
  ) {
    const identity = await this.resolveBearer(authHeader, body?.agentVersion);
    return {
      ok: true,
      orgId: identity.organizationId,
      orgSlug: identity.organizationSlug,
      agentId: identity.agentId,
      agentName: identity.agentName,
    };
  }

  /**
   * Long-poll for the next job in the agent's org queue. Holds the
   * request up to `timeout` seconds (capped at 30) and returns either:
   *   - `{ kind: 'idle' }` if the queue stayed empty.
   *   - `{ kind: 'job', ...payload }` on hit. The agent acks by
   *     subsequently posting heartbeats and an outcome for the same
   *     `stepId`.
   *
   * The long-poll budget is intentionally short so an upstream proxy
   * with a 60s idle timeout doesn't kill the connection.
   */
  @Post('poll')
  @HttpCode(200)
  async poll(
    @Headers('authorization') authHeader: string | undefined,
    @Query('timeout') timeoutQuery: string | undefined,
  ) {
    const identity = await this.resolveBearer(authHeader);
    const timeoutSec = Math.min(
      MAX_POLL_TIMEOUT_SEC,
      Math.max(1, Number(timeoutQuery ?? DEFAULT_POLL_TIMEOUT_SEC)),
    );
    const job = await this.agents.pollNextJob(identity, timeoutSec);
    if (!job) return { kind: 'idle' as const };
    return { kind: 'job' as const, ...job };
  }
}

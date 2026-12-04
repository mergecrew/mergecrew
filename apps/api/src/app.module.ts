import { Module, NestModule, MiddlewareConsumer } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { applyBodyParsers } from './common/body-parsers.js';
import { CommonModule } from './common/common.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { OrgModule } from './modules/org/org.module.js';
import { ProjectModule } from './modules/project/project.module.js';
import { LifecycleModule } from './modules/lifecycle/lifecycle.module.js';
import { RunModule } from './modules/run/run.module.js';
import { ChangesetModule } from './modules/changeset/changeset.module.js';
import { ApprovalModule } from './modules/approval/approval.module.js';
import { TimelineModule } from './modules/timeline/timeline.module.js';
import { CostModule } from './modules/cost/cost.module.js';
import { MetricsModule } from './modules/metrics/metrics.module.js';
import { SloModule } from './modules/slo/slo.module.js';
import { NotificationsModule } from './modules/notifications/notifications.module.js';
import { LlmModule } from './modules/llm/llm.module.js';
import { IntegrationModule } from './modules/integration/integration.module.js';
import { WebhookModule } from './modules/webhook/webhook.module.js';
import { MfaModule } from './modules/mfa/mfa.module.js';
import { AdminModule } from './modules/admin/admin.module.js';
import { ApiKeyModule } from './modules/api-key/api-key.module.js';
import { RunnerAgentModule } from './modules/runner-agent/runner-agent.module.js';
import { RunnerCredentialsModule } from './modules/runner-credentials/runner-credentials.module.js';
import { OutboundWebhookModule } from './modules/outbound-webhook/outbound-webhook.module.js';
import { MagicLinkModule } from './modules/magic-link/magic-link.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { EvalModule } from './modules/eval/eval.module.js';
import { AppThrottlerGuard } from './common/throttle.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 600 }]),
    CommonModule,
    AuthModule,
    OrgModule,
    ProjectModule,
    LifecycleModule,
    RunModule,
    ChangesetModule,
    ApprovalModule,
    TimelineModule,
    CostModule,
    MetricsModule,
    SloModule,
    NotificationsModule,
    LlmModule,
    IntegrationModule,
    WebhookModule,
    MfaModule,
    AdminModule,
    ApiKeyModule,
    RunnerAgentModule,
    RunnerCredentialsModule,
    OutboundWebhookModule,
    MagicLinkModule,
    HealthModule,
    EvalModule,
  ],
  // Rate limiting applies to every route (defaults above); auth routes
  // tighten it with @Throttle. See common/throttle.ts.
  providers: [{ provide: APP_GUARD, useClass: AppThrottlerGuard }],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    // JSON parser everywhere except webhooks (which need raw bodies for
    // signature verification, for every HTTP method).
    applyBodyParsers(consumer);
    // TenantMiddleware is registered as plain Express middleware in main.ts to
    // sidestep NestJS forRoutes glob quirks.
  }
}

import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import IORedis, { type Redis } from 'ioredis';
import { BlockingRedisPool } from './blocking-redis-pool.js';

export type QueueName =
  | 'run.due'
  | 'orchestrator.dispatch'
  | 'orchestrator.step-reply'
  | 'runner.step'
  | 'runner.step.instance'
  | 'runner.workspace-cleanup'
  | 'orchestrator.gate.resume'
  | 'orchestrator.rate-limit.resume'
  | 'webhook.inbound'
  | 'webhook.outbound';

@Injectable()
export class QueueService implements OnModuleDestroy {
  private connection: Redis;
  private queues = new Map<QueueName, Queue>();
  private blockingPool: BlockingRedisPool;

  constructor() {
    const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
    this.connection = new IORedis(url, { maxRetriesPerRequest: null });
    this.blockingPool = new BlockingRedisPool({
      create: () => this.connection.duplicate(),
      maxTotal: positiveInt(process.env.REDIS_BLOCKING_POOL_MAX, 256),
      maxPerScope: positiveInt(process.env.RUNNER_AGENT_MAX_LONG_POLLS_PER_ORG, 16),
    });
  }

  get(name: QueueName): Queue {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: this.connection });
      this.queues.set(name, q);
    }
    return q;
  }

  /**
   * The shared, non-blocking connection. Never run BRPOP/BLPOP or any
   * other blocking command on it: use `withBlockingConnection` instead.
   */
  connectionHandle(): Redis {
    return this.connection;
  }

  /**
   * Runs a blocking command on a dedicated connection, so it can't stall
   * the shared one. `scope` groups callers for the per-scope limit (the
   * org id for runner-agent long-polls). Throws
   * `BlockingRedisPoolExhaustedError` when a limit is reached.
   */
  withBlockingConnection<T>(scope: string, fn: (conn: Redis) => Promise<T>): Promise<T> {
    return this.blockingPool.run(scope, fn);
  }

  async onModuleDestroy(): Promise<void> {
    for (const q of this.queues.values()) await q.close();
    await this.blockingPool.close();
    await this.connection.quit();
  }
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

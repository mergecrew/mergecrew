/**
 * Mergecrew runner egress proxy: the only way out of the internal sandbox
 * network. See proxy.ts for what it checks and docs/runners.md#network-egress
 * for the setup.
 */
import { configFromEnv, type ServiceConfig } from './config.js';
import { jsonLogger } from './log.js';
import { createEgressProxy } from './proxy.js';

const logger = jsonLogger();

let cfg: ServiceConfig;
try {
  cfg = configFromEnv(process.env);
} catch (err) {
  logger.error({ event: 'egress_proxy.config_invalid' }, (err as Error).message);
  process.exit(1);
}

if (!cfg.proxy.secret) {
  logger.warn(
    { event: 'egress_proxy.not_configured' },
    'RUNNER_EGRESS_PROXY_SECRET is not set: every request is refused. Set the same value for the runner and this proxy to give sandboxes egress.',
  );
}

const server = createEgressProxy(cfg.proxy, { logger });

server.on('listening', () => {
  logger.info(
    {
      event: 'egress_proxy.listening',
      port: cfg.listenPort,
      allowedPorts: cfg.proxy.ports,
      privateHosts: cfg.proxy.privateHosts,
      enabled: Boolean(cfg.proxy.secret),
    },
    'runner egress proxy listening',
  );
});

server.on('error', (err) => {
  logger.error({ event: 'egress_proxy.server_error', err: err.message }, 'server error');
  process.exit(1);
});

server.listen(cfg.listenPort);

function shutdown(): void {
  logger.info({ event: 'egress_proxy.shutdown' }, 'shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

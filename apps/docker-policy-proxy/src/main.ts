/**
 * Docker API policy proxy: sits between the runner and the path-filtering
 * Docker API proxy, and checks container creates and image pulls against
 * the sandbox policy. See ADR-0012 and
 * docs/03-infrastructure/37-runner-docker-sock-security.md.
 */
import { configFromEnv } from './config.js';
import { createProxyServer, jsonLogger } from './proxy.js';

const cfg = configFromEnv(process.env);
const server = createProxyServer(cfg, jsonLogger);

server.listen(cfg.listen.port, cfg.listen.host, () => {
  const { policy } = cfg;
  jsonLogger.info(
    {
      event: 'docker_policy.listening',
      listen: `${cfg.listen.host}:${cfg.listen.port}`,
      upstream:
        'socketPath' in cfg.upstream
          ? cfg.upstream.socketPath
          : `${cfg.upstream.host}:${cfg.upstream.port}`,
      allowFrom: cfg.allowFrom,
      sandboxUser: policy.sandboxUser,
      bindRoots: policy.bindRoots,
      networks: policy.networks,
      runtime: policy.runtime ?? null,
      defaultImage: policy.defaultImage,
      imagePrefixes: policy.imagePrefixes,
      maxNanoCpus: policy.maxNanoCpus,
      maxMemoryBytes: policy.maxMemoryBytes,
      maxPids: policy.maxPids,
    },
    'docker policy proxy listening',
  );
});

const shutdown = () => {
  server.close();
  setTimeout(() => process.exit(0), 5_000).unref();
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

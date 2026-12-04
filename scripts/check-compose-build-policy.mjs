#!/usr/bin/env node
// Fails when a compose service builds from this repo but could still
// pull its image from a registry instead. A service with both `build:`
// and `image:` and no `pull_policy: build` makes `docker compose up`
// pull a registry image of that name when one exists, and only build
// when the pull fails.
//
// Usage: node scripts/check-compose-build-policy.mjs [compose files...]
// Default: the local trial and dev compose files. docker-compose.prod.yml
// is left out on purpose: it pulls ghcr.io/mergecrew/* by tag.
import { execFileSync } from 'node:child_process';

const files = process.argv.slice(2);
if (files.length === 0) files.push('docker-compose.full.yml', 'docker-compose.yml');

let failed = false;
for (const file of files) {
  const raw = execFileSync('docker', ['compose', '-f', file, 'config', '--format', 'json'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const services = JSON.parse(raw).services ?? {};
  for (const [name, svc] of Object.entries(services)) {
    if (!svc.build) continue;
    if (svc.pull_policy !== 'build') {
      console.error(
        `ERROR: ${file}: service '${name}' has build: but pull_policy is '${svc.pull_policy ?? '(unset)'}'. Set pull_policy: build.`,
      );
      failed = true;
    }
  }
}

if (failed) process.exit(1);
console.log(`compose build policy: OK (${files.join(', ')})`);

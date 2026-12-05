import { describe, expect, it } from 'vitest';
import { stackRegistryHosts } from '../src/stock/registry-hosts.js';

describe('stackRegistryHosts', () => {
  it.each([
    ['node', 'npm', ['registry.npmjs.org']],
    ['node', 'pnpm', ['registry.npmjs.org']],
    ['node', 'yarn', ['registry.npmjs.org', 'registry.yarnpkg.com', 'repo.yarnpkg.com']],
    ['python', 'uv', ['pypi.org', 'files.pythonhosted.org']],
    ['go', 'go', ['proxy.golang.org', 'sum.golang.org']],
    ['rust', 'cargo', ['index.crates.io', 'static.crates.io']],
    ['ruby', 'bundler', ['rubygems.org', 'index.rubygems.org']],
    [
      'java',
      'maven',
      ['repo.maven.apache.org', 'repo1.maven.org', 'plugins.gradle.org', 'services.gradle.org'],
    ],
    [
      'java',
      'gradle',
      [
        'repo.maven.apache.org',
        'repo1.maven.org',
        'plugins.gradle.org',
        'services.gradle.org',
        'downloads.gradle.org',
      ],
    ],
    ['php', 'composer', ['repo.packagist.org']],
    ['dotnet', 'dotnet', ['api.nuget.org']],
    ['unknown', 'none', []],
  ] as const)('%s / %s', (language, packageManager, hosts) => {
    expect(stackRegistryHosts({ language, packageManager })).toEqual(hosts);
  });

  it('no stack, no hosts', () => {
    expect(stackRegistryHosts(null)).toEqual([]);
  });
});

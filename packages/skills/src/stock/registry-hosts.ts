import type { Language, PackageManager, ProjectStack } from './detect-stack.js';

/**
 * Package registries a build sandbox may reach by default, per detected
 * stack (`runner.egress.registries`, default true). The runner adds them
 * to the project's `runner.egress.allow` when the egress proxy is
 * configured, so `build.run_install` works without any project setup.
 *
 * Only the canonical public registries: a project that installs from
 * elsewhere (a private registry, GitHub tarballs, a CDN for browser
 * binaries) lists those hosts in `runner.egress.allow`.
 */
const BY_LANGUAGE: Partial<Record<Language, readonly string[]>> = {
  node: ['registry.npmjs.org'],
  python: ['pypi.org', 'files.pythonhosted.org'],
  go: ['proxy.golang.org', 'sum.golang.org'],
  rust: ['index.crates.io', 'static.crates.io'],
  ruby: ['rubygems.org', 'index.rubygems.org'],
  java: ['repo.maven.apache.org', 'repo1.maven.org', 'plugins.gradle.org', 'services.gradle.org'],
  php: ['repo.packagist.org'],
  dotnet: ['api.nuget.org'],
};

/** Extra hosts for one package manager on top of its language's. */
const BY_PACKAGE_MANAGER: Partial<Record<PackageManager, readonly string[]>> = {
  // Yarn classic resolves through its own registry mirror; Yarn Berry
  // (via Corepack) downloads itself from repo.yarnpkg.com.
  yarn: ['registry.yarnpkg.com', 'repo.yarnpkg.com'],
  // The Gradle wrapper downloads the distribution via a redirect.
  gradle: ['downloads.gradle.org'],
};

export function stackRegistryHosts(
  stack: Pick<ProjectStack, 'language' | 'packageManager'> | null | undefined,
): string[] {
  if (!stack) return [];
  return [
    ...(BY_LANGUAGE[stack.language] ?? []),
    ...(BY_PACKAGE_MANAGER[stack.packageManager] ?? []),
  ];
}

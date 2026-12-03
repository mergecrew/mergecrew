import { describe, expect, it } from 'vitest';
import { imageVariantError } from '../src/image-variant.js';

describe('imageVariantError', () => {
  it('allows every sandbox mode on the full image (no marker)', () => {
    for (const RUNNER_SANDBOX of [undefined, '', 'process', 'docker', 'kubernetes', 'fargate']) {
      expect(imageVariantError({ RUNNER_SANDBOX })).toBeNull();
    }
  });

  it('refuses process mode on the slim image, explicit or default', () => {
    for (const RUNNER_SANDBOX of [undefined, '', '  ', 'process', 'PROCESS']) {
      const err = imageVariantError({ MERGECREW_RUNNER_IMAGE_VARIANT: 'slim', RUNNER_SANDBOX });
      expect(err).toMatch(/slim runner image/);
      expect(err).toMatch(/RUNNER_SANDBOX=docker/);
    }
    expect(imageVariantError({ MERGECREW_RUNNER_IMAGE_VARIANT: 'slim' })).toMatch(
      /RUNNER_SANDBOX=process \(default\)/,
    );
  });

  it('allows container sandbox drivers on the slim image', () => {
    for (const RUNNER_SANDBOX of ['docker', 'Docker', 'kubernetes', 'k8s', 'fargate']) {
      expect(imageVariantError({ MERGECREW_RUNNER_IMAGE_VARIANT: 'slim', RUNNER_SANDBOX })).toBeNull();
    }
  });

  it('ignores unknown variant values', () => {
    expect(imageVariantError({ MERGECREW_RUNNER_IMAGE_VARIANT: 'full', RUNNER_SANDBOX: 'process' })).toBeNull();
  });
});

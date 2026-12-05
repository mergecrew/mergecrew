'use client';

import { type ReactElement } from 'react';
import { GitHubActionsForm, githubActionsDefaultConfig } from './github-actions';
import { VercelForm, vercelDefaultConfig } from './vercel';
import { NetlifyForm, netlifyDefaultConfig } from './netlify';
import { RenderForm, renderDefaultConfig } from './render';
import { AwsDirectForm, awsDirectDefaultConfig } from './aws-direct';
import { ExternalCiForm, externalCiDefaultConfig } from './external-ci';
import type { AdapterFormProps } from './shared';
import type { AdapterId } from '@/lib/deploy-targets';

export { ADAPTERS, type AdapterId } from '@/lib/deploy-targets';

const FORMS: Record<AdapterId, (props: AdapterFormProps) => ReactElement> = {
  'external-ci': ExternalCiForm,
  'github-actions': GitHubActionsForm,
  vercel: VercelForm,
  netlify: NetlifyForm,
  render: RenderForm,
  'aws-direct': AwsDirectForm,
};

const DEFAULTS: Record<AdapterId, () => Record<string, unknown>> = {
  'external-ci': externalCiDefaultConfig,
  'github-actions': githubActionsDefaultConfig,
  vercel: vercelDefaultConfig,
  netlify: netlifyDefaultConfig,
  render: renderDefaultConfig,
  'aws-direct': awsDirectDefaultConfig,
};

export function DeployTargetFormFor({
  adapterId,
  ...rest
}: AdapterFormProps & { adapterId: AdapterId }) {
  const Form = FORMS[adapterId];
  return <Form {...rest} />;
}

export function defaultConfigFor(adapterId: AdapterId): Record<string, unknown> {
  return DEFAULTS[adapterId]();
}

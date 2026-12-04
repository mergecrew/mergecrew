'use client';

import { useParams } from 'next/navigation';
import { ErrorView, type ErrorPageProps } from '@/components/error-view';

/** Error boundary for org and project pages: back goes to the org dashboard. */
export default function OrgError(props: ErrorPageProps) {
  const params = useParams<{ slug?: string }>();
  const slug = typeof params?.slug === 'string' ? params.slug : null;
  return (
    <div className="min-h-screen bg-bg">
      <ErrorView
        {...props}
        backHref={slug ? `/orgs/${encodeURIComponent(slug)}` : '/'}
        backLabel="Back to the org dashboard"
      />
    </div>
  );
}

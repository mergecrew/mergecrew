'use client';

import { ErrorView, type ErrorPageProps } from '@/components/error-view';

/** Error boundary for every route without a closer one. */
export default function AppError(props: ErrorPageProps) {
  return (
    <div className="min-h-screen bg-bg">
      <ErrorView {...props} backHref="/" backLabel="Back to the dashboard" />
    </div>
  );
}

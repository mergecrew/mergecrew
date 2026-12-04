'use client';

import './globals.css';
import { ErrorView, type ErrorPageProps } from '@/components/error-view';

/**
 * Last-resort boundary for errors in the root layout itself. It replaces
 * the root layout, so it renders its own <html> and <body>.
 */
export default function GlobalError(props: ErrorPageProps) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-bg antialiased">
        <ErrorView {...props} backHref="/" backLabel="Back to the dashboard" />
      </body>
    </html>
  );
}

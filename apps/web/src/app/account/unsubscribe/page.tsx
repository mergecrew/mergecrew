import type { ReactNode } from 'react';
import { redirect } from 'next/navigation';
import { Button, Card, PageHead } from '@/components/ui';

/**
 * Digest unsubscribe. Opening the link only shows a confirm button; the
 * unsubscribe itself is a POST (server action), so mail scanners and link
 * prefetchers that GET the URL never unsubscribe anyone.
 */

interface UnsubscribeResult {
  unsubscribed: true;
  email: string;
}

async function callUnsubscribe(token: string): Promise<UnsubscribeResult | { error: string }> {
  const apiBase = process.env.API_BASE_URL ?? 'http://localhost:4000';
  try {
    const r = await fetch(
      `${apiBase}/v1/notifications/unsubscribe?token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
      },
    );
    if (!r.ok) {
      const body = await r.json().catch(() => null);
      const msg =
        (body as { message?: string } | null)?.message ?? `unsubscribe failed (${r.status})`;
      return { error: msg };
    }
    return (await r.json()) as UnsubscribeResult;
  } catch (e) {
    return { error: (e as Error)?.message ?? 'unsubscribe failed' };
  }
}

async function unsubscribeAction(formData: FormData) {
  'use server';
  const token = String(formData.get('token') ?? '');
  const result = token ? await callUnsubscribe(token) : { error: 'missing token' };
  if ('unsubscribed' in result) redirect('/account/unsubscribe?status=done');
  redirect(
    `/account/unsubscribe?status=failed&reason=${encodeURIComponent(result.error.slice(0, 200))}`,
  );
}

const linkClass = 'text-accent underline-offset-[3px] hover:underline';

export default async function UnsubscribePage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string; status?: string; reason?: string }>;
}) {
  const sp = await searchParams;
  const token = sp.token ?? '';

  let body: ReactNode;
  if (sp.status === 'done') {
    body = (
      <>
        <p className="m-0 text-[14px] text-ink">
          You will no longer receive daily digest emails from mergecrew.
        </p>
        <p className="mt-3 m-0 text-[12.5px] text-muted">
          Change your mind?{' '}
          <a href="/account#notifications" className={linkClass}>
            Re-enable from your account page →
          </a>
        </p>
      </>
    );
  } else if (sp.status === 'failed' || !token) {
    body = (
      <>
        <p className="m-0 text-[14px] text-energy-deep">
          Unsubscribe failed: <span className="font-mono">{sp.reason ?? 'missing token'}</span>
        </p>
        <p className="mt-3 m-0 text-[12.5px] text-muted">
          The link may have expired (tokens last 90 days). Sign in and turn the digest off from your{' '}
          <a href="/account#notifications" className={linkClass}>
            account notifications page
          </a>
          .
        </p>
      </>
    );
  } else {
    body = (
      <form action={unsubscribeAction}>
        <input type="hidden" name="token" value={token} />
        <p className="m-0 text-[14px] text-ink">
          Stop receiving daily digest emails from mergecrew?
        </p>
        <div className="mt-4">
          <Button type="submit" variant="primary">
            Unsubscribe
          </Button>
        </div>
      </form>
    );
  }

  return (
    <main className="mx-auto max-w-[640px] px-4 py-10 sm:px-9">
      <PageHead
        crumb={[{ label: 'Account', href: '/account' }, { label: 'Unsubscribe' }]}
        title="Unsubscribe"
      />
      <Card className="p-6">{body}</Card>
    </main>
  );
}

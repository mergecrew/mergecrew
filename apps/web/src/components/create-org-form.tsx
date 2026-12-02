'use client';

import { useState, useTransition } from 'react';
import { Button } from './ui';
import { slugify } from '@/lib/slugify';

/**
 * Shared create-org form (#412-style flow). Used on `/` (zero-orgs
 * branch) and `/orgs/new`. Auto-derives the slug from the org name
 * live as the user types, but stops auto-deriving the moment the
 * user touches the slug input — matches GitHub/Vercel/Linear's "I
 * intended this slug" pattern so a typed slug can't get clobbered
 * by a later name edit.
 */
export function CreateOrgForm({
  action,
  submitLabel = 'Create organization',
}: {
  action: (formData: FormData) => Promise<void>;
  submitLabel?: string;
}) {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [pending, startTransition] = useTransition();

  return (
    <form
      action={(fd) => startTransition(() => action(fd))}
      className="space-y-4"
    >
      <label className="block text-sm">
        <span className="text-ink-2">Organization name</span>
        <input
          name="name"
          required
          autoFocus
          value={name}
          onChange={(e) => {
            const v = e.target.value;
            setName(v);
            if (!slugTouched) setSlug(slugify(v));
          }}
          placeholder="Acme Co."
          className="mt-1 block w-full rounded border px-3 py-2 bg-transparent"
        />
      </label>
      <label className="block text-sm">
        <span className="text-ink-2">Slug</span>
        <input
          name="slug"
          required
          value={slug}
          onChange={(e) => {
            setSlug(slugify(e.target.value));
            setSlugTouched(true);
          }}
          className="mt-1 block w-full rounded border px-3 py-2 bg-transparent font-mono"
        />
        <p className="mt-1 text-xs text-muted">
          Used in URLs: <code className="font-mono">/orgs/{slug || 'your-slug'}</code>. Edit to override.
        </p>
      </label>
      <label className="flex items-start gap-3 text-sm">
        <input
          type="checkbox"
          name="includeDemo"
          value="1"
          defaultChecked={false}
          aria-describedby="include-demo-hint"
          className="mt-[3px] h-4 w-4 shrink-0 accent-accent"
        />
        <span>
          <span className="text-ink">Include a demo project to explore</span>
          <span id="include-demo-hint" className="mt-0.5 block text-xs text-muted">
            A read-only sample with a finished run you can click through. You can add it later
            from the projects page.
          </span>
        </span>
      </label>
      <div className="flex justify-end">
        <Button
          variant="primary"
          type="submit"
          disabled={pending || !name.trim() || !slug.trim()}
        >
          {pending ? 'Creating…' : submitLabel}
        </Button>
      </div>
    </form>
  );
}

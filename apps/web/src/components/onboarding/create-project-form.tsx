'use client';

import { useState, useTransition } from 'react';
import { Button } from '@/components/ui';
import { FormError } from '@/components/form-error';
import { slugify, slugifyDraft, slugProblem } from '@/lib/slugify';
import type { ActionResult } from '@/lib/action-result';

/**
 * Inline create-first-project form for the wizard (#455). Mirrors
 * `CreateOrgForm`: auto-derives a slug from the name as the user types,
 * stops auto-deriving the moment the user touches the slug field
 * (the GitHub / Vercel / Linear "I intended this slug" pattern), so a
 * typed slug can't get clobbered by a later name edit. The slug field
 * keeps a trailing dash while typing and is normalized on blur and submit.
 *
 * Submits to a server-action prop. The wizard's action POSTs to
 * `/v1/orgs/{slug}/projects` and `revalidatePath`s the wizard route so
 * the active step advances inline — no `redirect()` here, unlike the
 * shared `/projects/new` page. A failure (taken or reserved slug) comes
 * back as `{ ok: false, error }` and shows under the form.
 */
export function CreateProjectForm({
  orgSlug,
  action,
  submitLabel = 'Create project',
  returnTo,
}: {
  orgSlug: string;
  action: (formData: FormData) => Promise<ActionResult>;
  submitLabel?: string;
  /** Validated wizard return path; posted so the action can redirect back. */
  returnTo?: string | null;
}) {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const finalSlug = slugify(slug);
  const slugIssue = slug ? slugProblem('project', finalSlug) : null;
  const canSubmit = name.trim().length > 0 && finalSlug.length > 0 && !slugIssue;
  const inputClass =
    'mt-1 w-full border border-hair bg-paper-2 px-2 py-1 text-ink outline-hidden focus:border-accent';

  return (
    <form
      action={(fd) => {
        fd.set('slug', finalSlug);
        setSlug(finalSlug);
        setError(null);
        startTransition(async () => {
          const r = await action(fd);
          if (r && !r.ok) setError(r.error);
        });
      }}
      className="space-y-3 border border-hair bg-paper p-3 text-sm"
    >
      <input type="hidden" name="orgSlug" value={orgSlug} />
      {returnTo && <input type="hidden" name="returnTo" value={returnTo} />}
      <label className="block">
        <span className="text-ink-2">Project name</span>
        <input
          name="name"
          required
          autoFocus
          value={name}
          onChange={(e) => {
            const v = e.target.value;
            setName(v);
            setError(null);
            if (!slugTouched) setSlug(slugify(v));
          }}
          placeholder="Acme Billing"
          className={inputClass}
        />
      </label>
      <label className="block">
        <span className="text-ink-2">Slug</span>
        <input
          name="slug"
          required
          value={slug}
          onChange={(e) => {
            setSlugTouched(true);
            setError(null);
            setSlug(slugifyDraft(e.target.value));
          }}
          onBlur={() => setSlug(finalSlug)}
          placeholder="acme-billing"
          aria-invalid={slugIssue ? true : undefined}
          aria-describedby="project-slug-hint"
          className={`${inputClass} font-mono`}
        />
        <span
          id="project-slug-hint"
          className={`mt-1 block text-xs ${slugIssue ? 'text-energy-deep' : 'text-muted'}`}
        >
          {slugIssue ?? 'Used in URLs; lowercase letters, numbers, and dashes only.'}
        </span>
      </label>
      <FormError message={error} />
      <Button variant="primary" type="submit" disabled={pending || !canSubmit}>
        {pending ? 'Creating…' : submitLabel}
      </Button>
    </form>
  );
}

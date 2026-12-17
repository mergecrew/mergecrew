import type { Notice } from '@/lib/repo-connection';

/**
 * The setup wizard's banner when this stack can't do real work (demo
 * mode, or no GitHub App). The copy comes from `realWorkNotice`.
 */
export function RealWorkNotice({ notice }: { notice: Notice }) {
  return (
    <div role="status" className="mb-6 border border-energy bg-energy-soft p-4">
      <div className="text-[13.5px] font-medium text-energy-deep">{notice.title}</div>
      {notice.body.map((line) => (
        <p key={line} className="mt-1 text-[12.5px] text-energy-deep/80">
          {line}
        </p>
      ))}
      <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12.5px]">
        {notice.links.map((l) => (
          <a
            key={l.href}
            href={l.href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-energy-deep underline underline-offset-[3px]"
          >
            {l.label} →
          </a>
        ))}
      </p>
    </div>
  );
}

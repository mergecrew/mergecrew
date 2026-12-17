import type { ReactNode } from 'react';
import { parseMarkdownLite, type MdInline } from '@/lib/changeset-view';

function Inline({ parts }: { parts: MdInline[] }) {
  return (
    <>
      {parts.map((p, i) =>
        p.kind === 'code' ? (
          <code
            key={i}
            className="wrap-break-word bg-paper-2 px-[4px] py-px font-mono text-[0.92em] text-ink"
          >
            {p.text}
          </code>
        ) : p.kind === 'strong' ? (
          <strong key={i} className="font-semibold text-ink">
            {p.text}
          </strong>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </>
  );
}

/**
 * Renders an agent's plan or report: headings, nested bullets, code
 * blocks and paragraphs. Text only (no HTML), so stored agent output
 * can't inject markup.
 */
export function MarkdownLite({ text, className }: { text: string; className?: string }) {
  const blocks = parseMarkdownLite(text);
  const out: ReactNode[] = blocks.map((b, i) => {
    switch (b.kind) {
      case 'heading':
        return (
          <p
            key={i}
            className={`mb-1 mt-4 font-medium text-ink first:mt-0 ${b.level <= 1 ? 'text-[15px]' : 'text-[14px]'}`}
          >
            <Inline parts={b.inline} />
          </p>
        );
      case 'item':
        return (
          <div key={i} className="flex gap-2" style={{ paddingLeft: `${b.depth * 18}px` }}>
            <span aria-hidden className="select-none text-muted">
              {b.ordered ? '›' : '•'}
            </span>
            <span className="min-w-0">
              <Inline parts={b.inline} />
            </span>
          </div>
        );
      case 'code':
        return (
          <pre
            key={i}
            className="my-2 overflow-x-auto border border-hair bg-paper-2 p-3 font-mono text-[12px] leading-normal text-ink"
          >
            {b.text}
          </pre>
        );
      default:
        return (
          <p key={i} className="my-2 first:mt-0">
            <Inline parts={b.inline} />
          </p>
        );
    }
  });
  return (
    <div className={`wrap-break-word text-[13.5px] leading-[1.6] text-ink-2 ${className ?? ''}`}>
      {out}
    </div>
  );
}

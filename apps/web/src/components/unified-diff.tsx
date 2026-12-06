import { classifyUnifiedDiff, DIFF_LINE_TONE } from '../lib/diff-lines';

/**
 * Read-only render of raw unified-diff text with add/remove/hunk colours.
 * One plain element per line; long lines scroll horizontally and each
 * row's background spans the widest line.
 */
export function UnifiedDiffText({ text, className = '' }: { text: string; className?: string }) {
  const lines = classifyUnifiedDiff(text);
  return (
    <div className={`overflow-auto bg-paper-2 font-mono text-[11px] ${className}`}>
      <div className="w-max min-w-full py-1">
        {lines.map((l, i) => (
          <div
            key={i}
            data-kind={l.kind}
            className={`whitespace-pre px-2 ${DIFF_LINE_TONE[l.kind].row}`}
          >
            {l.text || ' '}
          </div>
        ))}
      </div>
    </div>
  );
}

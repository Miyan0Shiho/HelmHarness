import { clsx } from 'clsx';

/**
 * Unified line-level Diff renderer with crisp red/green semantic tints.
 * Shared across ToolTimeline, ApprovalBar, and CheckpointsTab.
 */
export function DiffView({
  diff,
  maxHeight = 'max-h-56',
  className,
}: {
  readonly diff: string;
  readonly maxHeight?: string;
  readonly className?: string;
}) {
  const lines = diff.replace(/\r\n/g, '\n').split('\n');
  // Trim single trailing empty line produced by trailing newline
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  return (
    <div
      className={clsx(
        'overflow-auto font-mono text-[12px] leading-[1.6] bg-[var(--hh-code-bg)]',
        maxHeight,
        className,
      )}
    >
      <div className="min-w-max py-1.5">
        {lines.map((line, idx) => {
          const isHunk = line.startsWith('@@');
          const isMeta =
            line.startsWith('+++') ||
            line.startsWith('---') ||
            line.startsWith('diff --git') ||
            line.startsWith('index ') ||
            line.startsWith('*** ');
          const isAdd = !isMeta && line.startsWith('+');
          const isDel = !isMeta && line.startsWith('-');

          return (
            <div
              key={idx}
              className={clsx(
                'px-3 whitespace-pre',
                isAdd && 'bg-[var(--hh-diff-add-bg)] text-[var(--hh-diff-add-text)]',
                isDel && 'bg-[var(--hh-diff-del-bg)] text-[var(--hh-diff-del-text)]',
                isHunk && 'bg-[var(--hh-diff-hunk-bg)] text-[var(--hh-accent)] py-0.5',
                isMeta && 'text-[var(--hh-text-tertiary)]',
                !isAdd && !isDel && !isHunk && !isMeta && 'text-[var(--hh-text-secondary)]',
              )}
            >
              {line || ' '}
            </div>
          );
        })}
      </div>
    </div>
  );
}

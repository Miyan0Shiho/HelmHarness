import React from 'react';
import {
  Compass,
  ExternalLink,
  FileCode2,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileText,
  Folder,
  Globe,
} from 'lucide-react';
import { clsx } from 'clsx';

const CODE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'java', 'kt',
  'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'rb', 'php', 'swift', 'sh', 'zsh',
  'bash', 'css', 'scss', 'html', 'vue', 'svelte', 'sql', 'tex', 'bib',
]);
const DATA_EXTS = new Set(['json', 'yaml', 'yml', 'toml', 'xml', 'ini', 'env']);
const SHEET_EXTS = new Set(['csv', 'tsv', 'xlsx', 'xls']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico']);

export function fileExtension(path: string): string {
  const clean = path.split(/[?#]/)[0] ?? path;
  const base = clean.split(/[/\\]/).pop() ?? clean;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot + 1).toLowerCase();
}

export function FileTypeIcon({
  path,
  kind = 'file',
  className = 'w-3 h-3',
}: {
  readonly path: string;
  readonly kind?: 'file' | 'dir';
  readonly className?: string;
}) {
  if (kind === 'dir') return <Folder className={className} />;
  const ext = fileExtension(path);
  if (IMAGE_EXTS.has(ext)) return <FileImage className={className} />;
  if (SHEET_EXTS.has(ext)) return <FileSpreadsheet className={className} />;
  if (DATA_EXTS.has(ext)) return <FileJson className={className} />;
  if (CODE_EXTS.has(ext)) return <FileCode2 className={className} />;
  return <FileText className={className} />;
}

/**
 * Compresses a long relative/absolute file path like `src/engine/budget.ts`
 * into a crisp scannable basename (`budget.ts` or `budget.ts:14`),
 * while preserving the full path on tooltip hover.
 */
export function compressFileLabel(relPath: string, line?: number | null): string {
  const cleaned = relPath.replace(/^@/, '').replace(/^\.\//, '').replace(/\/+$/, '');
  const parts = cleaned.split('/').filter(Boolean);
  const base = parts.at(-1) || cleaned;
  // For index files or SKILL.md, keep 1 parent segment so it stays unambiguous
  const label =
    parts.length >= 2 && /^(index\.[a-z]+|SKILL\.md|README\.md|mod\.rs|__init__\.py)$/i.test(base)
      ? `${parts[parts.length - 2]}/${base}`
      : base;
  return line && line > 0 ? `${label}:${line}` : label;
}

/**
 * Compresses a long URL like `https://docs.python.org/3/library/asyncio.html#coroutines`
 * into `docs.python.org/…/asyncio.html` (or just `docs.python.org`).
 */
export function compressUrlLabel(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, '');
    const segs = u.pathname.split('/').filter(Boolean);
    if (segs.length === 0) return host;
    const last = segs.at(-1)!;
    if (segs.length === 1 && last.length <= 20) return `${host}/${last}`;
    const shortLast = last.length > 22 ? `${last.slice(0, 19)}…` : last;
    return `${host}/…/${shortLast}`;
  } catch {
    return rawUrl.length > 36 ? `${rawUrl.slice(0, 33)}…` : rawUrl;
  }
}

export function FileRefChip({
  relPath,
  line,
  displayLabel,
  onClick,
  className,
}: {
  readonly relPath: string;
  readonly line?: number | null;
  readonly displayLabel?: string;
  readonly onClick?: () => void;
  readonly className?: string;
}) {
  const label = displayLabel ?? compressFileLabel(relPath, line);
  const tooltip = line && line > 0 ? `${relPath}:${line} · 点击在工作区打开` : `${relPath} · 点击在工作区打开`;
  const cls = clsx(
    'inline-flex items-center gap-1 align-baseline px-1.5 py-[1px] mx-[1px] rounded-[5px]',
    'text-[0.88em] font-mono leading-[1.35] text-[var(--hh-link)] bg-[var(--hh-link-bg)]',
    onClick && 'hover:bg-[var(--hh-link-bg-hover)] hover:text-[var(--hh-link-hover)] cursor-pointer transition-colors',
    className,
  );

  if (!onClick) {
    return (
      <span className={cls} title={relPath} data-file-ref={relPath}>
        <FileTypeIcon path={relPath} className="w-3 h-3 shrink-0 opacity-85" />
        <span className="truncate max-w-[260px]">{label}</span>
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      title={tooltip}
      data-file-ref={relPath}
      data-file-ref-line={line ?? undefined}
      className={cls}
    >
      <FileTypeIcon path={relPath} className="w-3 h-3 shrink-0 opacity-85" />
      <span className="truncate max-w-[260px]">{label}</span>
    </button>
  );
}

export function SkillRefChip({
  skillName,
  onClick,
  className,
}: {
  readonly skillName: string;
  readonly onClick?: () => void;
  readonly className?: string;
}) {
  const cls = clsx(
    'inline-flex items-center gap-1 align-baseline px-1.5 py-[1px] mx-[1px] rounded-[5px]',
    'text-[0.88em] font-medium leading-[1.35] text-[var(--hh-link)] bg-[var(--hh-link-bg)]',
    onClick && 'hover:bg-[var(--hh-link-bg-hover)] hover:text-[var(--hh-link-hover)] cursor-pointer transition-colors',
    className,
  );

  if (!onClick) {
    return (
      <span className={cls} title={`技能 · ${skillName}`} data-skill-ref={skillName}>
        <Compass className="w-3 h-3 shrink-0 opacity-85" />
        <span>{skillName}</span>
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      title={`技能 · ${skillName} · 点击查看扩展中心`}
      data-skill-ref={skillName}
      className={cls}
    >
      <Compass className="w-3 h-3 shrink-0 opacity-85" />
      <span>{skillName}</span>
    </button>
  );
}

export function UrlRefChip({
  href,
  children,
  className,
}: {
  readonly href: string;
  readonly children?: React.ReactNode;
  readonly className?: string;
}) {
  const rawText = typeof children === 'string' ? children.trim() : '';
  const isRawUrlText = rawText !== '' && /^https?:\/\//i.test(rawText);
  const label = isRawUrlText ? compressUrlLabel(rawText) : children;

  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      title={href}
      data-url-ref={href}
      className={clsx(
        'inline-flex items-center gap-1 align-baseline px-1.5 py-[1px] mx-[1px] rounded-[5px]',
        'text-[0.92em] leading-[1.35] text-[var(--hh-link)] bg-[var(--hh-link-bg)]',
        'hover:bg-[var(--hh-link-bg-hover)] hover:text-[var(--hh-link-hover)] !no-underline transition-colors',
        className,
      )}
    >
      {isRawUrlText && <Globe className="w-3 h-3 shrink-0 opacity-80" />}
      <span className="truncate max-w-[320px]">{label}</span>
      <ExternalLink className="w-2.5 h-2.5 shrink-0 opacity-70" />
    </a>
  );
}

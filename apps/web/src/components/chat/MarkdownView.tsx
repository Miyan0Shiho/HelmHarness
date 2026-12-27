import React, { useEffect, useRef, useState } from 'react';
import type { Options as MarkdownOptions } from 'react-markdown';
import { Check, Copy, WrapText } from 'lucide-react';
import { clsx } from 'clsx';
import { useUiStore } from '../../stores/ui-store.ts';
import { FileRefChip, SkillRefChip, UrlRefChip } from '../ui/InlineRefChip.tsx';

import type { HighlighterCore } from 'shiki/core';

const LANG_ALIASES: Readonly<Record<string, string>> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  sh: 'bash',
  zsh: 'bash',
  shell: 'bash',
  yml: 'yaml',
  md: 'markdown',
  mdx: 'markdown',
  rs: 'rust',
  'c++': 'cpp',
  cc: 'cpp',
  hpp: 'cpp',
  tex: 'latex',
  htm: 'html',
  svg: 'xml',
  jsonc: 'json',
};

const LANG_LOADERS: Readonly<Record<string, () => Promise<unknown>>> = {
  typescript: () => import('shiki/langs/typescript.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  bash: () => import('shiki/langs/bash.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  scss: () => import('shiki/langs/scss.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  swift: () => import('shiki/langs/swift.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  latex: () => import('shiki/langs/latex.mjs'),
  dockerfile: () => import('shiki/langs/dockerfile.mjs'),
};

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLangs = new Set<string>();

function getHighlighter(): Promise<HighlighterCore> {
  highlighterPromise ??= Promise.all([
    import('shiki/core'),
    import('shiki/engine/javascript'),
    import('shiki/themes/github-light-default.mjs'),
    import('shiki/themes/github-dark-default.mjs'),
  ]).then(([{ createHighlighterCore }, { createJavaScriptRegexEngine }, light, dark]) =>
    createHighlighterCore({
      themes: [light.default, dark.default],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    }),
  );
  return highlighterPromise;
}

async function highlightCode(code: string, rawLang: string, theme: 'light' | 'dark'): Promise<string | null> {
  const canonical = LANG_ALIASES[rawLang] ?? rawLang;
  const loader = LANG_LOADERS[canonical];
  if (!loader) return null;
  const hl = await getHighlighter();
  if (!loadedLangs.has(canonical)) {
    const mod = await loader() as { default: Parameters<HighlighterCore['loadLanguage']>[0] };
    await hl.loadLanguage(mod.default);
    loadedLangs.add(canonical);
  }
  return hl.codeToHtml(code, {
    lang: canonical,
    theme: theme === 'dark' ? 'github-dark-default' : 'github-light-default',
  });
}

const RECOGNIZED_FILE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'java', 'kt',
  'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'rb', 'php', 'swift', 'sh', 'zsh',
  'bash', 'css', 'scss', 'html', 'vue', 'svelte', 'sql', 'tex', 'bib',
  'md', 'mdx', 'txt', 'log', 'csv', 'tsv', 'json', 'yaml', 'yml', 'toml',
  'xml', 'ini', 'env', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'pdf',
  'docx', 'pptx', 'xlsx', 'lock', 'dockerfile',
]);

const CODE_IDENTIFIER_PREFIXES = new Set([
  'math', 'console', 'process', 'window', 'document', 'json', 'object',
  'array', 'number', 'string', 'boolean', 'promise', 'error', 'date',
  'reflect', 'symbol', 'global', 'globalthis', 'navigator', 'location',
  'history', 'localstorage', 'sessionstorage', 'react', 'node', 'fs',
  'path', 'url', 'http', 'https', 'crypto', 'buffer', 'stream', 'events',
  'tools', 'cfg', 'config', 'req', 'res', 'ctx', 'err', 'msg', 'state',
  'prev', 'next', 'item', 'entry', 'file', 'view', 'app', 'store',
]);

export type ParsedInlineRef =
  | { readonly kind: 'skill'; readonly skillName: string }
  | { readonly kind: 'file'; readonly relPath: string; readonly line: number | null };

/**
 * Conservatively identifies workspace file paths and skill references inside inline code
 * so verbose paths like `src/engine/budget.ts:14` or `.agents/skills/code-audit/SKILL.md`
 * compress cleanly into clickable precision-blue chips without false positives on code symbols.
 */
export function parseInlineRef(
  raw: string,
  knownSkills?: ReadonlySet<string>,
): ParsedInlineRef | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 240) return null;
  if (/[\s()[\]{}=><|;&*$`"'?!]/.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return null;

  // 1. Explicit skill path or `/skill:<name>` token
  const explicitSkillToken = /^\/skill:([a-zA-Z0-9_-]+)$/i.exec(trimmed);
  if (explicitSkillToken) {
    return { kind: 'skill', skillName: explicitSkillToken[1]! };
  }
  const skillPathMatch = /^\.?\/?\.agents?\/skills\/([a-zA-Z0-9_-]+)(?:\/SKILL\.md)?\/?$/i.exec(trimmed);
  if (skillPathMatch) {
    return { kind: 'skill', skillName: skillPathMatch[1]! };
  }

  // 2. Explicit `/skill-name` or exact known skill name
  if (knownSkills && knownSkills.size > 0) {
    const slashSkill = trimmed.startsWith('/') ? trimmed.slice(1) : trimmed;
    if (knownSkills.has(slashSkill)) {
      return { kind: 'skill', skillName: slashSkill };
    }
  }

  // 3. Parse optional `:line` / `:line-end` / `#L12` suffix
  let pathPart = trimmed.replace(/^@/, '');
  let line: number | null = null;
  const lineSuffix = /(?::(\d+)(?:-\d+)?|#L(\d+)(?:-L?\d+)?)$/.exec(pathPart);
  if (lineSuffix) {
    line = Number(lineSuffix[1] ?? lineSuffix[2]);
    pathPart = pathPart.slice(0, lineSuffix.index);
  }
  pathPart = pathPart.replace(/^\.\//, '');
  if (!pathPart || pathPart.startsWith('/') || pathPart.includes('..')) return null;

  // Reject version numbers like `v0.4.0` or `1.2.3`
  if (/^v?\d+\.\d+/.test(pathPart)) return null;

  const base = pathPart.split('/').pop() ?? pathPart;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) {
    // Allow well-known extensionless workspace files if explicitly named
    if (/^(Dockerfile|Makefile|LICENSE)$/i.test(base)) {
      return { kind: 'file', relPath: pathPart, line };
    }
    return null;
  }

  const stem = base.slice(0, dot).toLowerCase();
  const ext = base.slice(dot + 1).toLowerCase();
  if (!RECOGNIZED_FILE_EXTS.has(ext)) return null;

  // If there's no `/` separator, reject JS/TS object property patterns like `Math.min` or `ctx.md`
  if (!pathPart.includes('/') && CODE_IDENTIFIER_PREFIXES.has(stem)) {
    return null;
  }

  return { kind: 'file', relPath: pathPart, line };
}

export function CodeBlock({
  code,
  language,
  bare = false,
  showLineNumbers = false,
  highlightLine = null,
}: {
  readonly code: string;
  readonly language: string;
  /** Omit outer card frame & header bar (used inside WorkspaceTab single-header preview) */
  readonly bare?: boolean;
  readonly showLineNumbers?: boolean;
  readonly highlightLine?: number | null;
}) {
  const theme = useUiStore(s => s.resolvedTheme);
  const [html, setHtml] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const normalizedLang = (language || 'text').toLowerCase().trim();

  useEffect(() => {
    let cancelled = false;
    if (!code || normalizedLang === 'text' || normalizedLang === 'plaintext') {
      setHtml(null);
      return;
    }
    // Keep previous HTML visible while updating to avoid visual flash during streaming/theme switch
    void highlightCode(code, normalizedLang, theme)
      .then(result => {
        if (!cancelled) setHtml(result);
      })
      .catch(() => {
        if (!cancelled) setHtml(null);
      });
    return () => {
      cancelled = true;
    };
  }, [code, normalizedLang, theme]);

  // Scroll & highlight target line if requested via `file.ts:14` jump
  useEffect(() => {
    if (!highlightLine || highlightLine < 1 || !containerRef.current) return;
    const lines = containerRef.current.querySelectorAll<HTMLElement>('.line, [data-code-line]');
    for (const el of lines) {
      el.style.backgroundColor = '';
      el.style.borderRadius = '';
    }
    const target = lines[highlightLine - 1];
    if (target) {
      target.style.backgroundColor = 'var(--hh-link-bg-hover)';
      target.style.borderRadius = '3px';
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [highlightLine, html, code]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch { /* ignore */ }
  };

  const body = html ? (
    <div
      ref={containerRef}
      className={clsx(
        'hh-shiki',
        wrap && 'hh-shiki-wrap',
        showLineNumbers && 'hh-shiki-numbered',
      )}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  ) : showLineNumbers ? (
    <div ref={containerRef} className={clsx('py-3 font-mono text-[12px] leading-[1.6] overflow-x-auto', wrap && 'whitespace-pre-wrap break-words')}>
      {code.replace(/\r\n/g, '\n').split('\n').map((line, idx) => (
        <div key={idx} data-code-line={idx + 1} className="px-3.5 flex gap-3">
          <span className="w-7 text-right text-[var(--hh-text-tertiary)] opacity-55 select-none shrink-0 tabular-nums">
            {idx + 1}
          </span>
          <span className={clsx('text-[var(--hh-text-primary)]', wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre')}>
            {line || ' '}
          </span>
        </div>
      ))}
    </div>
  ) : (
    <pre
      ref={containerRef as React.RefObject<HTMLPreElement>}
      className={clsx(
        'm-0 p-3.5 overflow-x-auto text-[12px] leading-[1.6] font-mono text-[var(--hh-text-primary)]',
        wrap && 'whitespace-pre-wrap break-words',
      )}
    >
      <code>{code}</code>
    </pre>
  );

  if (bare) {
    return <div className="bg-[var(--hh-bg-canvas)]">{body}</div>;
  }

  return (
    <div className="my-2.5 rounded-[8px] border border-[var(--hh-border)] bg-[var(--hh-code-bg)] overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1.5 bg-[var(--hh-code-header)] border-b border-[var(--hh-border)] text-[11px] text-[var(--hh-text-tertiary)]">
        <span className="font-mono uppercase tracking-wider">{normalizedLang || 'code'}</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setWrap(v => !v)}
            title={wrap ? '取消自动换行' : '自动换行'}
            className={clsx(
              'inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] cursor-pointer transition-colors',
              wrap
                ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)]'
                : 'hover:bg-[var(--hh-bg-hover)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)]',
            )}
          >
            <WrapText className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={() => { void copy(); }}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] hover:bg-[var(--hh-bg-hover)] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] cursor-pointer transition-colors"
          >
            {copied ? <Check className="w-3 h-3 text-[var(--hh-ok)]" /> : <Copy className="w-3 h-3" />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </div>
      {body}
    </div>
  );
}

type MarkdownProps = Pick<MarkdownOptions, 'children' | 'components'>;

function lazyMarkdown(withMath: boolean) {
  return React.lazy(async () => {
    const modules = await Promise.all([
      import('react-markdown'),
      import('remark-gfm'),
      withMath ? import('./markdown-math.ts') : undefined,
    ]).catch(() => null);
    if (!modules) {
      // A lost connection during chunk loading must not hide completed answers.
      return {
        default: ({ children }: MarkdownProps) => (
          <div data-markdown-unavailable>
            <span className="text-[12px] text-[var(--hh-text-tertiary)]">排版组件加载失败，以下为原文</span>
            <div className="whitespace-pre-wrap break-words">{children}</div>
          </div>
        ),
      };
    }
    const [{ default: Markdown }, { default: gfm }, math] = modules;
    return {
      default: (props: MarkdownProps) => (
        <Markdown
          {...props}
          remarkPlugins={math ? [gfm, math.remarkMath] : [gfm]}
          rehypePlugins={math ? [math.rehypeKatex] : []}
        />
      ),
    };
  });
}

const StandardMarkdown = lazyMarkdown(false);
const MathMarkdown = lazyMarkdown(true);

function MarkdownContent(props: MarkdownProps) {
  // remark-math emits math from dollars. rehype-katex also handles math
  // fences, whose language label can contain numeric character references.
  const Renderer = /\$|math|&#/i.test(props.children ?? '') ? MathMarkdown : StandardMarkdown;
  return (
    <React.Suspense fallback={<span className="whitespace-pre-wrap break-words">{props.children}</span>}>
      <Renderer {...props} />
    </React.Suspense>
  );
}

export const MarkdownView = React.memo(function MarkdownView({
  content,
  onOpenFile,
  onOpenSkill,
  knownSkills,
}: {
  readonly content: string;
  readonly onOpenFile?: (relPath: string, line?: number | null) => void;
  readonly onOpenSkill?: (skillName: string) => void;
  readonly knownSkills?: ReadonlySet<string>;
}) {
  return (
    <div className="hh-prose">
      <MarkdownContent
        components={{
          pre({ children }) {
            return <>{children}</>;
          },
          table({ children, ...props }) {
            return (
              <div className="my-3 overflow-x-auto">
                <table {...props}>{children}</table>
              </div>
            );
          },
          code({ className, children, ...props }) {
            const match = /language-([\w-]+)/.exec(className ?? '');
            const text = String(children).replace(/\n$/, '');
            const isBlock = Boolean(match) || text.includes('\n');
            if (!isBlock) {
              if (onOpenFile || onOpenSkill) {
                const ref = parseInlineRef(text, knownSkills);
                if (ref?.kind === 'skill') {
                  return (
                    <SkillRefChip
                      skillName={ref.skillName}
                      onClick={onOpenSkill ? () => onOpenSkill(ref.skillName) : undefined}
                    />
                  );
                }
                if (ref?.kind === 'file' && onOpenFile) {
                  return (
                    <FileRefChip
                      relPath={ref.relPath}
                      line={ref.line}
                      onClick={() => onOpenFile(ref.relPath, ref.line)}
                    />
                  );
                }
              }
              return (
                <code className={className} {...props}>
                  {children}
                </code>
              );
            }
            return <CodeBlock code={text} language={match?.[1] ?? 'text'} />;
          },
          a({ href, children }) {
            if (!href) return <>{children}</>;
            if (/^https?:\/\//i.test(href)) {
              return <UrlRefChip href={href}>{children}</UrlRefChip>;
            }
            // Local workspace link: `[预算模块](src/engine/budget.ts#L14)`
            const ref = parseInlineRef(href, knownSkills);
            if (ref?.kind === 'file' && onOpenFile) {
              const label = typeof children === 'string' && children.trim() ? children.trim() : undefined;
              return (
                <FileRefChip
                  relPath={ref.relPath}
                  line={ref.line}
                  displayLabel={label}
                  onClick={() => onOpenFile(ref.relPath, ref.line)}
                />
              );
            }
            return <UrlRefChip href={href}>{children}</UrlRefChip>;
          },
        }}
      >
        {content}
      </MarkdownContent>
    </div>
  );
});

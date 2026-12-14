import React, { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { Check, Copy, WrapText } from 'lucide-react';
import { clsx } from 'clsx';
import { useUiStore } from '../../stores/ui-store.ts';

type ShikiModule = typeof import('shiki');
let shikiPromise: Promise<ShikiModule> | null = null;
function loadShiki(): Promise<ShikiModule> {
  shikiPromise ??= import('shiki');
  return shikiPromise;
}

export function CodeBlock({
  code,
  language,
  bare = false,
  showLineNumbers = false,
}: {
  readonly code: string;
  readonly language: string;
  /** Omit outer card frame & header bar (used inside WorkspaceTab single-header preview) */
  readonly bare?: boolean;
  readonly showLineNumbers?: boolean;
}) {
  const theme = useUiStore(s => s.resolvedTheme);
  const [html, setHtml] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = useState(false);
  const normalizedLang = (language || 'text').toLowerCase().trim();

  useEffect(() => {
    let cancelled = false;
    setHtml(null);
    if (!code || normalizedLang === 'text' || normalizedLang === 'plaintext') return;
    void loadShiki()
      .then(async shiki => {
        const result = await shiki.codeToHtml(code, {
          lang: normalizedLang,
          theme: theme === 'dark' ? 'github-dark-default' : 'github-light-default',
        });
        if (!cancelled) setHtml(result);
      })
      .catch(() => {
        // Unsupported language gracefully falls back to clean monospace <pre>.
      });
    return () => {
      cancelled = true;
    };
  }, [code, normalizedLang, theme]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch { /* ignore */ }
  };

  const body = html ? (
    <div
      className={clsx(
        'hh-shiki',
        wrap && 'hh-shiki-wrap',
        showLineNumbers && 'hh-shiki-numbered',
      )}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  ) : showLineNumbers ? (
    <div className={clsx('py-3 font-mono text-[12px] leading-[1.6] overflow-x-auto', wrap && 'whitespace-pre-wrap break-words')}>
      {code.replace(/\r\n/g, '\n').split('\n').map((line, idx) => (
        <div key={idx} className="px-3.5 flex gap-3">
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

export const MarkdownView = React.memo(function MarkdownView({ content }: { readonly content: string }) {
  return (
    <div className="hh-prose">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex]}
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
              return (
                <code className={className} {...props}>
                  {children}
                </code>
              );
            }
            return <CodeBlock code={text} language={match?.[1] ?? 'text'} />;
          },
          a({ href, children, ...props }) {
            return (
              <a href={href} target="_blank" rel="noreferrer noopener" {...props}>
                {children}
              </a>
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});

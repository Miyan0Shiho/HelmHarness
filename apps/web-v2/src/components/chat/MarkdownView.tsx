import React, { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { Check, Copy } from 'lucide-react';
import { useUiStore } from '../../stores/ui-store.ts';

type ShikiModule = typeof import('shiki');
let shikiPromise: Promise<ShikiModule> | null = null;
function loadShiki(): Promise<ShikiModule> {
  shikiPromise ??= import('shiki');
  return shikiPromise;
}

export function CodeBlock({ code, language }: { readonly code: string; readonly language: string }) {
  const theme = useUiStore(s => s.resolvedTheme);
  const [html, setHtml] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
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

  return (
    <div className="my-2.5 rounded-[8px] border border-[var(--hh-border)] bg-[var(--hh-code-bg)] overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1 bg-[var(--hh-code-header)] border-b border-[var(--hh-border)] text-[11px] text-[var(--hh-text-tertiary)]">
        <span className="font-mono uppercase tracking-wider">{normalizedLang || 'code'}</span>
        <button
          type="button"
          onClick={() => { void copy(); }}
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] hover:bg-[var(--hh-bg-hover)] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] cursor-pointer"
        >
          {copied ? <Check className="w-3 h-3 text-[var(--hh-ok)]" /> : <Copy className="w-3 h-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      {html ? (
        <div className="hh-shiki" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre className="m-0 p-3.5 overflow-x-auto text-[12.5px] leading-relaxed font-mono text-[var(--hh-text-primary)]">
          <code>{code}</code>
        </pre>
      )}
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

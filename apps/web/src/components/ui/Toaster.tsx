import { CheckCircle2, AlertCircle, X } from 'lucide-react';
import { useToastStore } from '../../stores/toast-store.ts';
import { HelmMark } from './primitives.tsx';

export function Toaster() {
  const items = useToastStore(s => s.items);
  const dismiss = useToastStore(s => s.dismiss);

  if (items.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="fixed bottom-4 right-4 z-[60] flex flex-col gap-2 pointer-events-none max-w-[340px]"
    >
      {items.map(item => (
        <div
          key={item.id}
          role={item.tone === 'error' ? 'alert' : 'status'}
          data-toast={item.tone}
          className="pointer-events-auto flex items-center gap-2.5 pl-3 pr-2.5 py-2.5 rounded-[8px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-elevated)] text-[12px] text-[var(--hh-text-primary)] shadow-[var(--hh-shadow-md)] hh-animate-in"
        >
          {item.tone === 'success' ? (
            <CheckCircle2 className="w-3.5 h-3.5 text-[var(--hh-ok)] shrink-0" />
          ) : item.tone === 'error' ? (
            <AlertCircle className="w-3.5 h-3.5 text-[var(--hh-err)] shrink-0" />
          ) : (
            <HelmMark size={14} className="text-[var(--hh-text-secondary)] shrink-0" />
          )}
          <span className="flex-1 min-w-0 break-words">{item.message}</span>
          <button
            type="button"
            onClick={() => dismiss(item.id)}
            aria-label="关闭提示"
            className="p-0.5 rounded text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}

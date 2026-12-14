import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as Tooltip from '@radix-ui/react-tooltip';
import * as SwitchPrimitive from '@radix-ui/react-switch';
import { X } from 'lucide-react';
import { clsx } from 'clsx';

export function HelmLogo({ size = 18, className }: { readonly size?: number; readonly className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={clsx('shrink-0', className)}
    >
      <circle cx="12" cy="12" r="7.5" />
      <circle cx="12" cy="12" r="2.1" />
      <path d="M12 2.2v2.3M12 19.5v2.3M2.2 12h2.3M19.5 12h2.3M5.1 5.1l1.6 1.6M17.3 17.3l1.6 1.6M18.9 5.1l-1.6 1.6M6.7 17.3l-1.6 1.6" />
    </svg>
  );
}

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'outline';
type ButtonSize = 'xs' | 'sm' | 'md';

export const Button = React.forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement> & {
    readonly variant?: ButtonVariant;
    readonly size?: ButtonSize;
  }
>(function Button({ variant = 'secondary', size = 'sm', className, type = 'button', ...props }, ref) {
  return (
    <button
      ref={ref}
      type={type}
      className={clsx(
        'inline-flex items-center justify-center gap-1.5 rounded-[6px] font-medium select-none cursor-pointer whitespace-nowrap shrink-0',
        'transition-[background-color,border-color,color,opacity] duration-[var(--hh-dur-fast)] ease-[var(--hh-ease)]',
        'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--hh-border-focus)]',
        'disabled:opacity-40 disabled:cursor-not-allowed',
        size === 'xs' && 'h-7 px-2 text-xs',
        size === 'sm' && 'h-8 px-2.5 text-[12.5px]',
        size === 'md' && 'h-9 px-3.5 text-[13px]',
        variant === 'primary' &&
          'bg-[var(--hh-accent)] text-[var(--hh-text-inverse)] hover:bg-[var(--hh-accent-hover)] border border-transparent',
        variant === 'secondary' &&
          'bg-[var(--hh-bg-subtle)] text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-muted)] border border-transparent',
        variant === 'outline' &&
          'bg-transparent text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] border border-[var(--hh-border-strong)]',
        variant === 'ghost' &&
          'bg-transparent text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] border border-transparent',
        variant === 'danger' &&
          'bg-[var(--hh-err-bg)] text-[var(--hh-err)] hover:opacity-90 border border-transparent',
        className,
      )}
      {...props}
    />
  );
});

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, ...props },
  ref,
) {
  return (
    <input
      ref={ref}
      className={clsx(
        'w-full h-8 px-2.5 rounded-[6px] text-[13px] bg-[var(--hh-bg-surface)] text-[var(--hh-text-primary)]',
        'border border-[var(--hh-border-strong)] placeholder:text-[var(--hh-text-tertiary)]',
        'focus:outline-none focus:border-[var(--hh-border-focus)]',
        'transition-[border-color] duration-[var(--hh-dur-fast)]',
        className,
      )}
      {...props}
    />
  );
});

export const Select = React.forwardRef<HTMLSelectElement, React.SelectHTMLAttributes<HTMLSelectElement>>(function Select(
  { className, ...props },
  ref,
) {
  return (
    <select
      ref={ref}
      className={clsx(
        'w-full h-8 px-2 rounded-[6px] text-[13px] bg-[var(--hh-bg-surface)] text-[var(--hh-text-primary)]',
        'border border-[var(--hh-border-strong)]',
        'focus:outline-none focus:border-[var(--hh-border-focus)]',
        className,
      )}
      {...props}
    />
  );
});

export const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function Textarea({ className, ...props }, ref) {
    return (
      <textarea
        ref={ref}
        className={clsx(
          'w-full px-2.5 py-2 rounded-[6px] text-[13px] bg-[var(--hh-bg-surface)] text-[var(--hh-text-primary)]',
          'border border-[var(--hh-border-strong)] placeholder:text-[var(--hh-text-tertiary)]',
          'focus:outline-none focus:border-[var(--hh-border-focus)] resize-y',
          className,
        )}
        {...props}
      />
    );
  },
);

export type BadgeTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'err' | 'reason';

/**
 * Quiet Linear/Vercel-style inline status indicator: dot + clean text, NO boxed borders.
 * Eliminates rounded-pill visual noise across headers, tables, and ledgers.
 */
export function Badge({
  tone = 'neutral',
  className,
  children,
}: {
  readonly tone?: BadgeTone;
  readonly className?: string;
  readonly children: React.ReactNode;
}) {
  const showDot = tone !== 'neutral';
  return (
    <span
      className={clsx(
        'inline-flex items-center gap-1.5 text-[11.5px] font-medium leading-4 whitespace-nowrap',
        tone === 'neutral' && 'text-[var(--hh-text-tertiary)]',
        tone === 'accent' && 'text-[var(--hh-accent)]',
        tone === 'ok' && 'text-[var(--hh-ok)]',
        tone === 'warn' && 'text-[var(--hh-warn)]',
        tone === 'err' && 'text-[var(--hh-err)]',
        tone === 'reason' && 'text-[var(--hh-reason)]',
        className,
      )}
    >
      {showDot && (
        <span
          aria-hidden="true"
          className={clsx(
            'w-1.5 h-1.5 rounded-full shrink-0',
            tone === 'accent' && 'bg-[var(--hh-accent)]',
            tone === 'ok' && 'bg-[var(--hh-ok)]',
            tone === 'warn' && 'bg-[var(--hh-warn)]',
            tone === 'err' && 'bg-[var(--hh-err)]',
            tone === 'reason' && 'bg-[var(--hh-reason)]',
          )}
        />
      )}
      {children}
    </span>
  );
}

export function Switch({
  checked,
  onCheckedChange,
  disabled,
  id,
  'aria-label': ariaLabel,
}: {
  readonly checked: boolean;
  readonly onCheckedChange: (checked: boolean) => void;
  readonly disabled?: boolean;
  readonly id?: string;
  readonly 'aria-label'?: string;
}) {
  return (
    <SwitchPrimitive.Root
      id={id}
      aria-label={ariaLabel}
      checked={checked}
      onCheckedChange={onCheckedChange}
      disabled={disabled}
      className={clsx(
        'relative inline-flex h-[18px] w-8 shrink-0 cursor-pointer items-center rounded-full transition-colors duration-[var(--hh-dur-fast)]',
        'disabled:opacity-45 disabled:cursor-not-allowed',
        checked ? 'bg-[var(--hh-accent)]' : 'bg-[var(--hh-border-strong)]',
      )}
    >
      <SwitchPrimitive.Thumb
        className={clsx(
          'block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform duration-[var(--hh-dur-fast)] ease-[var(--hh-ease)]',
          checked ? 'translate-x-[16px]' : 'translate-x-[2px]',
        )}
      />
    </SwitchPrimitive.Root>
  );
}

export function ModalDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  maxWidth = 'max-w-lg',
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly title: string;
  readonly description?: string;
  readonly children: React.ReactNode;
  readonly footer?: React.ReactNode;
  readonly maxWidth?: string;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/35 backdrop-blur-[1px] hh-animate-in" />
        <Dialog.Content
          className={clsx(
            'fixed left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2 w-[calc(100vw-32px)]',
            maxWidth,
            'rounded-[10px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-surface)] shadow-[var(--hh-shadow-lg)]',
            'flex flex-col max-h-[85vh] overflow-hidden focus:outline-none',
          )}
        >
          <div className="flex items-start justify-between gap-3 px-5 py-3.5 border-b border-[var(--hh-border)]">
            <div className="min-w-0">
              <Dialog.Title className="text-[14px] font-semibold text-[var(--hh-text-primary)] m-0">
                {title}
              </Dialog.Title>
              {description && (
                <Dialog.Description className="text-xs text-[var(--hh-text-secondary)] mt-1 m-0">
                  {description}
                </Dialog.Description>
              )}
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="关闭"
                className="p-1 rounded-[5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>
          <div className="px-5 py-4 overflow-y-auto flex-1">{children}</div>
          {footer && (
            <div className="px-5 py-3 border-t border-[var(--hh-border)] flex items-center justify-end gap-2">
              {footer}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function HintTooltip({
  content,
  children,
}: {
  readonly content: string;
  readonly children: React.ReactNode;
}) {
  return (
    <Tooltip.Root delayDuration={300}>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          sideOffset={6}
          className="z-50 max-w-xs rounded-[6px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-surface)] px-2.5 py-1.5 text-xs text-[var(--hh-text-primary)] shadow-[var(--hh-shadow-md)]"
        >
          {content}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

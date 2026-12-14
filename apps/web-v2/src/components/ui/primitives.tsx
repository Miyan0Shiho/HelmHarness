import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import * as Tooltip from '@radix-ui/react-tooltip';
import * as SwitchPrimitive from '@radix-ui/react-switch';
import { Check, ChevronDown, X } from 'lucide-react';
import { clsx } from 'clsx';

/**
 * HelmHarness Signature Product Emblem — Precision Heading Compass.
 * Distinct at 14px–32px: split North-indexed outer bezel + asymmetric diamond needle.
 * Never resembles a settings gear. When `calibrating` is true, the needle smoothly
 * oscillates to find heading (HelmHarness's signature thinking/scheduling motion).
 */
export function HelmMark({
  size = 18,
  calibrating = false,
  headingAngle = 24,
  className,
}: {
  readonly size?: number;
  readonly calibrating?: boolean;
  readonly headingAngle?: number;
  readonly className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={clsx('shrink-0', className)}
    >
      {/* Precision outer bezel with clean North index opening */}
      <path
        d="M15.4 4.4A8.2 8.2 0 1 1 8.6 4.4"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
      {/* Crisp North detent tick */}
      <path
        d="M12 2.2V4.7"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      {/* Asymmetric diamond compass needle (solid heading tip + quiet tail) */}
      <g
        className={calibrating ? 'hh-heading-sway' : 'hh-heading-needle'}
        style={calibrating ? undefined : { transform: `rotate(${headingAngle}deg)` }}
      >
        <path
          d="M12 6.1L14.3 12L12 11.1L9.7 12L12 6.1Z"
          fill="currentColor"
        />
        <path
          d="M12 17.9L9.7 12L12 12.9L14.3 12L12 17.9Z"
          fill="currentColor"
          fillOpacity="0.32"
        />
        <circle cx="12" cy="12" r="1.15" fill="var(--hh-bg-canvas)" />
      </g>
    </svg>
  );
}

/** Back-compat alias */
export const HelmLogo = HelmMark;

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
        size === 'xs' && 'h-7 px-2.5 text-[12px]',
        size === 'sm' && 'h-8 px-3 text-[13px]',
        size === 'md' && 'h-9 px-3.5 text-[13px]',
        variant === 'primary' &&
          'bg-[var(--hh-primary)] text-[var(--hh-primary-fg)] hover:bg-[var(--hh-primary-hover)] border border-transparent',
        variant === 'secondary' &&
          'bg-[var(--hh-bg-subtle)] text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-muted)] border border-[var(--hh-border)]',
        variant === 'outline' &&
          'bg-transparent text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] border border-[var(--hh-border-strong)]',
        variant === 'ghost' &&
          'bg-transparent text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] border border-transparent',
        variant === 'danger' &&
          'bg-[var(--hh-err-bg)] text-[var(--hh-err)] hover:opacity-90 border border-[var(--hh-err-border)]',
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
        'w-full h-9 px-3 rounded-[6px] text-[13px] bg-[var(--hh-bg-surface)] text-[var(--hh-text-primary)]',
        'border border-[var(--hh-border-strong)] placeholder:text-[var(--hh-text-tertiary)]',
        'focus:outline-none focus:border-[var(--hh-border-focus)]',
        'transition-[border-color] duration-[var(--hh-dur-fast)]',
        className,
      )}
      {...props}
    />
  );
});

export interface SelectOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly description?: string;
}

/**
 * Custom Radix-backed Select Field — eliminates all ugly native OS <select> arrows
 * and unstyled native popups across Light & Dark themes.
 */
export function SelectField<T extends string = string>({
  value,
  onValueChange,
  options,
  placeholder = '请选择',
  disabled = false,
  size = 'md',
  id,
  className,
  dataAttr,
}: {
  readonly value: T;
  readonly onValueChange: (value: T) => void;
  readonly options: readonly SelectOption<T>[];
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly size?: 'sm' | 'md';
  readonly id?: string;
  readonly className?: string;
  readonly dataAttr?: string;
}) {
  const active = options.find(opt => opt.value === value);
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          id={id}
          type="button"
          disabled={disabled}
          {...(dataAttr ? { [dataAttr]: '' } : {})}
          className={clsx(
            'inline-flex items-center justify-between gap-2 rounded-[6px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-surface)] text-left text-[var(--hh-text-primary)]',
            'hover:border-[var(--hh-text-tertiary)] focus:outline-none focus:border-[var(--hh-border-focus)] transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed',
            size === 'sm' ? 'h-7 px-2.5 text-[12px]' : 'h-9 px-3 text-[13px]',
            className ?? 'w-full',
          )}
        >
          <span className={clsx('truncate', !active && 'text-[var(--hh-text-tertiary)]')}>
            {active ? active.label : placeholder}
          </span>
          <ChevronDown className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          sideOffset={4}
          className="z-50 min-w-[var(--radix-dropdown-menu-trigger-width)] max-w-[320px] max-h-64 overflow-y-auto rounded-[8px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-elevated)] p-1 shadow-[var(--hh-shadow-md)]"
        >
          <DropdownMenu.RadioGroup
            value={value}
            onValueChange={next => onValueChange(next as T)}
          >
            {options.map(opt => (
              <DropdownMenu.RadioItem
                key={opt.value}
                value={opt.value}
                className={clsx(
                  'relative flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[5px] text-[13px] cursor-pointer outline-none select-none',
                  opt.value === value
                    ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)] font-medium'
                    : 'text-[var(--hh-text-secondary)] hover:bg-[var(--hh-bg-hover)] hover:text-[var(--hh-text-primary)]',
                )}
              >
                <div className="min-w-0">
                  <div className="truncate">{opt.label}</div>
                  {opt.description && (
                    <div className="text-[11px] text-[var(--hh-text-tertiary)] truncate">{opt.description}</div>
                  )}
                </div>
                <DropdownMenu.ItemIndicator className="shrink-0">
                  <Check className="w-3.5 h-3.5 text-[var(--hh-text-primary)]" />
                </DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function Textarea({ className, ...props }, ref) {
    return (
      <textarea
        ref={ref}
        className={clsx(
          'w-full px-3 py-2 rounded-[6px] text-[13px] bg-[var(--hh-bg-surface)] text-[var(--hh-text-primary)]',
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
 * Quiet Typographic Tag — subtle tint, no heavy borders, NO gratuitous colored-dot confetti.
 * Pass `dot` only when a live/alert signal genuinely warrants an indicator dot.
 */
export function Badge({
  tone = 'neutral',
  dot = false,
  className,
  children,
}: {
  readonly tone?: BadgeTone;
  readonly dot?: boolean;
  readonly className?: string;
  readonly children: React.ReactNode;
}) {
  return (
    <span
      className={clsx(
        'inline-flex items-center gap-1 px-1.5 py-0.5 rounded-[4px] text-[11px] font-medium leading-4 whitespace-nowrap',
        tone === 'neutral' && 'bg-[var(--hh-bg-muted)] text-[var(--hh-text-secondary)]',
        tone === 'accent' && 'bg-[var(--hh-accent-soft)] text-[var(--hh-accent)]',
        tone === 'ok' && 'bg-[var(--hh-ok-bg)] text-[var(--hh-ok)]',
        tone === 'warn' && 'bg-[var(--hh-warn-bg)] text-[var(--hh-warn)]',
        tone === 'err' && 'bg-[var(--hh-err-bg)] text-[var(--hh-err)]',
        tone === 'reason' && 'bg-[var(--hh-reason-bg)] text-[var(--hh-reason)]',
        className,
      )}
    >
      {dot && (
        <span
          aria-hidden="true"
          className={clsx(
            'w-1.5 h-1.5 rounded-full shrink-0',
            tone === 'neutral' && 'bg-[var(--hh-text-tertiary)]',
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
        checked ? 'bg-[var(--hh-primary)]' : 'bg-[var(--hh-border-strong)]',
      )}
    >
      <SwitchPrimitive.Thumb
        className={clsx(
          'block h-3.5 w-3.5 rounded-full shadow-sm transition-transform duration-[var(--hh-dur-fast)] ease-[var(--hh-ease)]',
          checked ? 'bg-[var(--hh-primary-fg)] translate-x-[16px]' : 'bg-white translate-x-[2px]',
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
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[1px] hh-animate-in" />
        <Dialog.Content
          className={clsx(
            'fixed left-1/2 top-1/2 z-50 -translate-x-1/2 -translate-y-1/2 w-[calc(100vw-32px)]',
            maxWidth,
            'rounded-[10px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-elevated)] shadow-[var(--hh-shadow-lg)]',
            'flex flex-col max-h-[85vh] overflow-hidden focus:outline-none',
          )}
        >
          <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-[var(--hh-border)]">
            <div className="min-w-0">
              <Dialog.Title className="text-[14px] font-semibold text-[var(--hh-text-primary)] m-0">
                {title}
              </Dialog.Title>
              {description && (
                <Dialog.Description className="text-[12px] text-[var(--hh-text-secondary)] mt-1 m-0">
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
    <Tooltip.Root delayDuration={280}>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          sideOffset={6}
          className="z-50 max-w-xs rounded-[6px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-elevated)] px-2.5 py-1.5 text-[12px] text-[var(--hh-text-primary)] shadow-[var(--hh-shadow-md)]"
        >
          {content}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

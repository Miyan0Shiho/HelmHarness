import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Square,
  Paperclip,
  Layers,
  X,
  Compass,
  GitFork,
  FileSearch,
  AlertCircle,
  Loader2,
  ChevronDown,
  Check,
  SlidersHorizontal,
} from 'lucide-react';
import { clsx } from 'clsx';
import * as Popover from '@radix-ui/react-popover';
import {
  deleteSessionFile,
  fetchSessionInstructions,
  searchWorkspaceFiles,
  uploadSessionFile,
} from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type {
  ContextBudgetSnapshot,
  ReasoningEffort,
  SessionActivity,
  SessionFileRecord,
  WorkflowView,
} from '../../api/types.ts';
import { useSystemStore } from '../../stores/system-store.ts';
import { useUiStore } from '../../stores/ui-store.ts';
import { fileToBase64, formatBytes, formatTokens, formatTokenWindowHint, pathBasename } from '../../lib/format.ts';
import { Button, HelmMark } from '../ui/primitives.tsx';
import { FileTypeIcon } from '../ui/InlineRefChip.tsx';

interface SlashItem {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly kind: 'builtin' | 'skill';
  readonly icon: React.ReactNode;
}

const EFFORT_ITEMS: readonly { readonly id: ReasoningEffort; readonly label: string; readonly hint: string }[] = [
  { id: 'low', label: '低', hint: '响应快' },
  { id: 'high', label: '高', hint: '深入推理' },
  { id: 'max', label: '最大', hint: '深度规划' },
];

export function Composer({
  sessionId,
  activity,
  sessionFiles,
  lastBudget,
  onSend,
  onSteer,
  onStop,
  onCompact,
  onForkQuick,
  onReviewQuick,
  onFilesChanged,
  draftRef,
}: {
  readonly sessionId: string | null;
  readonly activity: SessionActivity;
  readonly workflow?: WorkflowView | null;
  readonly sessionFiles: readonly SessionFileRecord[];
  readonly lastBudget: ContextBudgetSnapshot | null;
  readonly onSend: (text: string) => Promise<void>;
  readonly onSteer: (text: string) => Promise<void>;
  readonly onStop: () => Promise<void>;
  readonly onCompact: () => Promise<void>;
  readonly onForkQuick: () => void;
  readonly onReviewQuick: () => void;
  readonly onFilesChanged: () => Promise<void>;
  readonly draftRef?: React.MutableRefObject<((text: string) => void) | null>;
}) {
  const info = useSystemStore(s => s.info);
  const settings = useSystemStore(s => s.settings);
  const saveSettings = useSystemStore(s => s.saveSettings);
  const openView = useUiStore(s => s.openView);
  const openWorkbenchTab = useUiStore(s => s.openWorkbenchTab);
  const openWorkspaceFile = useUiStore(s => s.openWorkspaceFile);
  const pendingInsert = useUiStore(s => s.pendingComposerInsert);
  const queueComposerInsert = useUiStore(s => s.queueComposerInsert);

  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [skills, setSkills] = useState<{ name: string; description: string }[]>([]);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionResults, setMentionResults] = useState<{ relPath: string; name: string; kind: 'dir' | 'file' }[]>([]);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [paletteIndex, setPaletteIndex] = useState(0);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const isRunning = activity.kind === 'run';
  const isCompacting = activity.kind === 'compaction';
  const isActive = isRunning || isCompacting;
  const unconfigured = info !== null && !info.demo && !info.configured;

  useEffect(() => {
    if (draftRef) {
      draftRef.current = (value: string) => {
        setText(value);
        textareaRef.current?.focus();
      };
    }
  }, [draftRef]);

  useEffect(() => {
    if (!pendingInsert) return;
    setText(prev => (prev.trim() === '' ? `${pendingInsert} ` : `${prev.trimEnd()} ${pendingInsert} `));
    queueComposerInsert(null);
    textareaRef.current?.focus();
  }, [pendingInsert, queueComposerInsert]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(200, Math.max(40, el.scrollHeight))}px`;
  }, [text]);

  useEffect(() => {
    if (!sessionId) { setSkills([]); return; }
    const abort = new AbortController();
    void fetchSessionInstructions(sessionId, abort.signal)
      .then(view => {
        if (!abort.signal.aborted) {
          setSkills(view.skills.map(s => ({ name: s.name, description: s.description })));
        }
      })
      .catch(() => {});
    return () => abort.abort();
  }, [sessionId]);

  const syncTriggers = useCallback((value: string, caret: number) => {
    const before = value.slice(0, caret);
    const slashMatch = /(?:^|\s)\/([a-zA-Z0-9_-]*)$/.exec(before);
    if (slashMatch) {
      setSlashQuery(slashMatch[1] ?? '');
      setMentionQuery(null);
      setPaletteIndex(0);
      return;
    }
    const atMatch = /(?:^|\s)@([^\s@]*)$/.exec(before);
    if (atMatch && sessionId) {
      setMentionQuery(atMatch[1] ?? '');
      setSlashQuery(null);
      setPaletteIndex(0);
      return;
    }
    setSlashQuery(null);
    setMentionQuery(null);
  }, [sessionId]);

  useEffect(() => {
    if (mentionQuery === null || !sessionId) {
      setMentionResults([]);
      return;
    }
    const abort = new AbortController();
    const timer = setTimeout(() => {
      void searchWorkspaceFiles(sessionId, mentionQuery, 12, abort.signal)
        .then(res => {
          if (!abort.signal.aborted) setMentionResults([...res.matches]);
        })
        .catch(() => {});
    }, 90);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [mentionQuery, sessionId]);

  const slashItems = useMemo<SlashItem[]>(() => {
    if (slashQuery === null) return [];
    const needle = slashQuery.toLowerCase();
    const builtins: SlashItem[] = [
      { id: 'compact', label: '/compact', description: '压缩当前会话上下文', kind: 'builtin', icon: <Layers className="w-3.5 h-3.5" /> },
      { id: 'fork', label: '/fork', description: '从当前位置分叉新会话', kind: 'builtin', icon: <GitFork className="w-3.5 h-3.5" /> },
      { id: 'review', label: '/review', description: '开启只读代码审查', kind: 'builtin', icon: <FileSearch className="w-3.5 h-3.5" /> },
    ];
    const skillEntries: SlashItem[] = skills.map(skill => ({
      id: `skill:${skill.name}`,
      label: `/${skill.name}`,
      description: skill.description || '可用技能',
      kind: 'skill',
      icon: <Compass className="w-3.5 h-3.5 text-[var(--hh-link)]" />,
    }));
    return [...builtins, ...skillEntries].filter(
      item => needle === '' || item.label.toLowerCase().includes(needle) || item.description.toLowerCase().includes(needle),
    );
  }, [slashQuery, skills]);

  const uploadFiles = async (fileList: FileList | File[], source: 'upload' | 'paste') => {
    if (!sessionId) return;
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      for (const file of files) {
        const dataBase64 = await fileToBase64(file);
        await uploadSessionFile(sessionId, {
          kind: source,
          name: file.name || `pasted-${Date.now()}.png`,
          ...(file.type ? { mimeType: file.type } : {}),
          dataBase64,
        });
      }
      await onFilesChanged();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setUploading(false);
    }
  };

  const handleSelectSlash = (item: SlashItem) => {
    setSlashQuery(null);
    if (item.id === 'compact') {
      setText('');
      void onCompact().catch(err => setError(describeError(err)));
      return;
    }
    if (item.id === 'fork') {
      setText('');
      onForkQuick();
      return;
    }
    if (item.id === 'review') {
      setText('');
      onReviewQuick();
      return;
    }
    const skillName = item.id.replace(/^skill:/, '');
    setText(prev => prev.replace(/(?:^|\s)\/[a-zA-Z0-9_-]*$/, match => `${match.startsWith(' ') ? ' ' : ''}请先激活技能 ${skillName}，然后`));
    textareaRef.current?.focus();
  };

  const handleSelectMention = async (relPath: string) => {
    setMentionQuery(null);
    setText(prev => prev.replace(/(?:^|\s)@[^\s@]*$/, match => `${match.startsWith(' ') ? ' ' : ''}@${relPath} `));
    if (sessionId) {
      try {
        await uploadSessionFile(sessionId, { kind: 'workspace_ref', path: relPath });
        await onFilesChanged();
      } catch {
        // Text mention still works even if file ref already exists.
      }
    }
    textareaRef.current?.focus();
  };

  const handleSubmit = async () => {
    if (!sessionId || busy || isCompacting) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      if (isRunning) {
        await onSteer(trimmed);
      } else {
        await onSend(trimmed);
      }
      setText('');
      setSlashQuery(null);
      setMentionQuery(null);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashQuery !== null && slashItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setPaletteIndex(i => (i + 1) % slashItems.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setPaletteIndex(i => (i - 1 + slashItems.length) % slashItems.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const item = slashItems[paletteIndex];
        if (item) handleSelectSlash(item);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashQuery(null);
        return;
      }
    }

    if (mentionQuery !== null && mentionResults.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setPaletteIndex(i => (i + 1) % mentionResults.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setPaletteIndex(i => (i - 1 + mentionResults.length) % mentionResults.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const item = mentionResults[paletteIndex];
        if (item) void handleSelectMention(item.relPath);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionQuery(null);
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files: File[] = [];
    for (const item of Array.from(e.clipboardData.items)) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void uploadFiles(files, 'paste');
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer.files.length > 0) {
      void uploadFiles(e.dataTransfer.files, 'upload');
    }
  };

  const switchEffort = async (effort: ReasoningEffort) => {
    if (isActive || !settings) return;
    try {
      await saveSettings({ provider: { reasoningEffort: effort } });
    } catch (err) {
      setError(describeError(err));
    }
  };

  const utilizationPct = lastBudget && lastBudget.availableInputTokens > 0
    ? Math.min(100, Math.round((lastBudget.inputTokens / lastBudget.availableInputTokens) * 100))
    : null;

  const canSubmit = Boolean(sessionId && !busy && !isCompacting && text.trim() !== '');

  return (
    <div className="px-4 sm:px-6 pb-4 pt-1 shrink-0">
      <div className="mx-auto w-full max-w-[800px] relative">
        {unconfigured && (
          <div
            data-composer-no-key
            className="mb-2 flex items-center justify-between gap-2 px-3 py-2 rounded-[8px] border border-[var(--hh-warn-border)] bg-[var(--hh-warn-bg)] text-[12px] text-[var(--hh-warn)]"
          >
            <span className="flex items-center gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>尚未配置 API 密钥</span>
            </span>
            <Button size="xs" variant="outline" onClick={() => openView('settings', 'model')}>
              前往配置
            </Button>
          </div>
        )}

        {/* Slash command popover */}
        {slashQuery !== null && slashItems.length > 0 && (
          <div
            data-slash-popover
            className="absolute left-0 right-0 bottom-full mb-2 z-30 rounded-[10px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-elevated)] shadow-[var(--hh-shadow-lg)] p-1.5 max-h-64 overflow-y-auto hh-animate-in"
          >
            <div className="px-2.5 py-1 text-[11px] font-medium text-[var(--hh-text-tertiary)]">
              指令与技能
            </div>
            {slashItems.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                onClick={() => handleSelectSlash(item)}
                className={clsx(
                  'w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-[6px] text-left text-[13px] cursor-pointer',
                  idx === paletteIndex ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)]' : 'hover:bg-[var(--hh-bg-hover)] text-[var(--hh-text-primary)]',
                )}
              >
                <span className="text-[var(--hh-text-secondary)] shrink-0">{item.icon}</span>
                <span className="font-mono text-[12px] font-medium shrink-0">{item.label}</span>
                <span className="text-[12px] text-[var(--hh-text-tertiary)] truncate">{item.description}</span>
              </button>
            ))}
          </div>
        )}

        {/* @ workspace file mention popover */}
        {mentionQuery !== null && mentionResults.length > 0 && (
          <div
            data-mention-popover
            className="absolute left-0 right-0 bottom-full mb-2 z-30 rounded-[10px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-elevated)] shadow-[var(--hh-shadow-lg)] p-1.5 max-h-64 overflow-y-auto hh-animate-in"
          >
            <div className="px-2.5 py-1 text-[11px] font-medium text-[var(--hh-text-tertiary)]">
              引用工作区文件
            </div>
            {mentionResults.map((item, idx) => {
              const base = pathBasename(item.relPath);
              const dir = item.relPath.includes('/') ? item.relPath.slice(0, item.relPath.lastIndexOf('/')) : '';
              return (
                <button
                  key={item.relPath}
                  type="button"
                  onClick={() => { void handleSelectMention(item.relPath); }}
                  className={clsx(
                    'w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[6px] text-left text-[12px] cursor-pointer',
                    idx === paletteIndex ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)]' : 'hover:bg-[var(--hh-bg-hover)] text-[var(--hh-text-primary)]',
                  )}
                >
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <FileTypeIcon
                      path={item.relPath}
                      kind={item.kind}
                      className="w-3.5 h-3.5 text-[var(--hh-link)] shrink-0 opacity-85"
                    />
                    <span className="font-mono font-medium truncate">{base}</span>
                  </span>
                  {dir && (
                    <span className="font-mono text-[11px] text-[var(--hh-text-tertiary)] truncate max-w-[45%]">
                      {dir}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Command Deck Container */}
        <div
          onDragOver={e => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
          data-composer
          data-composer-mode={isRunning ? 'steer' : 'prompt'}
          className={clsx(
            'rounded-[12px] border bg-[var(--hh-bg-surface)] shadow-[var(--hh-shadow-sm)]',
            'transition-[border-color,box-shadow] duration-[var(--hh-dur-fast)] ease-[var(--hh-ease)]',
            dragging
              ? 'border-[var(--hh-border-focus)] ring-2 ring-[var(--hh-bg-active)]'
              : 'border-[var(--hh-border-strong)] focus-within:border-[var(--hh-border-focus)]',
          )}
        >
          {/* Active Steer Strip — Helm Product Language */}
          {isRunning && (
            <div className="flex items-center justify-between gap-2 px-3.5 py-1.5 border-b border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] rounded-t-[11px] text-[12px] text-[var(--hh-text-secondary)]">
              <span className="flex items-center gap-1.5 font-medium text-[var(--hh-text-primary)]">
                <HelmMark size={13} calibrating className="text-[var(--hh-accent)]" />
                <span>执行中 · 输入可随时调整方向</span>
              </span>
              <span className="text-[11px] text-[var(--hh-text-tertiary)] hidden @[460px]:inline">当前步骤结束后生效</span>
            </div>
          )}

          {/* Attached Files Strip — Compact single-line precision blue clickable chips */}
          {sessionFiles.length > 0 && (
            <div className="flex items-center gap-1.5 flex-nowrap overflow-x-auto no-scrollbar px-3 pt-2.5 pb-0.5" data-composer-attachments>
              {sessionFiles.map(file => (
                <span
                  key={file.fileId}
                  className="inline-flex items-center gap-1.5 shrink-0 max-w-[210px] pl-2 pr-1 py-0.5 rounded-[6px] border border-[var(--hh-link-border)] bg-[var(--hh-link-bg)] hover:bg-[var(--hh-link-bg-hover)] text-[12px] text-[var(--hh-link)] transition-colors"
                >
                  <FileTypeIcon
                    path={file.workspaceRelPath ?? file.originalName}
                    className="w-3 h-3 text-[var(--hh-link)] shrink-0 opacity-90"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (file.workspaceRelPath) openWorkspaceFile(sessionId, file.workspaceRelPath);
                      else openWorkbenchTab(sessionId, 'sources');
                    }}
                    className="font-mono text-[12px] font-medium truncate hover:underline cursor-pointer"
                    title={`${file.workspaceRelPath ?? file.originalName} · ${formatBytes(file.sizeBytes)} · 点击在工作区预览`}
                  >
                    {file.originalName}
                  </button>
                  <button
                    type="button"
                    aria-label={`移除 ${file.originalName}`}
                    onClick={() => {
                      if (!sessionId) return;
                      void deleteSessionFile(sessionId, file.fileId).then(() => onFilesChanged()).catch(() => {});
                    }}
                    className="p-0.5 rounded hover:bg-[var(--hh-link-bg-hover)] text-[var(--hh-link)] opacity-65 hover:opacity-100 cursor-pointer shrink-0 transition-opacity"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          )}

          {/* Main Input Area */}
          <div className="px-3.5 pt-3 pb-1.5">
            <textarea
              ref={textareaRef}
              rows={1}
              data-composer-input
              disabled={!sessionId || isCompacting}
              value={text}
              onChange={e => {
                setText(e.target.value);
                syncTriggers(e.target.value, e.target.selectionStart ?? e.target.value.length);
              }}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              placeholder={
                !sessionId
                  ? '请先创建或选择会话…'
                  : isRunning
                    ? '输入内容以调整方向…'
                    : '输入任务，/ 技能，@ 文件'
              }
              className="w-full bg-transparent text-[14px] text-[var(--hh-text-primary)] placeholder:text-[var(--hh-text-tertiary)] resize-none focus:outline-none leading-6 max-h-[200px]"
            />
          </div>

          {error && (
            <div role="alert" className="px-3.5 pb-1.5 text-[12px] text-[var(--hh-err)]">
              {error}
            </div>
          )}

          {/* Bottom Control Deck — flex-nowrap so action buttons NEVER wrap to a 3rd line */}
          <div className="flex items-center justify-between gap-2 px-2.5 pb-2.5 pt-1 flex-nowrap">
            <div className="flex items-center gap-0.5 min-w-0 overflow-hidden">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={e => {
                  if (e.target.files) void uploadFiles(e.target.files, 'upload');
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                disabled={!sessionId || uploading}
                onClick={() => fileInputRef.current?.click()}
                title="上传文件或图片"
                data-composer-upload
                className="inline-flex items-center justify-center w-7 h-7 rounded-[6px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-40 cursor-pointer shrink-0 transition-colors"
              >
                {uploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Paperclip className="w-3.5 h-3.5" />}
              </button>

              {/* In-place Model & Reasoning Effort Popover */}
              {settings && (
                <Popover.Root open={modelPopoverOpen} onOpenChange={setModelPopoverOpen}>
                  <Popover.Trigger asChild>
                    <button
                      type="button"
                      data-effort-switcher
                      title="切换推理强度或模型配置"
                      className="inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[12px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer min-w-0 transition-colors"
                    >
                      <span className="font-mono truncate max-w-[128px]">{settings.provider.model}</span>
                      <span className="text-[var(--hh-text-tertiary)] hidden @[420px]:inline shrink-0">
                        · {settings.provider.reasoningEffort === 'low' ? '低' : settings.provider.reasoningEffort === 'high' ? '高' : '最大'}
                      </span>
                      <ChevronDown className="w-3 h-3 text-[var(--hh-text-tertiary)] shrink-0" />
                    </button>
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Content
                      align="start"
                      sideOffset={8}
                      className="z-50 w-[236px] rounded-[10px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-elevated)] p-2 shadow-[var(--hh-shadow-md)] space-y-2"
                    >
                      <div className="px-2 pt-1">
                        <div className="font-mono text-[12px] font-medium text-[var(--hh-text-primary)] truncate">
                          {settings.provider.model}
                        </div>
                        <div className="text-[11px] text-[var(--hh-text-tertiary)] mt-0.5 tabular-nums">
                          上下文窗口 {formatTokenWindowHint(settings.provider.contextWindow)}
                        </div>
                      </div>

                      <div className="border-t border-[var(--hh-border)] pt-1.5 space-y-0.5">
                        <div className="px-2 py-0.5 text-[11px] text-[var(--hh-text-tertiary)]">
                          推理强度{isActive ? '（运行中锁定）' : ''}
                        </div>
                        {EFFORT_ITEMS.map(level => {
                          const selected = settings.provider.reasoningEffort === level.id;
                          return (
                            <button
                              key={level.id}
                              type="button"
                              disabled={isActive}
                              onClick={() => {
                                void switchEffort(level.id);
                                setModelPopoverOpen(false);
                              }}
                              className={clsx(
                                'w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-[6px] text-[12px] cursor-pointer disabled:opacity-45 transition-colors',
                                selected
                                  ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)] font-medium'
                                  : 'text-[var(--hh-text-secondary)] hover:bg-[var(--hh-bg-hover)] hover:text-[var(--hh-text-primary)]',
                              )}
                            >
                              <span>{level.label} <span className="text-[11px] text-[var(--hh-text-tertiary)]">· {level.hint}</span></span>
                              {selected && <Check className="w-3.5 h-3.5 shrink-0" />}
                            </button>
                          );
                        })}
                      </div>

                      <div className="border-t border-[var(--hh-border)] pt-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setModelPopoverOpen(false);
                            openView('settings', 'model');
                          }}
                          className="w-full flex items-center gap-2 px-2 py-1.5 rounded-[6px] text-[12px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
                        >
                          <SlidersHorizontal className="w-3.5 h-3.5" />
                          <span>配置模型与密钥</span>
                        </button>
                      </div>
                    </Popover.Content>
                  </Popover.Portal>
                </Popover.Root>
              )}

              {/* Context Compact Action */}
              <button
                type="button"
                disabled={!sessionId || isActive}
                onClick={() => { void onCompact().catch(err => setError(describeError(err))); }}
                data-composer-compact
                title={
                  lastBudget
                    ? `上下文已用 ${formatTokens(lastBudget.inputTokens)} / ${formatTokens(lastBudget.availableInputTokens)} · 点击压缩`
                    : '压缩上下文'
                }
                className="inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[12px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-40 cursor-pointer shrink-0 transition-colors"
              >
                <Layers className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden @[380px]:inline">{isCompacting ? '压缩中…' : '压缩'}</span>
                {utilizationPct !== null && (
                  <span className="tabular-nums text-[11px] text-[var(--hh-text-tertiary)]">
                    {utilizationPct}%
                  </span>
                )}
              </button>
            </div>

            {/* Right Action Cluster — Strictly equal h-7 (28px) height & pinned right */}
            <div className="flex items-center gap-1.5 shrink-0">
              {isActive && (
                <Button
                  size="xs"
                  variant="danger"
                  data-composer-stop
                  onClick={() => { void onStop().catch(err => setError(describeError(err))); }}
                  title="停止当前运行"
                >
                  <Square className="w-3 h-3 fill-current" />
                  <span>停止</span>
                </Button>
              )}
              <button
                type="button"
                data-composer-send
                disabled={!canSubmit}
                onClick={() => { void handleSubmit(); }}
                title={isRunning ? '调整方向 (Enter)' : '发送 (Enter)'}
                className={clsx(
                  'inline-flex items-center justify-center gap-1 h-7 rounded-[6px] font-medium text-[12px] transition-colors shrink-0',
                  isRunning ? 'px-2.5' : 'w-7',
                  canSubmit
                    ? 'bg-[var(--hh-primary)] text-[var(--hh-primary-fg)] hover:bg-[var(--hh-primary-hover)] cursor-pointer'
                    : 'bg-[var(--hh-bg-muted)] text-[var(--hh-text-tertiary)] cursor-not-allowed',
                )}
              >
                <ArrowUp className="w-3.5 h-3.5" />
                {isRunning && <span>改航</span>}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

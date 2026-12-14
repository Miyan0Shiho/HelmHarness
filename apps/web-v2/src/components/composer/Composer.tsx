import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Square,
  Paperclip,
  Layers,
  X,
  FileText,
  Sparkles,
  GitFork,
  FileSearch,
  Shield,
  Compass,
  AlertCircle,
  Loader2,
} from 'lucide-react';
import { clsx } from 'clsx';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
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
import { fileToBase64, formatBytes, formatTokens } from '../../lib/format.ts';
import { Button } from '../ui/primitives.tsx';

interface SlashItem {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly kind: 'builtin' | 'skill';
  readonly icon: React.ReactNode;
}

export function Composer({
  sessionId,
  activity,
  workflow,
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
  readonly workflow: WorkflowView | null;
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
  const pendingInsert = useUiStore(s => s.pendingComposerInsert);
  const queueComposerInsert = useUiStore(s => s.queueComposerInsert);

  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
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

  // Allow parent empty-state cards to fill composer
  useEffect(() => {
    if (draftRef) {
      draftRef.current = (value: string) => {
        setText(value);
        textareaRef.current?.focus();
      };
    }
  }, [draftRef]);

  // Consume queued insert from Workspace tab ("@引用到对话")
  useEffect(() => {
    if (!pendingInsert) return;
    setText(prev => (prev.trim() === '' ? `${pendingInsert} ` : `${prev.trimEnd()} ${pendingInsert} `));
    queueComposerInsert(null);
    textareaRef.current?.focus();
  }, [pendingInsert, queueComposerInsert]);

  // Auto-resize textarea cleanly
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
  }, [text]);

  // Load discovered skills for `/` palette when session changes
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

  // Detect `/` or `@` trigger near caret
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

  // Search workspace files for `@` autocomplete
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
      { id: 'compact', label: '/compact', description: '立即压缩当前会话上下文', kind: 'builtin', icon: <Layers className="w-3.5 h-3.5" /> },
      { id: 'fork', label: '/fork', description: '从当前位置分叉出新会话或 Worktree', kind: 'builtin', icon: <GitFork className="w-3.5 h-3.5" /> },
      { id: 'review', label: '/review', description: '发起只读代码审查会话', kind: 'builtin', icon: <FileSearch className="w-3.5 h-3.5" /> },
    ];
    const skillEntries: SlashItem[] = skills.map(skill => ({
      id: `skill:${skill.name}`,
      label: `/${skill.name}`,
      description: skill.description || '项目/用户技能',
      kind: 'skill',
      icon: <Sparkles className="w-3.5 h-3.5 text-[var(--hh-accent)]" />,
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
    // Skill invocation hint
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

  const execLabel = workflow?.profile.kind === 'review'
    ? '只读审查'
    : workflow?.execution
      ? `${workflow.execution.mode === 'workspace-write' ? '工作区可写' : workflow.execution.mode === 'read-only' ? '只读' : '完全访问'} · ${workflow.execution.network === 'off' ? '无网' : '联网'}`
      : null;

  return (
    <div className="px-4 sm:px-6 pb-4 pt-1 shrink-0">
      <div className="mx-auto w-full max-w-[820px] relative">
        {/* Narrow-screen reachable no-key banner */}
        {unconfigured && (
          <div
            data-composer-no-key
            className="mb-2 flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-[var(--hh-warn-border)] bg-[var(--hh-warn-bg)] text-xs text-[var(--hh-warn)]"
          >
            <span className="flex items-center gap-1.5">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>尚未配置 API key，配置后即可开始对话。</span>
            </span>
            <Button size="xs" variant="outline" onClick={() => openView('settings', 'model')}>
              配置模型
            </Button>
          </div>
        )}

        {/* Slash command popover */}
        {slashQuery !== null && slashItems.length > 0 && (
          <div
            data-slash-popover
            className="absolute left-0 right-0 bottom-full mb-2 z-30 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] shadow-[var(--hh-shadow-lg)] p-1.5 max-h-64 overflow-y-auto hh-animate-in"
          >
            <div className="px-2.5 py-1 text-[11px] font-medium text-[var(--hh-text-tertiary)]">
              指令与技能（↑↓ 选择，Enter 确认）
            </div>
            {slashItems.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                onClick={() => handleSelectSlash(item)}
                className={clsx(
                  'w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-left text-[13px] cursor-pointer',
                  idx === paletteIndex ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)]' : 'hover:bg-[var(--hh-bg-hover)] text-[var(--hh-text-primary)]',
                )}
              >
                <span className="text-[var(--hh-text-secondary)] shrink-0">{item.icon}</span>
                <span className="font-mono text-xs font-medium shrink-0">{item.label}</span>
                <span className="text-xs text-[var(--hh-text-tertiary)] truncate">{item.description}</span>
              </button>
            ))}
          </div>
        )}

        {/* @ workspace file mention popover */}
        {mentionQuery !== null && mentionResults.length > 0 && (
          <div
            data-mention-popover
            className="absolute left-0 right-0 bottom-full mb-2 z-30 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] shadow-[var(--hh-shadow-lg)] p-1.5 max-h-64 overflow-y-auto hh-animate-in"
          >
            <div className="px-2.5 py-1 text-[11px] font-medium text-[var(--hh-text-tertiary)]">
              引用工作区文件（↑↓ 选择，Enter 挂载）
            </div>
            {mentionResults.map((item, idx) => (
              <button
                key={item.relPath}
                type="button"
                onClick={() => { void handleSelectMention(item.relPath); }}
                className={clsx(
                  'w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-left text-xs cursor-pointer',
                  idx === paletteIndex ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)]' : 'hover:bg-[var(--hh-bg-hover)] text-[var(--hh-text-primary)]',
                )}
              >
                <FileText className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
                <span className="font-mono truncate">{item.relPath}</span>
              </button>
            ))}
          </div>
        )}

        {/* Command Deck Container — THE single elevated surface in the chat column */}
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
              ? 'border-[var(--hh-accent)] ring-2 ring-[var(--hh-accent-soft)]'
              : isRunning
                ? 'border-[var(--hh-accent-border)]'
                : 'border-[var(--hh-border-strong)] focus-within:border-[var(--hh-border-focus)]',
          )}
        >
          {/* Active Steer Mode Header Strip */}
          {isRunning && (
            <div className="flex items-center justify-between gap-2 px-3.5 py-1.5 border-b border-[var(--hh-border)] bg-[var(--hh-accent-soft)] rounded-t-[11px] text-xs text-[var(--hh-accent)]">
              <span className="flex items-center gap-1.5 font-medium">
                <Compass className="w-3.5 h-3.5" />
                <span>运行中 · 直接输入即可引导/纠正当前任务（Steer）</span>
              </span>
              <span className="text-[11px] opacity-75 hidden sm:inline">当前步骤结束后生效</span>
            </div>
          )}

          {/* Attached Files & Workspace Refs Strip — borderless tinted chips */}
          {sessionFiles.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap px-3 pt-2.5 pb-0.5" data-composer-attachments>
              {sessionFiles.map(file => (
                <span
                  key={file.fileId}
                  className="inline-flex items-center gap-1.5 max-w-[220px] pl-2 pr-1 py-0.5 rounded-[5px] bg-[var(--hh-bg-subtle)] text-xs text-[var(--hh-text-primary)]"
                >
                  <FileText className="w-3 h-3 text-[var(--hh-accent)] shrink-0" />
                  <button
                    type="button"
                    onClick={() => openWorkbenchTab(sessionId, 'files')}
                    className="truncate hover:underline cursor-pointer"
                    title={file.workspaceRelPath ?? file.originalName}
                  >
                    {file.originalName}
                  </button>
                  <span className="text-[10.5px] text-[var(--hh-text-tertiary)] shrink-0 tabular-nums">
                    {formatBytes(file.sizeBytes)}
                  </span>
                  <button
                    type="button"
                    aria-label={`移除 ${file.originalName}`}
                    onClick={() => {
                      if (!sessionId) return;
                      void deleteSessionFile(sessionId, file.fileId).then(() => onFilesChanged()).catch(() => {});
                    }}
                    className="p-0.5 rounded hover:bg-[var(--hh-bg-hover)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          )}

          {/* Main Input Area */}
          <div className="px-3.5 pt-2.5 pb-1.5">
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
                  ? '请先在左侧创建或选择一个会话…'
                  : isRunning
                    ? '输入新要求以纠正当前执行方向，按 Enter 发送…'
                    : '输入任务或提问，/ 调用指令与技能，@ 引用工作区文件，支持拖拽/粘贴文件…'
              }
              className="w-full bg-transparent text-[14px] text-[var(--hh-text-primary)] placeholder:text-[var(--hh-text-tertiary)] resize-none focus:outline-none leading-6 max-h-[200px]"
            />
          </div>

          {error && (
            <div role="alert" className="px-3.5 pb-1.5 text-xs text-[var(--hh-err)]">
              {error}
            </div>
          )}

          {/* Bottom Control Deck */}
          <div className="flex items-center justify-between gap-2 px-2.5 pb-2.5 pt-1 flex-wrap">
            <div className="flex items-center gap-1 flex-wrap min-w-0">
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
                className="inline-flex items-center justify-center w-7 h-7 rounded-lg text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-40 cursor-pointer"
              >
                {uploading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Paperclip className="w-4 h-4" />}
              </button>

              {/* Flush Borderless Model & Effort Controls (no box inside composer!) */}
              {settings && (
                <div className="inline-flex items-center text-[12px]">
                  <button
                    type="button"
                    onClick={() => openView('settings', 'model')}
                    title="点击修改模型与凭据"
                    className="h-7 px-2 rounded-[6px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] font-mono text-[11.5px] cursor-pointer truncate max-w-[140px]"
                  >
                    {settings.provider.model}
                  </button>
                  <span className="text-[var(--hh-border-strong)] select-none">·</span>
                  <DropdownMenu.Root>
                    <DropdownMenu.Trigger asChild>
                      <button
                        type="button"
                        disabled={isActive}
                        title={isActive ? '运行中不可更改推理强度' : '切换默认推理强度'}
                        data-effort-switcher
                        className="h-7 px-2 rounded-[6px] text-[11.5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-50 cursor-pointer"
                      >
                        推理 {settings.provider.reasoningEffort}
                      </button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content
                        align="start"
                        sideOffset={6}
                        className="z-50 min-w-[140px] rounded-[8px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-surface)] p-1 shadow-[var(--hh-shadow-md)]"
                      >
                        {(['low', 'high', 'max'] as const).map(level => (
                          <DropdownMenu.Item
                            key={level}
                            onSelect={() => { void switchEffort(level); }}
                            className={clsx(
                              'flex items-center justify-between px-2.5 py-1.5 rounded-[5px] text-xs cursor-pointer outline-none',
                              settings.provider.reasoningEffort === level
                                ? 'bg-[var(--hh-bg-active)] text-[var(--hh-accent)] font-medium'
                                : 'text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]',
                            )}
                          >
                            <span>{level === 'low' ? '低 (low)' : level === 'high' ? '高 (high)' : '最大 (max)'}</span>
                          </DropdownMenu.Item>
                        ))}
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                </div>
              )}

              {/* Context bar + Compact quick action */}
              <button
                type="button"
                disabled={!sessionId || isActive}
                onClick={() => { void onCompact().catch(err => setError(describeError(err))); }}
                data-composer-compact
                title={
                  lastBudget
                    ? `上下文估算 ${formatTokens(lastBudget.inputTokens)} / ${formatTokens(lastBudget.availableInputTokens)} · 点击压缩`
                    : '压缩当前会话上下文'
                }
                className="inline-flex items-center gap-1.5 h-7 px-2 rounded-lg text-[11.5px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-45 cursor-pointer"
              >
                <Layers className="w-3.5 h-3.5" />
                <span>{isCompacting ? '压缩中…' : '压缩'}</span>
                {utilizationPct !== null && (
                  <span className="tabular-nums text-[11px] text-[var(--hh-text-tertiary)]">
                    {utilizationPct}%
                  </span>
                )}
              </button>

              {execLabel && (
                <button
                  type="button"
                  onClick={() => openWorkbenchTab(sessionId, 'observability')}
                  className="hidden @[520px]:inline-flex items-center gap-1 h-7 px-2 rounded-lg text-[11px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-secondary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer"
                  title="查看运行观测与上下文预算"
                >
                  <Shield className="w-3 h-3" />
                  <span>{execLabel}</span>
                </button>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {isActive && (
                <Button
                  size="sm"
                  variant="danger"
                  data-composer-stop
                  onClick={() => { void onStop().catch(err => setError(describeError(err))); }}
                  title="停止当前运行或压缩"
                >
                  <Square className="w-3 h-3 fill-current" />
                  <span>停止</span>
                </Button>
              )}
              <button
                type="button"
                data-composer-send
                disabled={!sessionId || busy || isCompacting || text.trim() === ''}
                onClick={() => { void handleSubmit(); }}
                title={isRunning ? '发送纠正指令（Steer）' : '发送消息 (Enter)'}
                className={clsx(
                  'inline-flex items-center justify-center gap-1 h-7 rounded-[7px] font-medium text-xs transition-colors cursor-pointer',
                  'disabled:opacity-30 disabled:cursor-not-allowed',
                  isRunning ? 'px-2.5 bg-[var(--hh-accent)] text-[var(--hh-text-inverse)] hover:bg-[var(--hh-accent-hover)]'
                    : 'w-7 bg-[var(--hh-accent)] text-[var(--hh-text-inverse)] hover:bg-[var(--hh-accent-hover)]',
                )}
              >
                <ArrowUp className="w-4 h-4" />
                {isRunning && <span>引导</span>}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

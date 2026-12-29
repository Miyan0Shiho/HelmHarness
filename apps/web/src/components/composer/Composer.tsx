import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
  Search,
  Shield,
  Target,
} from 'lucide-react';
import { clsx } from 'clsx';
import * as Popover from '@radix-ui/react-popover';
import {
  fetchSessionInstructions,
  searchWorkspaceFiles,
  sessionFileContentUrl,
  uploadSessionFile,
} from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type {
  ContextBudgetSnapshot,
  PermissionMode,
  ReasoningEffort,
  SessionActivity,
  WorkflowView,
} from '../../api/types.ts';
import { EMPTY_DRAFT, useComposerDrafts } from '../../stores/composer-drafts.ts';
import { useSessionsStore, watchSelection } from '../../stores/sessions-store.ts';
import {
  acknowledgeAction, checkPendingCorrection, UnconfirmedAction, useCompactionPending, useUnresolvedAction,
} from '../../stores/action-request.ts';
import { useSystemStore } from '../../stores/system-store.ts';
import { useUiStore } from '../../stores/ui-store.ts';
import { inputUsagePercent } from '../../lib/context-budget.ts';
import {
  fileToBase64,
  formatBytes,
  formatSkillSource,
  formatTokens,
  formatTokenWindowHint,
  isImeComposing,
  pathBasename,
} from '../../lib/format.ts';
import {
  parseSlashTrigger,
  rankSkills,
  type SkillCandidate,
  type SkillSourceFilter,
  type SlashTriggerState,
} from '../../lib/fuzzy-skills.ts';
import { Button, HelmMark } from '../ui/primitives.tsx';
import { PermissionRulesDialog } from './PermissionRulesDialog.tsx';
import { commandRestriction } from '../../lib/command-sandbox.ts';
import { FileTypeIcon } from '../ui/InlineRefChip.tsx';
import {
  getActiveCaretText,
  hydrateEditorFromText,
  insertInlineTokenAtSelection,
  moveCaretToEnd,
  replaceRangeInTextNode,
  serializeEditor,
  tryDeleteTokenBeforeCaret,
} from './inline-tokens.ts';

type PaletteEntry =
  | {
    readonly id: string;
    readonly kind: 'builtin';
    readonly label: string;
    readonly description: string;
    readonly icon: React.ReactNode;
  }
  | {
    readonly id: string;
    readonly kind: 'skill';
    readonly skill: SkillCandidate;
    readonly matchedIndices: readonly number[];
  };

const EFFORT_ITEMS: readonly { readonly id: ReasoningEffort; readonly label: string; readonly hint: string }[] = [
  { id: 'low', label: '低', hint: '响应快' },
  { id: 'medium', label: '中', hint: '均衡' },
  { id: 'high', label: '高', hint: '深入推理' },
  { id: 'max', label: '最大', hint: '深度规划' },
];

const PERMISSION_MODES: readonly { readonly id: PermissionMode; readonly label: string; readonly shortLabel: string; readonly desc: string }[] = [
  { id: 'plan', label: '只读规划', shortLabel: '规划', desc: '允许只读操作，禁止修改文件' },
  { id: 'ask', label: '逐项确认', shortLabel: '确认', desc: '修改文件等操作默认需审批，已授权规则仍生效' },
  { id: 'auto-edit', label: '自动编辑', shortLabel: '自动改', desc: '自动允许工作区编辑和部分只读操作' },
  { id: 'sandbox-auto', label: '沙箱全自动', shortLabel: '全自动', desc: '自动允许常规命令、工作区编辑和浏览器操作，部分高风险命令仍需确认' },
];

const SOURCE_FILTERS: readonly { readonly id: SkillSourceFilter; readonly label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'project', label: '项目' },
  { id: 'user', label: '用户' },
  { id: 'activated', label: '已激活' },
];

const MAX_RENDERED_SKILLS = 30;
const OVERVIEW_SKILL_CAP = 6;

function HighlightedSkillName({
  name,
  matchedIndices,
}: {
  readonly name: string;
  readonly matchedIndices: readonly number[];
}) {
  if (matchedIndices.length === 0) {
    return <span className="font-mono text-[12px] font-medium">{name}</span>;
  }
  const set = new Set(matchedIndices);
  return (
    <span className="font-mono text-[12px] font-medium">
      {Array.from(name).map((ch, i) =>
        set.has(i) ? (
          <span key={i} className="text-[var(--hh-link)] font-semibold">
            {ch}
          </span>
        ) : (
          <React.Fragment key={i}>{ch}</React.Fragment>
        ),
      )}
    </span>
  );
}

function ActionNotice({ id, action, requestId }: { id: string; action: 'steer' | 'compact'; requestId: string }) {
  const current = watchSelection(id);
  return (
    <div data-unconfirmed-action={action} role="alert" className="px-3.5 pb-1.5 text-[12px] text-[var(--hh-warn)]">
      {action === 'steer'
        ? '上次纠正缺少提交回执。仅能在原任务中重试原稿。请核对任务记录后再另发消息。'
        : '上次压缩缺少提交回执。重试会沿用原编号，若服务尚未接收，本次将提交压缩。'}
      <button
        type="button"
        aria-label={action === 'steer' ? '已核对纠正，允许另发' : '已核对压缩，允许另发'}
        className="underline cursor-pointer"
        onClick={() => { if (current()) acknowledgeAction(id, action, requestId); }}
        title="解除原编号保护，不会立即发送。下次提交将使用新编号，可能产生额外费用。"
      >
        已核对，允许另发
      </button>
    </div>
  );
}

export function Composer({
  sessionId,
  activity,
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
  readonly lastBudget: ContextBudgetSnapshot | null;
  readonly onSend: (text: string, options?: { skills?: readonly string[]; attachments?: readonly string[] }) => Promise<void>;
  readonly onSteer: (text: string, skills?: readonly string[]) => Promise<void>;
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
  const pendingInsert = useUiStore(s => sessionId ? s.pendingInsertBySession[sessionId] : undefined);
  const queueComposerInsert = useUiStore(s => s.queueComposerInsert);
  const storedText = useUiStore(s => sessionId ? s.draftBySession[sessionId] ?? '' : '');
  const draft = useComposerDrafts(s => sessionId ? s.bySession[sessionId] ?? EMPTY_DRAFT : EMPTY_DRAFT);
  const { files: uploadedAttachments, failures, sendError } = draft;
  const pendingCorrection = useUnresolvedAction(sessionId, 'steer');
  const pendingCompact = useUnresolvedAction(sessionId, 'compact');
  const submittingCompact = useCompactionPending(sessionId);
  const [blockedCorrection, setBlockedCorrection] = useState<string | null>(null);
  const busy = draft.submitting !== null;
  const uploading = draft.uploading > 0;
  const setStoredDraft = useUiStore(s => s.setDraft);
  const sessionPermissions = useSessionsStore(s => s.sessionPermissions);
  const setPermissionMode = useSessionsStore(s => s.setPermissionMode);
  const createSessionGoal = useSessionsStore(s => s.createSessionGoal);

  const [text, setText] = useState('');
  const [inlineSkills, setInlineSkills] = useState<string[]>([]);
  const [isEditorEmpty, setIsEditorEmpty] = useState(true);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [permPopoverOpen, setPermPopoverOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [skills, setSkills] = useState<SkillCandidate[]>([]);
  const [skillFilter, setSkillFilter] = useState<SkillSourceFilter>('all');
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionResults, setMentionResults] = useState<{ relPath: string; name: string; kind: 'dir' | 'file' }[]>([]);
  const [slashTrigger, setSlashTrigger] = useState<SlashTriggerState | null>(null);
  const [paletteIndex, setPaletteIndex] = useState(0);

  const editorRef = useRef<HTMLDivElement | null>(null);
  const draftRevision = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const activeOptionRef = useRef<HTMLButtonElement | null>(null);
  const isComposingRef = useRef(false);
  const slashNodeRef = useRef<{ node: Text; start: number; end: number } | null>(null);
  const mentionNodeRef = useRef<{ node: Text; start: number; end: number } | null>(null);

  const isRunning = activity.kind === 'run';
  const isCompacting = activity.kind === 'compaction';
  const isActive = isRunning || isCompacting;
  const unconfigured = info !== null && !info.demo && !info.configured;

  const refreshSkills = useCallback((sid: string, signal?: AbortSignal) => {
    void fetchSessionInstructions(sid, signal)
      .then(view => {
        if (signal?.aborted) return;
        const activeNames = new Set(view.activatedSkills.map(a => a.name));
        setSkills(
          view.skills.map(s => ({
            name: s.name,
            description: s.description,
            source: s.source,
            activated: activeNames.has(s.name),
          })),
        );
      })
      .catch(() => {});
  }, []);

  const syncFromEditorDom = useCallback(() => {
    const el = editorRef.current;
    if (!el) return;
    const serialized = serializeEditor(el);
    draftRevision.current++;
    setText(serialized.text);
    setInlineSkills([...serialized.skills]);
    setIsEditorEmpty(serialized.isEmpty);
    if (sessionId) setStoredDraft(sessionId, serialized.text);
  }, [sessionId, setStoredDraft]);

  const syncTriggersFromCaret = useCallback(() => {
    const el = editorRef.current;
    if (!el || isComposingRef.current) return;
    const active = getActiveCaretText(el);
    if (!active) {
      slashNodeRef.current = null;
      mentionNodeRef.current = null;
      setSlashTrigger(null);
      setMentionQuery(null);
      return;
    }
    const slash = parseSlashTrigger(active.textBefore, active.offset);
    if (slash) {
      slashNodeRef.current = { node: active.node, start: slash.start, end: slash.end };
      mentionNodeRef.current = null;
      setSlashTrigger(slash);
      setMentionQuery(null);
      setPaletteIndex(0);
      return;
    }
    const atMatch = /(?:^|[\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef([{「『“‘])(@([^\s@]*))$/.exec(active.textBefore);
    if (atMatch && sessionId) {
      const token = atMatch[1]!;
      mentionNodeRef.current = { node: active.node, start: active.offset - token.length, end: active.offset };
      slashNodeRef.current = null;
      setMentionQuery(atMatch[2] ?? '');
      setSlashTrigger(null);
      setPaletteIndex(0);
      return;
    }
    slashNodeRef.current = null;
    mentionNodeRef.current = null;
    setSlashTrigger(null);
    setMentionQuery(null);
  }, [sessionId]);

  useEffect(() => {
    setError(null);
    setBlockedCorrection(null);
    setInlineSkills([]);
    setSlashTrigger(null);
    setMentionQuery(null);
    setSkillFilter('all');
    slashNodeRef.current = null;
    mentionNodeRef.current = null;
    const el = editorRef.current;
    if (!sessionId) {
      setSkills([]);
      setText('');
      setIsEditorEmpty(true);
      if (el) el.innerHTML = '';
      return;
    }
    const draft = storedText;
    if (el) {
      hydrateEditorFromText(el, draft, syncFromEditorDom);
      const serialized = serializeEditor(el);
      setText(serialized.text);
      setInlineSkills([...serialized.skills]);
      setIsEditorEmpty(serialized.isEmpty);
    } else {
      setText(draft);
      setIsEditorEmpty(draft.trim() === '');
    }
    const abort = new AbortController();
    refreshSkills(sessionId, abort.signal);
    return () => abort.abort();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, refreshSkills]);

  const resetEditor = useCallback(() => {
    if (editorRef.current) editorRef.current.innerHTML = '';
    setText('');
    setInlineSkills([]);
    setIsEditorEmpty(true);
    slashNodeRef.current = null;
    mentionNodeRef.current = null;
    setSlashTrigger(null);
    setMentionQuery(null);
  }, []);

  // Switching away and back remounts the editor. An acknowledgement can
  // still clear the original, unedited draft from this new instance.
  useLayoutEffect(() => {
    const el = editorRef.current;
    if (!sessionId || !el || storedText || !text || isComposingRef.current) return;
    if (!useUiStore.getState().draftBySession[sessionId] && serializeEditor(el).text === text) resetEditor();
  }, [sessionId, storedText, text, resetEditor]);

  useEffect(() => {
    if (draftRef) {
      draftRef.current = (value: string) => {
        const el = editorRef.current;
        if (el) {
          hydrateEditorFromText(el, value, syncFromEditorDom);
          el.focus();
          moveCaretToEnd(el);
          syncFromEditorDom();
        } else {
          setText(value);
          setIsEditorEmpty(value.trim() === '');
        }
      };
    }
  }, [draftRef, syncFromEditorDom]);

  useEffect(() => {
    if (!pendingInsert || !sessionId || useUiStore.getState().pendingInsertBySession[sessionId] !== pendingInsert) return;
    const el = editorRef.current;
    if (el) {
      el.focus();
      if (pendingInsert.startsWith('@')) {
        insertInlineTokenAtSelection(el, { kind: 'file', value: pendingInsert.slice(1) }, syncFromEditorDom);
      } else if (pendingInsert.startsWith('/skill:')) {
        insertInlineTokenAtSelection(el, { kind: 'skill', value: pendingInsert.slice(7) }, syncFromEditorDom);
      } else {
        el.append(document.createTextNode(`${pendingInsert} `));
        moveCaretToEnd(el);
      }
      syncFromEditorDom();
    }
    queueComposerInsert(sessionId, null);
  }, [sessionId, pendingInsert, queueComposerInsert, syncFromEditorDom]);

  // Keep active keyboard-selected palette item scrolled into view (crucial for 100+ skills)
  useEffect(() => {
    activeOptionRef.current?.scrollIntoView({ block: 'nearest' });
  }, [paletteIndex, slashTrigger, mentionQuery]);

  useEffect(() => {
    if (mentionQuery === null || !sessionId) {
      setMentionResults([]);
      return;
    }
    const abort = new AbortController();
    const timer = setTimeout(() => {
      void searchWorkspaceFiles(sessionId, mentionQuery, 16, abort.signal)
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

  const paletteData = useMemo(() => {
    if (!slashTrigger) {
      return {
        builtins: [] as Extract<PaletteEntry, { kind: 'builtin' }>[],
        skills: [] as Extract<PaletteEntry, { kind: 'skill' }>[],
        flat: [] as PaletteEntry[],
        totalSkillsInScope: skills.length,
        totalSkillMatches: 0,
        truncatedSkills: 0,
      };
    }

    const q = slashTrigger.query;
    const isSkillOnly = slashTrigger.mode === 'skill_only';

    const allBuiltins: Extract<PaletteEntry, { kind: 'builtin' }>[] = [
      {
        id: 'skill_mode',
        kind: 'builtin',
        label: '/skill:',
        description: skills.length > 0 ? `按名称、缩写或描述筛选全部 ${skills.length} 个技能` : '按名称或描述筛选技能',
        icon: <Search className="w-3.5 h-3.5 text-[var(--hh-link)]" />,
      },
      {
        id: 'compact',
        kind: 'builtin',
        label: '/compact',
        description: '压缩当前会话上下文',
        icon: <Layers className="w-3.5 h-3.5" />,
      },
      {
        id: 'fork',
        kind: 'builtin',
        label: '/fork',
        description: '从当前位置分叉新会话',
        icon: <GitFork className="w-3.5 h-3.5" />,
      },
      {
        id: 'review',
        kind: 'builtin',
        label: '/review',
        description: '开启只读代码审查',
        icon: <FileSearch className="w-3.5 h-3.5" />,
      },
      {
        id: 'goal',
        kind: 'builtin',
        label: '/goal',
        description: '创建持续自治目标（例：/goal 修复全部测试）',
        icon: <Target className="w-3.5 h-3.5 text-[var(--hh-accent)]" />,
      },
    ];

    const needle = q.trim().toLowerCase();
    const builtins = isSkillOnly
      ? []
      : allBuiltins.filter(
          item => needle === '' || item.label.toLowerCase().includes(needle) || item.description.toLowerCase().includes(needle),
        );

    const effectiveFilter = isSkillOnly ? skillFilter : 'all';
    const ranked = rankSkills(skills, q, effectiveFilter);
    const cap = !isSkillOnly && needle === '' && skills.length > OVERVIEW_SKILL_CAP + 2
      ? OVERVIEW_SKILL_CAP
      : MAX_RENDERED_SKILLS;

    const skillEntries: Extract<PaletteEntry, { kind: 'skill' }>[] = ranked.matches
      .slice(0, cap)
      .map(r => ({
        id: `skill:${r.skill.name}`,
        kind: 'skill',
        skill: r.skill,
        matchedIndices: r.matchedIndices,
      }));

    return {
      builtins,
      skills: skillEntries,
      flat: [...builtins, ...skillEntries] as PaletteEntry[],
      totalSkillsInScope: ranked.totalInScope,
      totalSkillMatches: ranked.matches.length,
      truncatedSkills: Math.max(0, ranked.matches.length - skillEntries.length),
    };
  }, [slashTrigger, skills, skillFilter]);

  // Keep paletteIndex within bounds when filtering narrows results
  useEffect(() => {
    if (slashTrigger && paletteIndex >= paletteData.flat.length) {
      setPaletteIndex(0);
    }
  }, [slashTrigger, paletteData.flat.length, paletteIndex]);

  const uploadFiles = async (fileList: FileList | File[], source: 'upload' | 'paste') => {
    if (!sessionId || useSessionsStore.getState().activeSessionId !== sessionId) return;
    setError(null);
    const changed = await useComposerDrafts.getState().upload(sessionId, Array.from(fileList), async file => {
      const result = await uploadSessionFile(sessionId, {
        kind: source,
        name: file.name || `pasted-${Date.now()}.png`,
        ...(file.type ? { mimeType: file.type } : {}),
        dataBase64: await fileToBase64(file),
      });
      return result.files[0]!;
    });
    if (changed && useSessionsStore.getState().activeSessionId === sessionId) await onFilesChanged();
  };

  const replaceSlashTrigger = (
    replacement: string | { readonly kind: 'skill' | 'file'; readonly value: string },
  ) => {
    const el = editorRef.current;
    const range = slashNodeRef.current;
    if (!el || !range) return null;
    const res = replaceRangeInTextNode(el, range.node, range.start, range.end, replacement, syncFromEditorDom);
    syncFromEditorDom();
    el.focus();
    return res;
  };

  const selectionCurrent = watchSelection(sessionId);
  const handleCompact = async () => {
    if (!sessionId || isActive || submittingCompact || !selectionCurrent()) return;
    setError(null);
    try { await onCompact(); }
    catch (error) {
      if (selectionCurrent() && !(error instanceof UnconfirmedAction)) setError(describeError(error));
    }
  };

  const handleSelectSlash = (item: PaletteEntry) => {
    if (item.kind === 'builtin') {
      if (item.id === 'skill_mode') {
        const res = replaceSlashTrigger('/skill:');
        if (res) {
          const textBefore = (res.node.textContent ?? '').slice(0, res.offset);
          const nextSlash = parseSlashTrigger(textBefore, res.offset);
          if (nextSlash) {
            slashNodeRef.current = { node: res.node, start: nextSlash.start, end: nextSlash.end };
            setSlashTrigger(nextSlash);
            setPaletteIndex(0);
          }
        }
        return;
      }
      replaceSlashTrigger(item.id === 'goal' ? '/goal ' : '');
      slashNodeRef.current = null;
      setSlashTrigger(null);
      if (item.id === 'compact') void handleCompact();
      if (item.id === 'fork') onForkQuick();
      if (item.id === 'review') onReviewQuick();
      return;
    }

    // Insert skill as an inline atomic pill right at the cursor inside the sentence!
    const skillName = item.skill.name;
    replaceSlashTrigger({ kind: 'skill', value: skillName });
    slashNodeRef.current = null;
    setSlashTrigger(null);
    setSkillFilter('all');
  };

  const handleSelectMention = async (relPath: string) => {
    const el = editorRef.current;
    const range = mentionNodeRef.current;
    mentionNodeRef.current = null;
    setMentionQuery(null);
    if (el && range) {
      replaceRangeInTextNode(el, range.node, range.start, range.end, { kind: 'file', value: relPath }, syncFromEditorDom);
      syncFromEditorDom();
      el.focus();
    } else if (el) {
      insertInlineTokenAtSelection(el, { kind: 'file', value: relPath }, syncFromEditorDom);
      syncFromEditorDom();
      el.focus();
    }
    if (sessionId) {
      try {
        await uploadSessionFile(sessionId, { kind: 'workspace_ref', path: relPath });
        if (useSessionsStore.getState().activeSessionId === sessionId) await onFilesChanged();
      } catch {
        // Inline file mention still works even if workspace_ref already exists.
      }
    }
  };

  const handleSubmit = async () => {
    const current = useSessionsStore.getState();
    if (!sessionId || busy || uploading || isCompacting || !selectionCurrent()
      || current.activity.kind !== activity.kind
      || (activity.kind === 'run' && current.activity.kind === 'run' && activity.run.runId !== current.activity.run.runId)) return;
    const el = editorRef.current;
    const serialized = el ? serializeEditor(el) : { text, skills: inlineSkills };
    const trimmed = serialized.text.trim();
    const attachments = uploadedAttachments.map(file => file.fileId);
    const goal = !isRunning ? /^\/goal\s+([\s\S]+)$/i.exec(trimmed)?.[1]?.trim() : undefined;
    if ((!trimmed && !attachments.length) || (attachments.length && (isRunning || goal))) return;

    const typedSkills = Array.from(trimmed.matchAll(/(?<![a-zA-Z0-9_/:])\/skill:([a-zA-Z0-9_-]+)/g))
      .map(m => m[1]!)
      .filter(name => skills.some(s => s.name === name));
    const allSkills = Array.from(new Set([...serialized.skills, ...typedSkills]));
    const complete = useComposerDrafts.getState().beginSubmission(sessionId, uploadedAttachments);
    if (!complete) return;

    // A delayed acknowledgement belongs to the submitted draft, even if
    // the editor has been unmounted or the user has retyped identical text.
    const submittedRevision = draftRevision.current;
    const storedRevision = useUiStore.getState().draftRevisionBySession[sessionId];
    setError(null);
    setBlockedCorrection(null);
    try {
      if (goal) {
        checkPendingCorrection(sessionId);
        await createSessionGoal(goal, 8);
      } else if (isRunning) {
        await onSteer(trimmed, allSkills.length > 0 ? allSkills : undefined);
      } else {
        await onSend(trimmed, {
          ...(allSkills.length > 0 ? { skills: allSkills } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        });
      }
    } catch (err) {
      if (selectionCurrent() && err instanceof UnconfirmedAction && !err.cause) setBlockedCorrection(pendingCorrection);
      // Non-null retains the draft and attachments. ActionNotice owns the
      // durable message until the original intent is resolved or released.
      complete(err instanceof UnconfirmedAction ? '' : describeError(err));
      return;
    }
    complete(null);
    const ui = useUiStore.getState();
    if (draftRevision.current === submittedRevision && !isComposingRef.current
      && ui.draftRevisionBySession[sessionId] === storedRevision
      && (ui.draftBySession[sessionId] ?? '') === serialized.text) {
      if (editorRef.current === el) resetEditor();
      setStoredDraft(sessionId, '');
    }
    if (!goal && allSkills.length > 0 && editorRef.current === el) refreshSkills(sessionId);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isComposingRef.current || isImeComposing(e)) return;

    if (slashTrigger !== null && paletteData.flat.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setPaletteIndex(i => (i + 1) % paletteData.flat.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setPaletteIndex(i => (i - 1 + paletteData.flat.length) % paletteData.flat.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const item = paletteData.flat[paletteIndex];
        if (item) handleSelectSlash(item);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        slashNodeRef.current = null;
        setSlashTrigger(null);
        return;
      }
    } else if (slashTrigger !== null && e.key === 'Escape') {
      e.preventDefault();
      slashNodeRef.current = null;
      setSlashTrigger(null);
      return;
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
        mentionNodeRef.current = null;
        setMentionQuery(null);
        return;
      }
    }

    if (e.key === 'Backspace' && editorRef.current) {
      if (tryDeleteTokenBeforeCaret(editorRef.current)) {
        e.preventDefault();
        syncFromEditorDom();
        syncTriggersFromCaret();
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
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
      return;
    }
    // Strip rich HTML formatting on text paste so only clean plain text enters the editor
    const plain = e.clipboardData.getData('text/plain');
    if (plain) {
      e.preventDefault();
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && editorRef.current?.contains(sel.getRangeAt(0).startContainer)) {
        const range = sel.getRangeAt(0);
        range.deleteContents();
        const node = document.createTextNode(plain);
        range.insertNode(node);
        range.setStartAfter(node);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        syncFromEditorDom();
        syncTriggersFromCaret();
      }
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

  const utilizationPct = lastBudget && inputUsagePercent(lastBudget.inputTokens, lastBudget.availableInputTokens);

  const attachmentHint = uploadedAttachments.length === 0 ? null
    : isRunning ? '改航不支持附件。请等本轮结束后发送，或先从消息移除附件。'
    : /^\/goal\s+\S/i.test(text.trim()) ? '创建目标不支持附件。请先从消息移除附件，或改为普通消息。'
    : null;
  const canSubmit = Boolean(
    sessionId && !busy && !uploading && !isCompacting && !attachmentHint && !failures.length
      && (isRunning || !pendingCorrection)
      && (!isEditorEmpty || uploadedAttachments.length > 0),
  );
  const currentPermMode: PermissionMode = sessionPermissions?.mode ?? 'ask';
  const currentPermMeta = PERMISSION_MODES.find(m => m.id === currentPermMode) ?? PERMISSION_MODES[1]!;
  const restriction = commandRestriction(info?.sandboxAvailable);
  const showSlashPopover = slashTrigger !== null && (paletteData.flat.length > 0 || slashTrigger.mode === 'skill_only');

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

        {/* 100-Skill-Scale Command & `/skill:` Fuzzy Picker Popover */}
        {showSlashPopover && slashTrigger && (
          <div
            data-slash-popover
            data-slash-mode={slashTrigger.mode}
            className="absolute left-0 right-0 bottom-full mb-2 z-30 rounded-[10px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-elevated)] shadow-[var(--hh-shadow-lg)] overflow-hidden hh-animate-in"
          >
            {/* Dedicated `/skill:` Header with Count + Source Filter Tabs */}
            {slashTrigger.mode === 'skill_only' && (
              <div className="px-3 py-2 border-b border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--hh-text-secondary)]">
                  <Compass className="w-3.5 h-3.5 text-[var(--hh-link)]" />
                  <span>技能检索</span>
                  <span className="tabular-nums text-[var(--hh-text-tertiary)]">
                    {paletteData.totalSkillMatches} / {paletteData.totalSkillsInScope}
                  </span>
                </div>
                <div className="flex items-center gap-1" data-skill-filter-tabs>
                  {SOURCE_FILTERS.map(f => (
                    <button
                      key={f.id}
                      type="button"
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => {
                        setSkillFilter(f.id);
                        setPaletteIndex(0);
                      }}
                      className={clsx(
                        'px-2 py-0.5 rounded-[5px] text-[11px] cursor-pointer transition-colors',
                        skillFilter === f.id
                          ? 'bg-[var(--hh-link-bg)] text-[var(--hh-link)] font-medium'
                          : 'text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]',
                      )}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="p-1.5 max-h-72 overflow-y-auto">
              {/* Built-in Commands Group */}
              {paletteData.builtins.length > 0 && (
                <div>
                  <div className="px-2.5 py-1 text-[11px] font-medium text-[var(--hh-text-tertiary)]">
                    快捷指令
                  </div>
                  {paletteData.builtins.map((item, idx) => (
                    <button
                      key={item.id}
                      ref={idx === paletteIndex ? activeOptionRef : null}
                      type="button"
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => handleSelectSlash(item)}
                      className={clsx(
                        'w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-[6px] text-left text-[13px] cursor-pointer',
                        idx === paletteIndex
                          ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)]'
                          : 'hover:bg-[var(--hh-bg-hover)] text-[var(--hh-text-primary)]',
                      )}
                    >
                      <span className="text-[var(--hh-text-secondary)] shrink-0">{item.icon}</span>
                      <span className="font-mono text-[12px] font-medium shrink-0">{item.label}</span>
                      <span className="text-[12px] text-[var(--hh-text-tertiary)] truncate">{item.description}</span>
                    </button>
                  ))}
                </div>
              )}

              {/* Skills Group */}
              {paletteData.skills.length > 0 && (
                <div className={clsx(paletteData.builtins.length > 0 && 'mt-1.5 pt-1.5 border-t border-[var(--hh-border)]')}>
                  {slashTrigger.mode !== 'skill_only' && (
                    <div className="px-2.5 py-1 flex items-center justify-between text-[11px] font-medium text-[var(--hh-text-tertiary)]">
                      <span>技能</span>
                      <span className="tabular-nums">共 {skills.length} 项</span>
                    </div>
                  )}
                  {paletteData.skills.map((item, sIdx) => {
                    const flatIdx = paletteData.builtins.length + sIdx;
                    const alreadyMounted = inlineSkills.includes(item.skill.name);
                    return (
                      <button
                        key={item.id}
                        ref={flatIdx === paletteIndex ? activeOptionRef : null}
                        type="button"
                        data-slash-skill={item.skill.name}
                        onMouseDown={e => e.preventDefault()}
                        onClick={() => handleSelectSlash(item)}
                        className={clsx(
                          'w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[6px] text-left cursor-pointer',
                          flatIdx === paletteIndex
                            ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)]'
                            : 'hover:bg-[var(--hh-bg-hover)] text-[var(--hh-text-primary)]',
                        )}
                      >
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <Compass className="w-3.5 h-3.5 text-[var(--hh-link)] shrink-0 opacity-85" />
                          <span className="shrink-0">
                            <HighlightedSkillName name={item.skill.name} matchedIndices={item.matchedIndices} />
                          </span>
                          <span className="text-[12px] text-[var(--hh-text-tertiary)] truncate">
                            {item.skill.description || '可用技能'}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0 text-[11px]">
                          {item.skill.activated && (
                            <span className="px-1.5 py-[1px] rounded-[4px] bg-[var(--hh-ok-bg)] text-[var(--hh-ok)]">
                              已激活
                            </span>
                          )}
                          {alreadyMounted && (
                            <span className="inline-flex items-center gap-0.5 text-[var(--hh-link)] font-medium">
                              <Check className="w-3 h-3" /> 已选
                            </span>
                          )}
                          <span className="text-[var(--hh-text-tertiary)]">
                            {formatSkillSource(item.skill.source)}
                          </span>
                        </div>
                      </button>
                    );
                  })}

                  {paletteData.truncatedSkills > 0 && (
                    <div className="px-2.5 py-1.5 text-[11px] text-[var(--hh-text-tertiary)] flex items-center justify-between">
                      <span>还有 {paletteData.truncatedSkills} 个技能未展开</span>
                      <span className="font-mono">输入 /skill: 名称或缩写继续筛选</span>
                    </div>
                  )}
                </div>
              )}

              {/* Empty Match State in `/skill:` Mode */}
              {slashTrigger.mode === 'skill_only' && paletteData.skills.length === 0 && (
                <div className="px-3 py-5 text-center text-[12px] text-[var(--hh-text-tertiary)] space-y-1.5">
                  <div>
                    未找到匹配{slashTrigger.query ? `「${slashTrigger.query}」` : ''}的技能
                  </div>
                  {skillFilter !== 'all' && (
                    <button
                      type="button"
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => setSkillFilter('all')}
                      className="text-[var(--hh-link)] hover:underline cursor-pointer"
                    >
                      切换到「全部」范围
                    </button>
                  )}
                </div>
              )}
            </div>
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
                  ref={idx === paletteIndex ? activeOptionRef : null}
                  type="button"
                  onMouseDown={e => e.preventDefault()}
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

          {/* Binary Uploaded/Pasted Attachments Strip (Skills & @files stay inline inside the sentence!) */}
          {uploadedAttachments.length > 0 && (
            <div
              className="flex items-center gap-1.5 flex-nowrap overflow-x-auto no-scrollbar px-3 pt-2.5 pb-0.5"
              data-composer-attachments
            >
              {uploadedAttachments.map(file => {
                const isImage = file.format === 'image' && sessionId !== null;
                return (
                <span
                  key={file.fileId}
                  className="inline-flex items-center gap-1.5 shrink-0 max-w-[220px] pl-1.5 pr-1 py-0.5 rounded-[6px] border border-[var(--hh-accent-border)] bg-[var(--hh-accent-soft)] text-[12px] text-[var(--hh-accent)] transition-colors"
                >
                  {isImage ? (
                    <img
                      src={sessionFileContentUrl(sessionId, file.fileId)}
                      alt={file.originalName}
                      className="w-4 h-4 rounded-[3px] object-cover shrink-0 border border-[var(--hh-border)]"
                    />
                  ) : (
                    <FileTypeIcon
                      path={file.originalName}
                      className="w-3 h-3 shrink-0 opacity-90"
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      if (sessionId) openWorkbenchTab(sessionId, 'sources');
                    }}
                    className="font-mono text-[12px] font-medium truncate hover:underline cursor-pointer"
                    title={`${file.originalName} · ${formatBytes(file.sizeBytes)} · 随普通消息发送`}
                  >
                    {file.originalName}
                  </button>
                  <button
                    type="button"
                    aria-label={`从消息移除 ${file.originalName}`}
                    title="从消息移除，文件仍保留在会话来源中"
                    disabled={busy}
                    onClick={() => { if (sessionId) useComposerDrafts.getState().detach(sessionId, file.fileId); }}
                    className="p-0.5 rounded hover:bg-[var(--hh-link-bg-hover)] opacity-65 hover:opacity-100 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0 transition-opacity"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
                );
              })}
            </div>
          )}

          {/* Main Inline-Tokenized Input Area */}
          <div className="px-3.5 pt-3 pb-1.5 relative">
            {isEditorEmpty && (
              <div
                aria-hidden="true"
                className="pointer-events-none select-none absolute left-3.5 right-3.5 top-3 text-[14px] leading-6 text-[var(--hh-text-tertiary)] truncate"
              >
                {!sessionId
                  ? '请先创建或选择会话…'
                  : isRunning
                    ? '输入内容以调整方向…'
                    : '输入任务，用 / 插入技能、@ 插入文件…'}
              </div>
            )}
            <div
              ref={editorRef}
              role="textbox"
              aria-multiline="true"
              aria-label="消息输入框"
              data-composer-input
              contentEditable={Boolean(sessionId && !isCompacting)}
              suppressContentEditableWarning
              onInput={() => {
                syncFromEditorDom();
                syncTriggersFromCaret();
              }}
              onClick={syncTriggersFromCaret}
              onKeyUp={e => {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
                  syncTriggersFromCaret();
                }
              }}
              onCompositionStart={() => { isComposingRef.current = true; }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
                syncFromEditorDom();
                syncTriggersFromCaret();
              }}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              className={clsx(
                'w-full min-h-[28px] max-h-[200px] overflow-y-auto bg-transparent text-[14px] text-[var(--hh-text-primary)] leading-6 whitespace-pre-wrap break-words focus:outline-none',
                (!sessionId || isCompacting) && 'opacity-50 cursor-not-allowed',
              )}
            />
          </div>

          {attachmentHint && (
            <div data-composer-attachment-hint role="status" className="px-3.5 pb-1.5 text-[12px] text-[var(--hh-text-secondary)]">
              {attachmentHint}
            </div>
          )}
          {failures.length > 0 && (
            <div role="alert" data-composer-upload-error className="px-3.5 pb-1.5 text-[12px] text-[var(--hh-err)]">
              <div className="max-h-20 overflow-y-auto break-words">
                {failures.map((message, index) => <p key={index}>{message}</p>)}
              </div>
              <button
                type="button"
                disabled={uploading}
                className="underline cursor-pointer disabled:opacity-50"
                onClick={() => { if (sessionId) useComposerDrafts.getState().dismissFailures(sessionId); }}
              >
                已知晓，保留已上传的附件
              </button>
            </div>
          )}
          {pendingCorrection && pendingCorrection === blockedCorrection && (
            <div role="alert" className="px-3.5 text-[12px] text-[var(--hh-err)]">
              本次没有发送。原任务或草稿已变化。
            </div>
          )}
          {sessionId && pendingCorrection && <ActionNotice id={sessionId} action="steer" requestId={pendingCorrection} />}
          {sessionId && pendingCompact && <ActionNotice id={sessionId} action="compact" requestId={pendingCompact} />}
          {(error || sendError) && (
            <div role="alert" className="px-3.5 pb-1.5 text-[12px] text-[var(--hh-err)]">
              {error || sendError}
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
                        · {settings.provider.reasoningEffort === 'low' ? '低' : settings.provider.reasoningEffort === 'medium' ? '中' : settings.provider.reasoningEffort === 'high' ? '高' : '最大'}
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

              {/* Permission Mode Switcher */}
              {sessionId && (
                <Popover.Root open={permPopoverOpen} onOpenChange={setPermPopoverOpen}>
                  <Popover.Trigger asChild>
                    <button
                      type="button"
                      data-permission-mode-switcher
                      data-permission-mode={currentPermMode}
                      title={`当前权限模式：${currentPermMeta.label} — ${currentPermMeta.desc}`}
                      className={clsx(
                        'inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[12px] cursor-pointer shrink-0 transition-colors hover:bg-[var(--hh-bg-hover)]',
                        currentPermMode === 'plan'
                          ? 'text-[var(--hh-link)]'
                          : currentPermMode === 'sandbox-auto'
                            ? 'text-[var(--hh-warn)]'
                            : 'text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)]',
                      )}
                    >
                      <Shield className="w-3.5 h-3.5 shrink-0" />
                      <span className="hidden @[440px]:inline">{currentPermMeta.shortLabel}</span>
                    </button>
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Content
                      align="start"
                      sideOffset={8}
                      className="z-50 w-[264px] rounded-[10px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-elevated)] p-2 shadow-[var(--hh-shadow-md)] space-y-1"
                    >
                      <div className="px-2 py-1 text-[11px] font-medium text-[var(--hh-text-tertiary)]">
                        会话权限模式
                      </div>
                      {PERMISSION_MODES.map(m => {
                        const active = currentPermMode === m.id;
                        const unavailable = m.id === 'sandbox-auto' ? restriction : null;
                        return (
                          <button
                            key={m.id}
                            type="button"
                            data-permission-option={m.id}
                            disabled={unavailable !== null}
                            onClick={() => {
                              setPermPopoverOpen(false);
                              void setPermissionMode(m.id, sessionId).catch(err => setError(describeError(err)));
                            }}
                            className={clsx(
                              'w-full text-left px-2 py-1.5 rounded-[6px] cursor-pointer disabled:cursor-not-allowed transition-colors flex items-start justify-between gap-2',
                              unavailable && 'bg-[var(--hh-bg-subtle)]',
                              active
                                ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)]'
                                : 'text-[var(--hh-text-secondary)] hover:bg-[var(--hh-bg-hover)] hover:text-[var(--hh-text-primary)]',
                            )}
                          >
                            <div className="min-w-0">
                              <div className="text-[12px] font-medium">{m.label}{unavailable && ' · 不可用'}</div>
                              <div className="text-[11px] text-[var(--hh-text-tertiary)] leading-snug">{unavailable ?? m.desc}</div>
                            </div>
                            {active && <Check className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[var(--hh-accent)]" />}
                          </button>
                        );
                      })}
                      <div className="pt-1 border-t border-[var(--hh-border)]">
                        <button
                          type="button" data-permission-rules-open
                          onClick={() => { setPermPopoverOpen(false); setRulesOpen(true); }}
                          className="w-full text-left px-2 py-1.5 rounded-[6px] cursor-pointer text-[12px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]"
                        >
                          查看规则与撤销授权
                        </button>
                      </div>
                    </Popover.Content>
                  </Popover.Portal>
                </Popover.Root>
              )}
              {sessionId && rulesOpen && (
                <PermissionRulesDialog sessionId={sessionId} onClose={() => setRulesOpen(false)} />
              )}

              {/* Context Compact Action */}
              <button
                type="button"
                disabled={!sessionId || isActive || submittingCompact}
                onClick={() => { void handleCompact(); }}
                data-composer-compact
                aria-label={pendingCompact ? '沿用原编号重试压缩' : '压缩上下文'}
                title={
                  lastBudget
                    ? `上下文已用 ${formatTokens(lastBudget.inputTokens)} / ${formatTokens(lastBudget.availableInputTokens)} · 点击压缩`
                    : '压缩上下文'
                }
                className="inline-flex items-center gap-1 h-7 px-2 rounded-[6px] text-[12px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] disabled:opacity-40 cursor-pointer shrink-0 transition-colors"
              >
                <Layers className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden @[380px]:inline">{isCompacting || submittingCompact ? '压缩中…' : pendingCompact ? '重试压缩' : '压缩'}</span>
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

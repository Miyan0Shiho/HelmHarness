import { useCallback, useEffect, useState } from 'react';
import {
  Sun,
  Moon,
  Laptop,
  RefreshCw,
  Trash2,
  Quote,
  Plus,
} from 'lucide-react';
import { clsx } from 'clsx';
import {
  createMemoryNote,
  deleteAllMemory,
  deleteMemoryNote,
  deleteMemoryOutput,
  editMemoryOutput,
  fetchMemoryNotes,
  fetchMemoryOutputDetail,
  fetchMemoryOutputs,
  fetchMemoryStatus,
  fetchSessionMemory,
  triggerMemoryConsolidation,
  updateMemoryConfig,
  updateSessionMemory,
} from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type {
  MemoryNote,
  MemoryStatusView,
  ProviderSettings,
  ReasoningEffort,
  SessionMemoryView,
  Stage1Output,
} from '../../api/types.ts';
import { useSessionsStore } from '../../stores/sessions-store.ts';
import { useSystemStore } from '../../stores/system-store.ts';
import { useUiStore, type ThemePreference } from '../../stores/ui-store.ts';
import { formatMemoryKind, formatTokenWindowHint } from '../../lib/format.ts';
import { Badge, Button, Input, ModalDialog, SelectField, Switch, Textarea } from '../ui/primitives.tsx';

export function GeneralSection() {
  const theme = useUiStore(s => s.theme);
  const setTheme = useUiStore(s => s.setTheme);
  const density = useUiStore(s => s.density);
  const setDensity = useUiStore(s => s.setDensity);
  const info = useSystemStore(s => s.info);

  const themes: { id: ThemePreference; label: string; icon: React.ReactNode }[] = [
    { id: 'light', label: '浅色', icon: <Sun className="w-3.5 h-3.5" /> },
    { id: 'dark', label: '深色', icon: <Moon className="w-3.5 h-3.5" /> },
    { id: 'system', label: '跟随系统', icon: <Laptop className="w-3.5 h-3.5" /> },
  ];

  return (
    <div className="space-y-6" data-settings-general>
      <div>
        <h2 className="text-[18px] font-semibold m-0 tracking-tight">通用与外观</h2>
        <p className="text-[13px] text-[var(--hh-text-secondary)] mt-1 m-0">
          界面外观、阅读密度与常用快捷键。
        </p>
      </div>

      <div className="divide-y divide-[var(--hh-border)] border-t border-[var(--hh-border)]">
        <section className="py-4 flex items-center justify-between gap-4 flex-wrap">
          <div>
            <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">主题</div>
            <div className="text-[12px] text-[var(--hh-text-tertiary)] mt-0.5">切换界面深浅配色</div>
          </div>
          <div className="inline-flex items-center p-0.5 rounded-[7px] bg-[var(--hh-bg-subtle)] border border-[var(--hh-border)]">
            {themes.map(item => (
              <button
                key={item.id}
                type="button"
                data-theme-option={item.id}
                onClick={() => setTheme(item.id)}
                className={clsx(
                  'inline-flex items-center gap-1.5 py-1 px-2.5 rounded-[5px] text-[12px] font-medium cursor-pointer transition-colors',
                  theme === item.id
                    ? 'bg-[var(--hh-bg-surface)] text-[var(--hh-text-primary)] shadow-[var(--hh-shadow-sm)]'
                    : 'text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)]',
                )}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="py-4 flex items-center justify-between gap-4">
          <div>
            <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">阅读密度</div>
            <div className="text-[12px] text-[var(--hh-text-tertiary)] mt-0.5">调整对话流的行距与留白</div>
          </div>
          <div className="inline-flex items-center p-0.5 rounded-[7px] bg-[var(--hh-bg-subtle)] border border-[var(--hh-border)]">
            <button
              type="button"
              onClick={() => setDensity('comfortable')}
              className={clsx(
                'px-3 py-1 rounded-[5px] text-[12px] font-medium cursor-pointer transition-colors',
                density === 'comfortable'
                  ? 'bg-[var(--hh-bg-surface)] text-[var(--hh-text-primary)] shadow-[var(--hh-shadow-sm)]'
                  : 'text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)]',
              )}
            >
              标准
            </button>
            <button
              type="button"
              onClick={() => setDensity('compact')}
              className={clsx(
                'px-3 py-1 rounded-[5px] text-[12px] font-medium cursor-pointer transition-colors',
                density === 'compact'
                  ? 'bg-[var(--hh-bg-surface)] text-[var(--hh-text-primary)] shadow-[var(--hh-shadow-sm)]'
                  : 'text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)]',
              )}
            >
              紧凑
            </button>
          </div>
        </section>

        {info && (
          <section className="py-4 space-y-3 text-[12px]">
            <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">本机服务</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-y-2.5 gap-x-8 text-[var(--hh-text-secondary)]">
              <div className="space-y-0.5">
                <div className="text-[11px] text-[var(--hh-text-tertiary)]">默认工作区</div>
                <div className="font-mono text-[var(--hh-text-primary)] break-all">{info.defaultWorkspace}</div>
              </div>
              <div className="space-y-0.5">
                <div className="text-[11px] text-[var(--hh-text-tertiary)]">当前模型</div>
                <div className="font-mono text-[var(--hh-text-primary)]">{info.model}</div>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[var(--hh-text-tertiary)]">运行模式</span>
                <Badge tone={info.demo ? 'warn' : 'ok'}>{info.demo ? '演示模式' : '本地服务'}</Badge>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[var(--hh-text-tertiary)]">密钥状态</span>
                <Badge tone={info.configured ? 'ok' : 'warn'}>{info.configured ? '已配置' : '未配置'}</Badge>
              </div>
            </div>
          </section>
        )}

        <section className="py-4 space-y-3 text-[12px]">
          <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">快捷键</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-y-2 gap-x-8 text-[var(--hh-text-secondary)]">
            <div className="flex items-center justify-between"><span>收起/展开左侧栏</span><kbd className="px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-bg-muted)] text-[11px]">⌘B</kbd></div>
            <div className="flex items-center justify-between"><span>收起/展开工作台</span><kbd className="px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-bg-muted)] text-[11px]">⌘⇧B</kbd></div>
            <div className="flex items-center justify-between"><span>打开设置</span><kbd className="px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-bg-muted)] text-[11px]">⌘,</kbd></div>
            <div className="flex items-center justify-between"><span>发送 / 换行</span><kbd className="px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-bg-muted)] text-[11px]">Enter / ⇧Enter</kbd></div>
          </div>
        </section>
      </div>
    </div>
  );
}

const EFFORT_OPTIONS: readonly { readonly value: ReasoningEffort; readonly label: string }[] = [
  { value: 'low', label: '低 · 响应更快' },
  { value: 'high', label: '高 · 深入推理' },
  { value: 'max', label: '最大 · 深度规划' },
];

export function ModelSection() {
  const settings = useSystemStore(s => s.settings);
  const info = useSystemStore(s => s.info);
  const saveSettings = useSystemStore(s => s.saveSettings);
  const refresh = useSystemStore(s => s.refresh);

  const [form, setForm] = useState<ProviderSettings | null>(settings?.provider ?? null);
  const [keyInput, setKeyInput] = useState('');
  const [busy, setBusy] = useState<'save' | 'clear' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (settings) setForm({ ...settings.provider });
  }, [settings]);

  const handleSave = async () => {
    if (!form || !settings) return;
    const prev = settings;
    setBusy('save'); setError(null); setNotice(null);
    try {
      const next = await saveSettings({
        provider: {
          baseUrl: form.baseUrl.trim(),
          model: form.model.trim(),
          reasoningEffort: form.reasoningEffort,
          contextWindow: Number(form.contextWindow),
          maxOutputTokens: Number(form.maxOutputTokens),
        },
        ...(keyInput.trim() ? { apiKey: keyInput.trim() } : {}),
      });
      const originChanged = prev.provider.baseUrl !== next.provider.baseUrl;
      setKeyInput('');
      setNotice(
        prev.hasApiKey && !next.hasApiKey && originChanged
          ? '服务地址已变更，请重新填写该地址对应的 API 密钥。'
          : '设置已保存，将在下一次对话生效。',
      );
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  const handleClear = async () => {
    setBusy('clear'); setError(null); setNotice(null);
    try {
      await saveSettings({ apiKey: null });
      setKeyInput('');
      setNotice('已清除本地保存的 API 密钥。');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  if (!form || !settings) {
    return (
      <div className="space-y-2 text-[12px] text-[var(--hh-text-secondary)]">
        正在读取模型配置… <Button size="xs" onClick={() => { void refresh(); }}>重试</Button>
      </div>
    );
  }

  const credLabel = !settings.hasApiKey
    ? '未配置'
    : settings.credentialSource === 'saved'
      ? '已保存在本机'
      : '来自环境变量';

  return (
    <div className="space-y-6" data-settings-model>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-[18px] font-semibold m-0 tracking-tight">模型与密钥</h2>
          <p className="text-[13px] text-[var(--hh-text-secondary)] mt-1 m-0">
            配置模型服务地址、密钥与推理参数。
          </p>
        </div>
        {info?.demo && <Badge tone="warn">演示模式</Badge>}
      </div>

      {!settings.hasApiKey && !info?.demo && (
        <div className="pl-3 border-l-2 border-[var(--hh-warn)] py-1 text-[12px] text-[var(--hh-warn)]">
          尚未配置 API 密钥，保存后即可开始对话。
        </div>
      )}

      <div className="divide-y divide-[var(--hh-border)] border-t border-[var(--hh-border)]">
        <section className="py-5 space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="hh-origin" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">服务地址</label>
            <Input
              id="hh-origin"
              data-setting-origin
              value={form.baseUrl}
              onChange={e => setForm({ ...form, baseUrl: e.target.value })}
              placeholder="https://api.deepseek.com"
            />
            <p className="m-0 text-[11px] text-[var(--hh-text-tertiary)]">更改地址后需重新绑定密钥</p>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label htmlFor="hh-apikey" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">API 密钥</label>
              <Badge tone={settings.hasApiKey ? 'ok' : 'neutral'}>{credLabel}</Badge>
            </div>
            <div className="flex items-center gap-2">
              <Input
                id="hh-apikey"
                data-setting-apikey
                type="password"
                autoComplete="new-password"
                value={keyInput}
                onChange={e => setKeyInput(e.target.value)}
                placeholder={settings.hasApiKey ? '已保存，输入新密钥可替换' : '输入 API 密钥'}
              />
              <Button
                size="md"
                variant="outline"
                data-setting-clear-key
                disabled={busy !== null || !settings.hasApiKey}
                onClick={() => { void handleClear(); }}
              >
                {busy === 'clear' ? '清除中…' : '清除密钥'}
              </Button>
            </div>
          </div>
        </section>

        <section className="py-5 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label htmlFor="hh-model" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">模型名称</label>
              <Input
                id="hh-model"
                data-setting-model
                value={form.model}
                onChange={e => setForm({ ...form, model: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="hh-effort" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">默认推理强度</label>
              <SelectField
                id="hh-effort"
                dataAttr="data-setting-effort"
                value={form.reasoningEffort}
                onValueChange={val => setForm({ ...form, reasoningEffort: val })}
                options={EFFORT_OPTIONS}
              />
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor="hh-ctx" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">上下文窗口</label>
                {form.contextWindow > 0 && (
                  <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
                    {formatTokenWindowHint(form.contextWindow)} tokens
                  </span>
                )}
              </div>
              <Input
                id="hh-ctx"
                type="number"
                value={form.contextWindow}
                onChange={e => setForm({ ...form, contextWindow: Number(e.target.value) })}
                className="tabular-nums"
              />
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor="hh-maxout" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">最大输出上限</label>
                {form.maxOutputTokens > 0 && (
                  <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
                    {formatTokenWindowHint(form.maxOutputTokens)} tokens
                  </span>
                )}
              </div>
              <Input
                id="hh-maxout"
                type="number"
                value={form.maxOutputTokens}
                onChange={e => setForm({ ...form, maxOutputTokens: Number(e.target.value) })}
                className="tabular-nums"
              />
            </div>
          </div>

          {error && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}
          {notice && <div role="status" className="text-[12px] text-[var(--hh-ok)]">{notice}</div>}

          <div className="flex justify-end pt-2">
            <Button size="md" variant="primary" data-setting-save disabled={busy !== null} onClick={() => { void handleSave(); }}>
              {busy === 'save' ? '保存中…' : '保存更改'}
            </Button>
          </div>
        </section>
      </div>
    </div>
  );
}

const NOTE_KIND_OPTIONS = [
  { value: 'remember', label: '记住' },
  { value: 'correct', label: '纠正' },
  { value: 'forget', label: '遗忘' },
] as const;

export function MemorySection() {
  const sessions = useSessionsStore(s => s.sessions);
  const activeSessionId = useSessionsStore(s => s.activeSessionId);
  const [selectedSessionId, setSelectedSessionId] = useState(activeSessionId ?? sessions[0]?.sessionId ?? '');
  const [status, setStatus] = useState<MemoryStatusView | null>(null);
  const [sessionMem, setSessionMem] = useState<SessionMemoryView | null>(null);
  const [outputs, setOutputs] = useState<Stage1Output[]>([]);
  const [notes, setNotes] = useState<MemoryNote[]>([]);
  const [quoteDetail, setQuoteDetail] = useState<{ sessionId: string; quotes: { messageIndex: number; text: string }[] } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [noteKind, setNoteKind] = useState<'remember' | 'forget' | 'correct'>('remember');
  const [noteText, setNoteText] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [st, outRes, noteRes] = await Promise.all([
        fetchMemoryStatus(),
        fetchMemoryOutputs(),
        fetchMemoryNotes(),
      ]);
      setStatus(st);
      setOutputs(outRes.outputs);
      setNotes(noteRes.notes);
      if (selectedSessionId) {
        const sm = await fetchSessionMemory(selectedSessionId).catch(() => null);
        setSessionMem(sm);
      } else {
        setSessionMem(null);
      }
      setError(null);
    } catch (err) {
      setError(describeError(err));
    }
  }, [selectedSessionId]);

  useEffect(() => { void load(); }, [load]);

  const toggleGlobal = async (patch: { enabled?: boolean; generate?: boolean; use?: boolean }) => {
    setBusy(true); setError(null); setNotice(null);
    try {
      const next = await updateMemoryConfig(patch);
      setStatus(next);
      setNotice('已更新长期记忆设置');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleSessionFlag = async (patch: { use?: boolean; generate?: boolean }) => {
    if (!selectedSessionId) return;
    setBusy(true); setError(null);
    try {
      const next = await updateSessionMemory(selectedSessionId, patch);
      setSessionMem(next);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const runConsolidate = async () => {
    setBusy(true); setError(null); setNotice(null);
    try {
      await triggerMemoryConsolidation(true);
      setNotice('已完成记忆整理');
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const addNote = async () => {
    if (!noteText.trim()) return;
    const projectScope = sessionMem?.scope.projectScope ?? outputs[0]?.projectScope ?? 'global';
    setBusy(true); setError(null);
    try {
      await createMemoryNote({
        projectScope,
        kind: noteKind,
        text: noteText.trim(),
        ...(selectedSessionId ? { sessionId: selectedSessionId } : {}),
      });
      setNoteText('');
      setNotice('已添加笔记');
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const sessionOptions = sessions.map(s => ({
    value: s.sessionId,
    label: s.title?.trim() || '未命名会话',
  }));

  return (
    <div className="space-y-6" data-settings-memory>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-[18px] font-semibold m-0 tracking-tight">长期记忆</h2>
          <p className="text-[13px] text-[var(--hh-text-secondary)] mt-1 m-0">
            按项目沉淀跨会话偏好与背景，可随时编辑或清除。
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="xs" variant="secondary" disabled={busy || !status?.config.enabled} onClick={() => { void runConsolidate(); }}>
            立即整理
          </Button>
          <Button size="xs" variant="ghost" onClick={() => { void load(); }} title="刷新">
            <RefreshCw className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>

      {error && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}
      {notice && <div role="status" className="text-[12px] text-[var(--hh-ok)]">{notice}</div>}

      {status && (
        <section className="py-4 border-t border-[var(--hh-border)] space-y-3.5">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">启用长期记忆</div>
              <div className="text-[12px] text-[var(--hh-text-tertiary)] tabular-nums mt-0.5">
                {status.counts.outputs} 条记忆 · {status.counts.notes} 条笔记
              </div>
            </div>
            <Switch
              aria-label="启用长期记忆"
              checked={status.config.enabled}
              disabled={busy}
              onCheckedChange={checked => { void toggleGlobal({ enabled: checked }); }}
            />
          </div>
          <div className="flex items-center gap-6 pt-1 text-[12px] text-[var(--hh-text-secondary)] flex-wrap">
            <label className="flex items-center gap-2 cursor-pointer">
              <Switch
                aria-label="允许自动整理"
                checked={status.config.generate}
                disabled={busy || !status.config.enabled}
                onCheckedChange={checked => { void toggleGlobal({ generate: checked }); }}
              />
              <span>空闲时自动提取</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <Switch
                aria-label="允许对话引用记忆"
                checked={status.config.use}
                disabled={busy || !status.config.enabled}
                onCheckedChange={checked => { void toggleGlobal({ use: checked }); }}
              />
              <span>对话时自动引用</span>
            </label>
          </div>
        </section>
      )}

      {/* Project Memory Summary by Session */}
      {sessions.length > 0 && (
        <section className="py-4 border-t border-[var(--hh-border)] space-y-3">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <span className="text-[13px] font-medium text-[var(--hh-text-primary)]">项目记忆摘要</span>
            <SelectField
              size="sm"
              className="w-56"
              value={selectedSessionId}
              onValueChange={setSelectedSessionId}
              options={sessionOptions}
              placeholder="选择会话"
            />
          </div>
          {sessionMem && (
            <>
              <div className="flex items-center gap-5 text-[12px] text-[var(--hh-text-secondary)] flex-wrap">
                <label className="flex items-center gap-2 cursor-pointer">
                  <Switch checked={sessionMem.flags.use} disabled={busy} onCheckedChange={v => { void toggleSessionFlag({ use: v }); }} />
                  <span>本会话使用记忆</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <Switch checked={sessionMem.flags.generate} disabled={busy} onCheckedChange={v => { void toggleSessionFlag({ generate: v }); }} />
                  <span>本会话参与提取</span>
                </label>
              </div>
              {sessionMem.summary ? (
                <pre className="m-0 p-3 rounded-[8px] border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] text-[12px] leading-relaxed whitespace-pre-wrap max-h-56 overflow-y-auto">
                  {sessionMem.summary.text}
                </pre>
              ) : (
                <div className="text-[12px] text-[var(--hh-text-tertiary)]">该项目暂无合并摘要</div>
              )}
            </>
          )}
        </section>
      )}

      {/* Extracted Memory Entries */}
      <section className="py-4 border-t border-[var(--hh-border)] space-y-2.5">
        <h3 className="text-[13px] font-medium text-[var(--hh-text-primary)] m-0">
          记忆条目 · {outputs.length}
        </h3>
        {outputs.length === 0 ? (
          <div className="py-2 text-[12px] text-[var(--hh-text-tertiary)]">暂无记录</div>
        ) : (
          <div className="divide-y divide-[var(--hh-border)]">
            {outputs.map(out => (
              <div key={out.sessionId} className="py-3 space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <span className="text-[13px] font-medium text-[var(--hh-text-primary)]">{out.slug || '会话记录'}</span>
                    <Badge tone="neutral">{out.provenance === 'user_edited' ? '已编辑' : '自动提取'}</Badge>
                    <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">引用 {out.usageCount} 次</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        void fetchMemoryOutputDetail(out.sessionId)
                          .then(d => setQuoteDetail({ sessionId: out.sessionId, quotes: d.sourceQuotes }))
                          .catch(err => setError(describeError(err)));
                      }}
                    >
                      <Quote className="w-3 h-3" /> 来源
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        setEditingId(out.sessionId);
                        setEditText(out.summary);
                      }}
                    >
                      编辑
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        setBusy(true);
                        void deleteMemoryOutput(out.sessionId).then(() => load()).finally(() => setBusy(false));
                      }}
                    >
                      <Trash2 className="w-3 h-3 text-[var(--hh-err)]" />
                    </Button>
                  </div>
                </div>

                {editingId === out.sessionId ? (
                  <div className="space-y-2">
                    <Textarea rows={4} value={editText} onChange={e => setEditText(e.target.value)} />
                    <div className="flex justify-end gap-2">
                      <Button size="xs" variant="ghost" onClick={() => setEditingId(null)}>取消</Button>
                      <Button
                        size="xs"
                        variant="primary"
                        disabled={busy}
                        onClick={() => {
                          setBusy(true);
                          void editMemoryOutput(out.sessionId, editText)
                            .then(() => { setEditingId(null); return load(); })
                            .catch(err => setError(describeError(err)))
                            .finally(() => setBusy(false));
                        }}
                      >
                        保存
                      </Button>
                    </div>
                  </div>
                ) : (
                  <p className="m-0 text-[12px] leading-relaxed text-[var(--hh-text-secondary)] whitespace-pre-wrap">{out.summary}</p>
                )}

                {quoteDetail?.sessionId === out.sessionId && (
                  <div className="p-2.5 rounded-[8px] bg-[var(--hh-bg-subtle)] border border-[var(--hh-border)] space-y-1 text-[12px]">
                    <div className="font-medium text-[var(--hh-text-primary)]">原始对话摘录</div>
                    {quoteDetail.quotes.length === 0 ? (
                      <div className="text-[var(--hh-text-tertiary)]">暂无摘录</div>
                    ) : (
                      quoteDetail.quotes.map((q, idx) => (
                        <div key={idx} className="text-[var(--hh-text-secondary)]">{q.text}</div>
                      ))
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Manual Notes */}
      <section className="py-4 border-t border-[var(--hh-border)] space-y-3">
        <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">手工笔记 · {notes.length}</div>
        <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
          <SelectField
            size="md"
            className="w-24 shrink-0"
            value={noteKind}
            onValueChange={v => setNoteKind(v as 'remember' | 'correct' | 'forget')}
            options={NOTE_KIND_OPTIONS}
          />
          <Input
            value={noteText}
            onChange={e => setNoteText(e.target.value)}
            placeholder="写下希望跨会话记住的规则或偏好…"
            className="flex-1"
            onKeyDown={e => { if (e.key === 'Enter') void addNote(); }}
          />
          <Button size="md" variant="primary" disabled={busy || !noteText.trim()} onClick={() => { void addNote(); }}>
            <Plus className="w-3.5 h-3.5" /> 添加
          </Button>
        </div>
        {notes.length > 0 && (
          <div className="divide-y divide-[var(--hh-border)]">
            {notes.map(n => {
              const kind = formatMemoryKind(n.kind);
              return (
                <div key={n.noteId} className="py-2.5 flex items-center justify-between gap-2 text-[12px]">
                  <div className="flex items-center gap-2 min-w-0">
                    <Badge tone={kind.tone}>{kind.label}</Badge>
                    <span className="text-[var(--hh-text-primary)] truncate">{n.text}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => { void deleteMemoryNote(n.noteId).then(() => load()); }}
                    className="p-1 rounded-[5px] hover:bg-[var(--hh-err-bg)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-err)] cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Danger Zone */}
      <section className="py-4 border-t border-[var(--hh-border)] flex items-center justify-between gap-3">
        <div>
          <div className="text-[13px] font-medium text-[var(--hh-err)]">清空全部记忆</div>
          <div className="text-[12px] text-[var(--hh-text-tertiary)] mt-0.5">删除所有记忆条目、摘要和笔记，不影响对话记录</div>
        </div>
        <Button size="sm" variant="danger" onClick={() => setConfirmClear(true)}>清空全部</Button>
      </section>

      <ModalDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title="清空全部长期记忆？"
        description="该操作会立即清除所有记忆条目与笔记，且无法撤销。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmClear(false)}>取消</Button>
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void deleteAllMemory()
                  .then(() => { setConfirmClear(false); setNotice('已清空全部长期记忆'); return load(); })
                  .catch(err => setError(describeError(err)))
                  .finally(() => setBusy(false));
              }}
            >
              确认清空
            </Button>
          </>
        }
      >
        <p className="m-0 text-[12px] text-[var(--hh-text-secondary)]">现有会话历史与工作区文件不会受到影响。</p>
      </ModalDialog>
    </div>
  );
}

import { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Sliders,
  Cpu,
  Brain,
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
import { useUiStore, type SettingsTab, type ThemePreference } from '../../stores/ui-store.ts';
import { Badge, Button, Input, ModalDialog, Select, Switch, Textarea } from '../ui/primitives.tsx';

export function GeneralSection() {
  const theme = useUiStore(s => s.theme);
  const setTheme = useUiStore(s => s.setTheme);
  const density = useUiStore(s => s.density);
  const setDensity = useUiStore(s => s.setDensity);
  const info = useSystemStore(s => s.info);

  const themes: { id: ThemePreference; label: string; icon: React.ReactNode }[] = [
    { id: 'light', label: '浅色', icon: <Sun className="w-4 h-4" /> },
    { id: 'dark', label: '深色', icon: <Moon className="w-4 h-4" /> },
    { id: 'system', label: '跟随系统', icon: <Laptop className="w-4 h-4" /> },
  ];

  return (
    <div className="space-y-6" data-settings-general>
      <div>
        <h2 className="text-base font-semibold m-0">通用与外观</h2>
        <p className="text-xs text-[var(--hh-text-secondary)] mt-1 m-0">
          配置本地界面主题、阅读密度与运行环境概览。偏好保存在当前浏览器本地。
        </p>
      </div>

      <div className="divide-y divide-[var(--hh-border)] border-y border-[var(--hh-border)]">
        <section className="py-4 flex items-center justify-between gap-4 flex-wrap">
          <div>
            <div className="text-[13.5px] font-medium">外观主题</div>
            <div className="text-xs text-[var(--hh-text-secondary)] mt-0.5">浅色暖灰纸感或深色石板模式。</div>
          </div>
          <div className="inline-flex items-center p-0.5 rounded-[7px] bg-[var(--hh-bg-subtle)]">
            {themes.map(item => (
              <button
                key={item.id}
                type="button"
                data-theme-option={item.id}
                onClick={() => setTheme(item.id)}
                className={clsx(
                  'inline-flex items-center gap-1.5 py-1 px-2.5 rounded-[5px] text-xs font-medium cursor-pointer transition-colors',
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
            <div className="text-[13.5px] font-medium">对话阅读密度</div>
            <div className="text-xs text-[var(--hh-text-secondary)] mt-0.5">紧凑模式可在单屏展示更多消息与工具轨迹。</div>
          </div>
          <div className="inline-flex items-center p-0.5 rounded-[7px] bg-[var(--hh-bg-subtle)]">
            <button
              type="button"
              onClick={() => setDensity('comfortable')}
              className={clsx('px-2.5 py-1 rounded-[5px] text-xs font-medium cursor-pointer', density === 'comfortable' ? 'bg-[var(--hh-bg-surface)] text-[var(--hh-text-primary)] shadow-[var(--hh-shadow-sm)]' : 'text-[var(--hh-text-tertiary)]')}
            >
              标准
            </button>
            <button
              type="button"
              onClick={() => setDensity('compact')}
              className={clsx('px-2.5 py-1 rounded-[5px] text-xs font-medium cursor-pointer', density === 'compact' ? 'bg-[var(--hh-bg-surface)] text-[var(--hh-text-primary)] shadow-[var(--hh-shadow-sm)]' : 'text-[var(--hh-text-tertiary)]')}
            >
              紧凑
            </button>
          </div>
        </section>

        {info && (
          <section className="py-4 space-y-2.5 text-xs">
            <div className="text-[13.5px] font-medium">本机服务信息</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-y-2 gap-x-6 text-[var(--hh-text-secondary)]">
              <div>默认工作区：<span className="font-mono text-[var(--hh-text-primary)] break-all">{info.defaultWorkspace}</span></div>
              <div>当前模型：<span className="font-mono text-[var(--hh-text-primary)]">{info.model}</span></div>
              <div className="flex items-center gap-2">运行模式：<Badge tone={info.demo ? 'warn' : 'ok'}>{info.demo ? '受控 Demo' : '本地生产'}</Badge></div>
              <div className="flex items-center gap-2">凭据状态：<Badge tone={info.configured ? 'ok' : 'warn'}>{info.configured ? '已就绪' : '未配置'}</Badge></div>
            </div>
          </section>
        )}

        <section className="py-4 space-y-2.5 text-xs">
          <div className="text-[13.5px] font-medium">快捷键</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-y-2 gap-x-8 text-[var(--hh-text-secondary)]">
            <div className="flex justify-between"><span>收起/展开左栏</span><kbd className="px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-bg-subtle)] text-[11px]">⌘B</kbd></div>
            <div className="flex justify-between"><span>收起/展开右侧工作台</span><kbd className="px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-bg-subtle)] text-[11px]">⌘⇧B</kbd></div>
            <div className="flex justify-between"><span>打开设置</span><kbd className="px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-bg-subtle)] text-[11px]">⌘,</kbd></div>
            <div className="flex justify-between"><span>发送 / 换行</span><kbd className="px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-bg-subtle)] text-[11px]">Enter / ⇧Enter</kbd></div>
          </div>
        </section>
      </div>
    </div>
  );
}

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
          ? '服务地址已更改，原 API key 已自动失效，请重新填写 API key。'
          : '模型设置已保存。空闲会话将在下一次请求生效。',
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
      setNotice('已清除本地保存的 API key。');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  if (!form || !settings) {
    return (
      <div className="space-y-2 text-xs text-[var(--hh-text-secondary)]">
        正在读取模型设置… <Button size="xs" onClick={() => { void refresh(); }}>重试</Button>
      </div>
    );
  }

  const credLabel = !settings.hasApiKey
    ? '未配置'
    : settings.credentialSource === 'saved'
      ? '已保存 · 本机'
      : '来自环境变量';

  return (
    <div className="space-y-5" data-settings-model>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold m-0">模型与凭据</h2>
          <p className="text-xs text-[var(--hh-text-secondary)] mt-1 m-0">
            API key 仅写入本机受保护文件且永不回显，并严格绑定服务地址（Origin）。
          </p>
        </div>
        {info?.demo && <Badge tone="warn">受控 Demo 模式</Badge>}
      </div>

      {!settings.hasApiKey && !info?.demo && (
        <div className="pl-3 border-l-2 border-[var(--hh-warn)] py-1 text-xs text-[var(--hh-warn)]">
          <strong>尚未配置 API key</strong> — 填写并保存后即可调用真实模型服务。
        </div>
      )}

      <div className="divide-y divide-[var(--hh-border)] border-y border-[var(--hh-border)]">
        <section className="py-5 space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="hh-origin" className="text-xs font-medium text-[var(--hh-text-secondary)]">服务地址（Base URL / Origin）</label>
            <Input
              id="hh-origin"
              data-setting-origin
              value={form.baseUrl}
              onChange={e => setForm({ ...form, baseUrl: e.target.value })}
              placeholder="https://api.deepseek.com"
            />
            <p className="m-0 text-[11px] text-[var(--hh-text-tertiary)]">更改服务地址后，原地址已保存的 API key 会自动失效，防止凭据误发。</p>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label htmlFor="hh-apikey" className="text-xs font-medium text-[var(--hh-text-secondary)]">API key（只写不回显）</label>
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
                placeholder={settings.hasApiKey ? '已保存；输入新 key 以替换' : '输入 API key'}
              />
              <Button
                size="sm"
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
              <label htmlFor="hh-model" className="text-xs font-medium text-[var(--hh-text-secondary)]">模型 ID</label>
              <Input
                id="hh-model"
                data-setting-model
                value={form.model}
                onChange={e => setForm({ ...form, model: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="hh-effort" className="text-xs font-medium text-[var(--hh-text-secondary)]">默认推理强度</label>
              <Select
                id="hh-effort"
                data-setting-effort
                value={form.reasoningEffort}
                onChange={e => setForm({ ...form, reasoningEffort: e.target.value as ReasoningEffort })}
              >
                <option value="low">low（低 · 响应快）</option>
                <option value="high">high（高 · 深入推理）</option>
                <option value="max">max（最大深度）</option>
              </Select>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="hh-ctx" className="text-xs font-medium text-[var(--hh-text-secondary)]">上下文窗口（tokens）</label>
              <Input
                id="hh-ctx"
                type="number"
                value={form.contextWindow}
                onChange={e => setForm({ ...form, contextWindow: Number(e.target.value) })}
                className="tabular-nums"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="hh-maxout" className="text-xs font-medium text-[var(--hh-text-secondary)]">最大输出预算（tokens）</label>
              <Input
                id="hh-maxout"
                type="number"
                value={form.maxOutputTokens}
                onChange={e => setForm({ ...form, maxOutputTokens: Number(e.target.value) })}
                className="tabular-nums"
              />
            </div>
          </div>

          {error && <div role="alert" className="text-xs text-[var(--hh-err)]">{error}</div>}
          {notice && <div role="status" className="text-xs text-[var(--hh-ok)]">{notice}</div>}

          <div className="flex justify-end">
            <Button variant="primary" data-setting-save disabled={busy !== null} onClick={() => { void handleSave(); }}>
              {busy === 'save' ? '保存中…' : '保存设置'}
            </Button>
          </div>
        </section>
      </div>
    </div>
  );
}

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
      setNotice('长期记忆配置已更新');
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
      setNotice('已触发整理与巩固流程');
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
      setNotice('已记录笔记');
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5" data-settings-memory>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-base font-semibold m-0">长期记忆</h2>
          <p className="text-xs text-[var(--hh-text-secondary)] mt-1 m-0">
            跨会话两阶段提取与巩固，按项目作用域隔离。历史记忆只作只读参考，不授予工具审批权限。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button size="xs" variant="secondary" disabled={busy || !status?.config.enabled} onClick={() => { void runConsolidate(); }}>
            立即整理巩固
          </Button>
          <Button size="xs" variant="ghost" onClick={() => { void load(); }}>
            <RefreshCw className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>

      {error && <div role="alert" className="text-xs text-[var(--hh-err)]">{error}</div>}
      {notice && <div role="status" className="text-xs text-[var(--hh-ok)]">{notice}</div>}

      {status && (
        <section className="py-4 border-y border-[var(--hh-border)] space-y-3">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-[13.5px] font-medium">启用长期记忆总开关</div>
              <div className="text-xs text-[var(--hh-text-secondary)] tabular-nums">
                条目 {status.counts.outputs} · 笔记 {status.counts.notes} · 作用域 {status.counts.scopes}
              </div>
            </div>
            <Switch
              aria-label="启用长期记忆"
              checked={status.config.enabled}
              disabled={busy}
              onCheckedChange={checked => { void toggleGlobal({ enabled: checked }); }}
            />
          </div>
          <div className="flex items-center gap-6 pt-2 text-xs">
            <label className="flex items-center gap-2 cursor-pointer">
              <Switch
                aria-label="允许后台提取"
                checked={status.config.generate}
                disabled={busy || !status.config.enabled}
                onCheckedChange={checked => { void toggleGlobal({ generate: checked }); }}
              />
              <span>允许空闲提取</span>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <Switch
                aria-label="允许读路径注入"
                checked={status.config.use}
                disabled={busy || !status.config.enabled}
                onCheckedChange={checked => { void toggleGlobal({ use: checked }); }}
              />
              <span>允许任务前注入摘要</span>
            </label>
          </div>
        </section>
      )}

      {/* Session scope & consolidated summary */}
      {sessions.length > 0 && (
        <section className="py-4 border-b border-[var(--hh-border)] space-y-3">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <span className="text-xs font-semibold text-[var(--hh-text-secondary)]">按会话查看作用域与合并摘要</span>
            <Select
              value={selectedSessionId}
              onChange={e => setSelectedSessionId(e.target.value)}
              className="max-w-xs h-7 text-xs"
            >
              {sessions.map(s => (
                <option key={s.sessionId} value={s.sessionId}>{s.title?.trim() || s.sessionId.slice(0, 12)}</option>
              ))}
            </Select>
          </div>
          {sessionMem && (
            <>
              <div className="flex items-center gap-4 text-xs">
                <label className="flex items-center gap-2 cursor-pointer">
                  <Switch checked={sessionMem.flags.use} disabled={busy} onCheckedChange={v => { void toggleSessionFlag({ use: v }); }} />
                  <span>本会话注入记忆</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <Switch checked={sessionMem.flags.generate} disabled={busy} onCheckedChange={v => { void toggleSessionFlag({ generate: v }); }} />
                  <span>本会话参与提取</span>
                </label>
              </div>
              {sessionMem.summary ? (
                <pre className="m-0 p-3 rounded-[6px] bg-[var(--hh-bg-subtle)] text-xs whitespace-pre-wrap max-h-56 overflow-y-auto">
                  {sessionMem.summary.text}
                </pre>
              ) : (
                <div className="text-xs text-[var(--hh-text-tertiary)]">该作用域暂无合并记忆摘要。</div>
              )}
            </>
          )}
        </section>
      )}

      {/* Stage 1 outputs */}
      <section className="space-y-2">
        <h3 className="text-[11px] font-semibold text-[var(--hh-text-tertiary)] uppercase tracking-wider m-0">
          提取记忆条目 ({outputs.length})
        </h3>
        {outputs.length === 0 ? (
          <div className="py-3 text-xs text-[var(--hh-text-tertiary)]">暂无提取条目。</div>
        ) : (
          <div className="divide-y divide-[var(--hh-border)] border-y border-[var(--hh-border)]">
            {outputs.map(out => (
              <div key={out.sessionId} className="py-3 space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-medium">{out.slug || out.sessionId.slice(0, 10)}</span>
                    <Badge tone="neutral">{out.provenance === 'user_edited' ? '已手改' : '自动提取'}</Badge>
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
                      <Quote className="w-3 h-3" /> 原话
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
                        保存修改
                      </Button>
                    </div>
                  </div>
                ) : (
                  <p className="m-0 text-xs text-[var(--hh-text-secondary)] whitespace-pre-wrap">{out.summary}</p>
                )}

                {quoteDetail?.sessionId === out.sessionId && (
                  <div className="p-2.5 rounded-lg bg-[var(--hh-bg-subtle)] border border-[var(--hh-border)] space-y-1 text-xs">
                    <div className="font-medium text-[var(--hh-text-primary)]">原始用户原话追溯</div>
                    {quoteDetail.quotes.length === 0 ? (
                      <div className="text-[var(--hh-text-tertiary)]">无可追溯原话</div>
                    ) : (
                      quoteDetail.quotes.map((q, idx) => (
                        <div key={idx} className="text-[var(--hh-text-secondary)]">#{q.messageIndex}: {q.text}</div>
                      ))
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Manual notes */}
      <section className="py-4 border-y border-[var(--hh-border)] space-y-3">
        <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--hh-text-tertiary)]">手工记忆笔记 ({notes.length})</div>
        <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
          <Select value={noteKind} onChange={e => setNoteKind(e.target.value as 'remember' | 'forget' | 'correct')} className="w-24 h-8 text-xs">
            <option value="remember">记住</option>
            <option value="correct">纠正</option>
            <option value="forget">遗忘</option>
          </Select>
          <Input value={noteText} onChange={e => setNoteText(e.target.value)} placeholder="输入希望 Agent 跨会话遵循的要点…" className="h-8 text-xs flex-1" />
          <Button size="xs" variant="primary" disabled={busy || !noteText.trim()} onClick={() => { void addNote(); }}>
            <Plus className="w-3 h-3" /> 添加
          </Button>
        </div>
        {notes.length > 0 && (
          <div className="divide-y divide-[var(--hh-border)]">
            {notes.map(n => (
              <div key={n.noteId} className="py-2 flex items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Badge tone={n.kind === 'forget' ? 'warn' : 'accent'}>{n.kind}</Badge>
                  <span className="truncate">{n.text}</span>
                </div>
                <button
                  type="button"
                  onClick={() => { void deleteMemoryNote(n.noteId).then(() => load()); }}
                  className="p-1 rounded hover:bg-[var(--hh-err-bg)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-err)] cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Danger zone */}
      <section className="py-4 flex items-center justify-between gap-3">
        <div>
          <div className="text-[13.5px] font-medium text-[var(--hh-err)]">清空全部长期记忆</div>
          <div className="text-xs text-[var(--hh-text-secondary)]">不可撤销地删除所有项目的提取条目、合并摘要与手工笔记。</div>
        </div>
        <Button size="sm" variant="danger" onClick={() => setConfirmClear(true)}>清空全部</Button>
      </section>

      <ModalDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title="确认清空全部长期记忆？"
        description="该操作会立即擦除所有作用域下的摘要、阶段记忆与笔记，且无法恢复。"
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
        <p className="m-0 text-xs text-[var(--hh-text-secondary)]">不影响既有聊天历史与工作区文件。</p>
      </ModalDialog>
    </div>
  );
}

const SETTINGS_TABS: readonly { readonly id: SettingsTab; readonly label: string; readonly icon: React.ReactNode }[] = [
  { id: 'general', label: '通用与外观', icon: <Sliders className="w-4 h-4" /> },
  { id: 'model', label: '模型与凭据', icon: <Cpu className="w-4 h-4" /> },
  { id: 'memory', label: '长期记忆', icon: <Brain className="w-4 h-4" /> },
];

export function SettingsPage() {
  const tab = useUiStore(s => s.settingsTab);
  const openView = useUiStore(s => s.openView);

  return (
    <div className="h-full flex flex-col bg-[var(--hh-bg-canvas)]" data-settings-page>
      <header className="h-11 px-4 border-b border-[var(--hh-border)] flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3">
          <Button size="xs" variant="ghost" data-back-to-chat onClick={() => openView('chat')}>
            <ArrowLeft className="w-3.5 h-3.5" />
            返回对话
          </Button>
          <span className="w-px h-3.5 bg-[var(--hh-border-strong)]" />
          <h1 className="text-[13.5px] font-semibold m-0">设置</h1>
        </div>
      </header>

      <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
        <nav className="md:w-48 p-2.5 border-b md:border-b-0 md:border-r border-[var(--hh-border)] flex md:flex-col gap-0.5 overflow-x-auto no-scrollbar shrink-0">
          {SETTINGS_TABS.map(item => (
            <button
              key={item.id}
              type="button"
              data-settings-tab={item.id}
              onClick={() => openView('settings', item.id)}
              className={clsx(
                'flex items-center gap-2 px-2.5 py-1.5 rounded-[6px] text-[12.5px] whitespace-nowrap cursor-pointer',
                tab === item.id
                  ? 'bg-[var(--hh-bg-active)] text-[var(--hh-accent)] font-medium'
                  : 'text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]',
              )}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </nav>

        <div className="flex-1 overflow-y-auto p-5 sm:p-7">
          <div className="max-w-2xl">
            {tab === 'general' && <GeneralSection />}
            {tab === 'model' && <ModelSection />}
            {tab === 'memory' && <MemorySection />}
          </div>
        </div>
      </div>
    </div>
  );
}

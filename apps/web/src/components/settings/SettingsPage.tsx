import { useCallback, useEffect, useRef, useState } from 'react';
import {
  RefreshCw,
  Trash2,
  Quote,
  Plus,
  Check,
  Copy,
  Eye,
  EyeOff,
  ChevronRight,
  RotateCcw,
  PlugZap,
  Search,
  Sparkles,
} from 'lucide-react';
import { clsx } from 'clsx';
import {
  createMemoryNote,
  deleteAllMemory,
  deleteMemoryNote,
  deleteMemoryOutput,
  editMemoryOutput,
  fetchAvailableModels,
  fetchMemoryNotes,
  fetchMemoryOutputDetail,
  fetchMemoryOutputs,
  fetchMemoryScopes,
  fetchMemoryStatus,
  fetchSessionMemory,
  searchMemory,
  testModelConnection,
  triggerMemoryConsolidation,
  updateMemoryConfig,
  updateSessionMemory,
} from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type {
  AvailableModelsView,
  MemoryNote,
  MemoryScope,
  MemoryStatusView,
  ModelTestResult,
  ProviderSettings,
  ReasoningEffort,
  SessionMemoryView,
  Stage1Output,
} from '../../api/types.ts';
import { useSessionsStore } from '../../stores/sessions-store.ts';
import { useSystemStore } from '../../stores/system-store.ts';
import { useUiStore, type ThemePreference } from '../../stores/ui-store.ts';
import { toast } from '../../stores/toast-store.ts';
import { formatMemoryKind, formatTokenWindowHint, isImeComposing } from '../../lib/format.ts';
import { Badge, Button, Input, ModalDialog, SelectField, Switch, Textarea } from '../ui/primitives.tsx';
import { MarkdownView } from '../chat/MarkdownView.tsx';
import { FreshSessionDialog } from './FreshSessionDialog.tsx';
import { commandRestriction } from '../../lib/command-sandbox.ts';

function ThemeThumbnail({ mode }: { readonly mode: ThemePreference }) {
  if (mode === 'system') {
    return (
      <div className="w-full h-14 rounded-[6px] border border-[var(--hh-border-strong)] overflow-hidden flex">
        <div className="w-1/2 h-full bg-[#ffffff] p-1.5 flex gap-1">
          <div className="w-3.5 h-full rounded-[2px] bg-[#f4f4f6]" />
          <div className="flex-1 space-y-1 pt-1">
            <div className="h-1.5 w-3/4 rounded-full bg-[#18181b]/80" />
            <div className="h-1 w-full rounded-full bg-[#18181b]/15" />
            <div className="h-1 w-2/3 rounded-full bg-[#18181b]/15" />
          </div>
        </div>
        <div className="w-1/2 h-full bg-[#111216] p-1.5 flex gap-1 border-l border-[var(--hh-border-strong)]">
          <div className="flex-1 space-y-1 pt-1">
            <div className="h-1.5 w-3/4 rounded-full bg-[#eceef2]/85" />
            <div className="h-1 w-full rounded-full bg-[#eceef2]/20" />
            <div className="h-1 w-2/3 rounded-full bg-[#eceef2]/20" />
          </div>
        </div>
      </div>
    );
  }
  const dark = mode === 'dark';
  return (
    <div
      className={clsx(
        'w-full h-14 rounded-[6px] border border-[var(--hh-border-strong)] overflow-hidden p-1.5 flex gap-1.5',
        dark ? 'bg-[#111216]' : 'bg-[#ffffff]',
      )}
    >
      <div className={clsx('w-6 h-full rounded-[3px] p-1 space-y-1', dark ? 'bg-[#16181e]' : 'bg-[#f4f4f6]')}>
        <div className={clsx('h-1 w-full rounded-full', dark ? 'bg-white/25' : 'bg-black/20')} />
        <div className={clsx('h-1 w-3/4 rounded-full', dark ? 'bg-white/12' : 'bg-black/10')} />
      </div>
      <div className="flex-1 flex flex-col justify-between py-0.5">
        <div className="space-y-1">
          <div className={clsx('h-1.5 w-2/3 rounded-full', dark ? 'bg-white/80' : 'bg-black/80')} />
          <div className={clsx('h-1 w-5/6 rounded-full', dark ? 'bg-white/20' : 'bg-black/15')} />
        </div>
        <div className={clsx('h-3 w-full rounded-[3px] border', dark ? 'bg-[#1b1e25] border-white/10' : 'bg-[#fafafa] border-black/10')} />
      </div>
    </div>
  );
}

export function GeneralSection() {
  const theme = useUiStore(s => s.theme);
  const setTheme = useUiStore(s => s.setTheme);
  const density = useUiStore(s => s.density);
  const setDensity = useUiStore(s => s.setDensity);
  const info = useSystemStore(s => s.info);
  const [copiedPath, setCopiedPath] = useState(false);

  const themes: { id: ThemePreference; label: string }[] = [
    { id: 'light', label: '浅色' },
    { id: 'dark', label: '深色' },
    { id: 'system', label: '跟随系统' },
  ];

  const copyWorkspace = async () => {
    if (!info?.defaultWorkspace) return;
    try {
      await navigator.clipboard.writeText(info.defaultWorkspace);
      setCopiedPath(true);
      toast.success('已复制默认工作区路径');
      setTimeout(() => setCopiedPath(false), 1500);
    } catch { /* ignore */ }
  };

  return (
    <div className="space-y-6" data-settings-general>
      <div>
        <h2 className="text-[18px] font-semibold m-0 tracking-tight">通用与外观</h2>
        <p className="text-[13px] text-[var(--hh-text-secondary)] mt-1 m-0">
          界面主题、阅读密度与常用快捷键。
        </p>
      </div>

      {/* Visual Theme Preview Cards */}
      <section className="rounded-[10px] border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)]/55 p-4 space-y-4">
        <div className="space-y-3">
          <div>
            <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">主题外观</div>
            <div className="text-[12px] text-[var(--hh-text-tertiary)] mt-0.5">选择界面配色风格</div>
          </div>
          <div className="grid grid-cols-3 gap-3 max-w-[440px]">
            {themes.map(item => {
              const active = theme === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-theme-option={item.id}
                  onClick={() => setTheme(item.id)}
                  className={clsx(
                    'group text-left p-2 rounded-[8px] border transition-colors cursor-pointer space-y-2',
                    active
                      ? 'border-[var(--hh-border-focus)] bg-[var(--hh-bg-surface)] shadow-[var(--hh-shadow-sm)]'
                      : 'border-[var(--hh-border)] hover:border-[var(--hh-border-strong)] bg-[var(--hh-bg-surface)]/70',
                  )}
                >
                  <ThemeThumbnail mode={item.id} />
                  <div className="flex items-center justify-between px-0.5">
                    <span className={clsx('text-[12px]', active ? 'font-medium text-[var(--hh-text-primary)]' : 'text-[var(--hh-text-secondary)]')}>
                      {item.label}
                    </span>
                    {active && <Check className="w-3.5 h-3.5 text-[var(--hh-text-primary)]" />}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="pt-4 border-t border-[var(--hh-border)] flex items-center justify-between gap-4">
          <div>
            <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">阅读密度</div>
            <div className="text-[12px] text-[var(--hh-text-tertiary)] mt-0.5">调整对话流的行距与留白</div>
          </div>
          <div className="inline-flex items-center p-0.5 rounded-[7px] bg-[var(--hh-bg-muted)]">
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
        </div>
      </section>

      {info && (
        <section className="rounded-[10px] border border-[var(--hh-border)] divide-y divide-[var(--hh-border)] text-[12px]">
          <div className="px-4 py-3 flex items-center justify-between gap-4">
            <span className="text-[var(--hh-text-secondary)] shrink-0">默认工作区</span>
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="font-mono text-[var(--hh-text-primary)] truncate max-w-[340px]" title={info.defaultWorkspace}>
                {info.defaultWorkspace}
              </span>
              <button
                type="button"
                onClick={() => { void copyWorkspace(); }}
                title="复制路径"
                className="p-1 rounded-[5px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer shrink-0"
              >
                {copiedPath ? <Check className="w-3.5 h-3.5 text-[var(--hh-ok)]" /> : <Copy className="w-3.5 h-3.5" />}
              </button>
            </div>
          </div>
          <div className="px-4 py-3 flex items-center justify-between gap-4">
            <span className="text-[var(--hh-text-secondary)]">当前模型</span>
            <span className="font-mono text-[var(--hh-text-primary)]">{info.demo ? '本地演示回复' : info.model}</span>
          </div>
          <div className="px-4 py-3 flex items-center justify-between gap-4">
            <span className="text-[var(--hh-text-secondary)]">运行状态</span>
            <div className="flex items-center gap-2">
              <Badge tone={info.demo ? 'warn' : 'ok'}>{info.demo ? '演示模式' : '本地服务'}</Badge>
              <Badge tone="neutral">{info.demo ? '无需密钥' : info.configured ? '已配置密钥' : '未配置密钥'}</Badge>
            </div>
          </div>
          <div className="px-4 py-3 flex items-center justify-between gap-4">
            <span className="text-[var(--hh-text-secondary)] shrink-0">命令执行</span>
            <span className="text-right">{commandRestriction(info.sandboxAvailable) ?? '已检测到 macOS 命令沙箱'}</span>
          </div>
        </section>
      )}

      <section className="space-y-2.5 text-[12px]">
        <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">快捷键</div>
        <div className="rounded-[10px] border border-[var(--hh-border)] px-4 py-3 grid grid-cols-1 sm:grid-cols-2 gap-y-2.5 gap-x-8 text-[var(--hh-text-secondary)]">
          <div className="flex items-center justify-between"><span>快速筛选会话</span><kbd className="px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-bg-muted)] text-[11px]">⌘K</kbd></div>
          <div className="flex items-center justify-between"><span>新建会话</span><kbd className="px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-bg-muted)] text-[11px]">⌘N</kbd></div>
          <div className="flex items-center justify-between"><span>收起/展开左侧栏</span><kbd className="px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-bg-muted)] text-[11px]">⌘B</kbd></div>
          <div className="flex items-center justify-between"><span>收起/展开工作台</span><kbd className="px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-bg-muted)] text-[11px]">⌘⇧B</kbd></div>
          <div className="flex items-center justify-between"><span>打开设置</span><kbd className="px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-bg-muted)] text-[11px]">⌘,</kbd></div>
          <div className="flex items-center justify-between"><span>发送 / 换行</span><kbd className="px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-bg-muted)] text-[11px]">Enter / ⇧Enter</kbd></div>
        </div>
      </section>
    </div>
  );
}

const DEEPSEEK_DEFAULT_BASE_URL = 'https://api.deepseek.com';

interface DeepSeekModelOption {
  readonly id: string;
  readonly label: string;
  readonly tag: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly vision: boolean;
}

const DEEPSEEK_MODELS: readonly DeepSeekModelOption[] = [
  {
    id: 'deepseek-flash',
    label: 'DeepSeek Flash',
    tag: '视觉多模态 · 1M',
    contextWindow: 1_048_576,
    maxOutputTokens: 8192,
    vision: true,
  },
  {
    id: 'deepseek-chat',
    label: 'DeepSeek Chat',
    tag: '通用主力 · 128K',
    contextWindow: 131_072,
    maxOutputTokens: 8192,
    vision: false,
  },
  {
    id: 'deepseek-reasoner',
    label: 'DeepSeek Reasoner',
    tag: '深度推理 · 128K',
    contextWindow: 131_072,
    maxOutputTokens: 65_536,
    vision: false,
  },
];

function hostFromUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

const EFFORT_SEGMENTS: readonly { readonly value: ReasoningEffort; readonly label: string; readonly hint: string }[] = [
  { value: 'low', label: '低', hint: '快速响应' },
  { value: 'medium', label: '中', hint: '均衡推理' },
  { value: 'high', label: '高', hint: '深入推理' },
  { value: 'max', label: '最大', hint: '深度规划' },
];

export function ModelSection() {
  const settings = useSystemStore(s => s.settings);
  const info = useSystemStore(s => s.info);
  const saveSettings = useSystemStore(s => s.saveSettings);
  const refresh = useSystemStore(s => s.refresh);

  const [form, setForm] = useState<ProviderSettings | null>(settings?.provider ?? null);
  const [keyInput, setKeyInput] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [busy, setBusy] = useState<'save' | 'clear' | 'test' | null>(null);
  const [savedHint, setSavedHint] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<ModelTestResult | null>(null);
  const [discoveredModels, setDiscoveredModels] = useState<AvailableModelsView | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [baseline, setBaseline] = useState(settings);
  const isDirty = Boolean(
    form &&
    baseline &&
    (keyInput.trim() !== '' ||
      form.baseUrl.trim() !== baseline.provider.baseUrl ||
      form.model.trim() !== baseline.provider.model ||
      (form.fastModel ?? '').trim() !== (baseline.provider.fastModel ?? '').trim() ||
      form.reasoningEffort !== baseline.provider.reasoningEffort ||
      Number(form.contextWindow) !== baseline.provider.contextWindow ||
      Number(form.maxOutputTokens) !== baseline.provider.maxOutputTokens),
  );

  const stale = Boolean(settings && baseline && settings.revision !== baseline.revision);
  useEffect(() => {
    if (!settings || isDirty || busy || baseline === settings) return;
    setBaseline(settings);
    setForm({ ...settings.provider });
  }, [settings, baseline, isDirty, busy]);

  useEffect(() => {
    setTestResult(null);
  }, [form?.baseUrl, keyInput, settings?.revision]);

  useEffect(() => {
    const abort = new AbortController();
    setDiscoveredModels(null);
    void fetchAvailableModels(abort.signal)
      .then(res => { if (!abort.signal.aborted) setDiscoveredModels(res); })
      .catch(() => {});
    return () => abort.abort();
  }, [settings?.revision, settings?.provider.baseUrl, settings?.hasApiKey]);

  const changeEndpoint = (baseUrl: string) => {
    if (!form) return;
    setForm({ ...form, baseUrl });
    if (!keyInput) return;
    setKeyInput('');
    setShowKey(false);
    setSavedHint('服务地址已编辑，请为新地址重新输入密钥');
  };

  const selectDeepSeekModel = (model: DeepSeekModelOption) => {
    if (!form) return;
    setSavedHint(null);
    setError(null);
    setForm({
      ...form,
      model: model.id,
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
    });
  };

  const handleReset = () => {
    if (!settings) return;
    setBaseline(settings);
    setForm({ ...settings.provider });
    setKeyInput('');
    setShowKey(false);
    setError(null);
    setSavedHint(null);
    setTestResult(null);
  };

  const handleTest = async () => {
    if (!form || stale || info?.demo) return;
    setBusy('test');
    setError(null);
    setTestResult(null);
    try {
      const res = await testModelConnection({
        baseUrl: form.baseUrl.trim(),
        ...(keyInput.trim() ? { apiKey: keyInput.trim() } : {}),
      });
      if (useSystemStore.getState().settings?.revision !== baseline?.revision) return;
      setTestResult(res);
      if (res.ok) {
        toast.success(`连接成功 · 延迟 ${res.latencyMs}ms`);
      } else {
        toast.error(res.error ?? '连接测试失败');
      }
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  const handleSave = async () => {
    if (!form || !settings || stale) return;
    const prev = settings;
    setBusy('save'); setError(null); setSavedHint(null);
    try {
      const fastModelTrimmed = (form.fastModel ?? '').trim();
      const next = await saveSettings({
        ...(baseline?.revision ? { expectedRevision: baseline.revision } : {}),
        provider: {
          baseUrl: form.baseUrl.trim(),
          model: form.model.trim(),
          fastModel: fastModelTrimmed || null,
          reasoningEffort: form.reasoningEffort,
          contextWindow: Number(form.contextWindow),
          maxOutputTokens: Number(form.maxOutputTokens),
        },
        ...(keyInput.trim() ? { apiKey: keyInput.trim() } : {}),
      });
      const originChanged = prev.provider.baseUrl !== next.provider.baseUrl;
      setBaseline(next);
      setForm({ ...next.provider });
      setKeyInput('');
      setShowKey(false);
      const msg = prev.hasApiKey && !next.hasApiKey && originChanged
        ? '服务地址已变更，请重新填写 DeepSeek API 密钥'
        : '设置已保存';
      setSavedHint(msg);
      toast.success(msg);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  const handleClear = async () => {
    if (stale) return;
    setBusy('clear'); setError(null); setSavedHint(null); setTestResult(null);
    try {
      const next = await saveSettings({ apiKey: null,
        ...(baseline?.revision ? { expectedRevision: baseline.revision } : {}) });
      setBaseline(next);
      setKeyInput('');
      setShowKey(false);
      toast.info(next.credentialCleanupPending ? '密钥已解绑，请检查钥匙串中的旧项' : '已解除此应用的密钥绑定');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  if (!form || !settings) {
    return (
      <div className="space-y-4">
        <div className="hh-skeleton h-6 w-32" />
        <div className="hh-skeleton h-16 w-full rounded-[10px]" />
        <div className="hh-skeleton h-40 w-full rounded-[10px]" />
        <Button size="xs" variant="ghost" onClick={() => { void refresh(); }}>重试加载</Button>
      </div>
    );
  }

  const credLabel = !settings.hasApiKey
    ? '未配置'
    : settings.credentialSource === 'saved'
      ? settings.secretStorage === 'macos-keychain' ? 'macOS 钥匙串'
        : settings.secretStorage === 'file-fallback' ? '本地文件（明文）' : '已保存'
      : '环境变量';

  const isOfficialEndpoint = form.baseUrl.trim().replace(/\/+$/, '').toLowerCase() === DEEPSEEK_DEFAULT_BASE_URL;
  const extraModels = (discoveredModels?.models ?? [])
    .map(m => m.id)
    .filter(id => !DEEPSEEK_MODELS.some(dm => dm.id === id));

  return (
    <fieldset className="min-w-0 space-y-6" disabled={busy !== null} data-settings-model aria-label="模型与密钥">
      <div>
        <h2 className="text-[18px] font-semibold m-0 tracking-tight">DeepSeek 模型与密钥</h2>
        <p className="text-[13px] text-[var(--hh-text-secondary)] mt-1 m-0">
          {info?.demo ? '演示模式只使用本地回复，连接测试已停用。请勿填写真实密钥。连接模型请退出演示并运行 pnpm start。' : '保存后，下次运行使用新配置。正在进行的任务继续使用原配置。'}
        </p>
      </div>

      {/* Active Connection Overview Banner */}
      <div className="rounded-[10px] border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)]/65 px-4 py-3 flex items-center justify-between gap-3 flex-wrap">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-mono text-[13px] font-semibold text-[var(--hh-text-primary)]">
              {settings.provider.model}
            </span>
            {settings.provider.fastModel && (
              <Badge tone="neutral">副模型 {settings.provider.fastModel}</Badge>
            )}
            <span className="text-[var(--hh-border-strong)]">·</span>
            <span className="font-mono text-[12px] text-[var(--hh-text-secondary)] truncate">
              {hostFromUrl(settings.provider.baseUrl)}
            </span>
          </div>
          <div className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
            窗口 {formatTokenWindowHint(settings.provider.contextWindow)} · 输出上限 {formatTokenWindowHint(settings.provider.maxOutputTokens)}
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {info?.demo && <Badge tone="warn">演示模式</Badge>}
          <Badge tone={info?.demo ? 'neutral' : settings.hasApiKey ? 'ok' : 'warn'}>{info?.demo && !settings.hasApiKey ? '无需密钥' : credLabel}</Badge>
        </div>
      </div>

      {stale && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-[13px]" data-settings-stale>
          模型配置已在其他位置更改。当前输入仍保留，重新载入会放弃本页草稿。
          <Button size="sm" variant="outline" onClick={handleReset}>载入最新配置</Button>
        </div>
      )}
      {settings.credentialCleanupPending && (
        <p role="alert" className="text-[13px] text-[var(--hh-err)]">
          原密钥已解绑，钥匙串中的旧项尚未确认删除。请在本次服务关闭前再次保存或检查系统钥匙串。
        </p>
      )}

      {/* Group 1: DeepSeek Endpoint & Keychain API Key */}
      <section className="rounded-[10px] border border-[var(--hh-border)] p-4 space-y-4">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="hh-origin" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">
              DeepSeek 服务地址
            </label>
            {!isOfficialEndpoint && (
              <button
                type="button"
                onClick={() => changeEndpoint(DEEPSEEK_DEFAULT_BASE_URL)}
                className="text-[11px] text-[var(--hh-link)] hover:underline cursor-pointer"
              >
                恢复官方地址
              </button>
            )}
          </div>
          <Input
            id="hh-origin"
            data-setting-origin
            value={form.baseUrl}
            onChange={e => changeEndpoint(e.target.value)}
            placeholder={DEEPSEEK_DEFAULT_BASE_URL}
            className="font-mono"
          />
          <div className="text-[11px] text-[var(--hh-text-tertiary)]">
            默认直连官方 api.deepseek.com，也支持填写内部 DeepSeek 代理网关。
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label htmlFor="hh-apikey" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">API 密钥</label>
            <span className="text-[11px] text-[var(--hh-text-tertiary)]">
              {settings.credentialBackend === 'macos-keychain' ? '新密钥保存在 macOS 钥匙串' :
                settings.credentialBackend === 'file-fallback' ? '新密钥明文保存在本地设置文件，可改用环境变量' : '更换服务来源需重新绑定'}
            </span>
          </div>
          <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
            <div className="relative flex-1 min-w-[200px]">
              <Input
                id="hh-apikey"
                data-setting-apikey
                type={showKey ? 'text' : 'password'}
                autoComplete="new-password"
                value={keyInput}
                onChange={e => setKeyInput(e.target.value)}
                placeholder={settings.hasApiKey ? '已绑定，输入新密钥可替换' : 'sk-...'}
                className="pr-9 font-mono"
              />
              {keyInput && (
                <button
                  type="button"
                  onClick={() => setShowKey(v => !v)}
                  aria-label={showKey ? '隐藏密钥' : '显示密钥'}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer"
                >
                  {showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              )}
            </div>
            <Button
              size="md"
              variant="secondary"
              data-setting-test-connection
              disabled={busy !== null || stale || info?.demo || (!settings.hasApiKey && !keyInput.trim())}
              onClick={() => { void handleTest(); }}
            >
              <PlugZap className="w-3.5 h-3.5" />
              {busy === 'test' ? '测试中…' : '测试连接'}
            </Button>
            <Button
              size="md"
              variant="outline"
              data-setting-clear-key
              disabled={busy !== null || stale || !settings.hasApiKey}
              onClick={() => { void handleClear(); }}
            >
              {busy === 'clear' ? '清除中…' : '清除密钥'}
            </Button>
          </div>
          {testResult && (
            <div
              role="status"
              data-setting-test-result
              className={clsx(
                'px-3 py-2 rounded-[7px] text-[12px] border flex items-center justify-between gap-2 flex-wrap',
                testResult.ok
                  ? 'bg-[var(--hh-ok-bg)] border-[var(--hh-ok-border)] text-[var(--hh-ok)]'
                  : 'bg-[var(--hh-err-bg)] border-[var(--hh-err-border)] text-[var(--hh-err)]',
              )}
            >
              <span>
                {testResult.ok
                  ? `连接正常 · 响应延迟 ${testResult.latencyMs}ms${testResult.models?.length ? ` · 发现 ${testResult.models.length} 个可用模型` : ''}`
                  : `连接失败：${testResult.error ?? '请检查网络与 API 密钥'}`}
              </span>
              {testResult.models && testResult.models.length > 0 && (
                <span className="font-mono text-[11px] opacity-85 truncate max-w-[260px]">
                  {testResult.models.slice(0, 4).join(', ')}
                </span>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Group 2: DeepSeek Models, Fast Model & 4-Way Reasoning Effort */}
      <section className="rounded-[10px] border border-[var(--hh-border)] p-4 space-y-4">
        <div className="space-y-2">
          <div className="text-[12px] font-medium text-[var(--hh-text-secondary)]">主模型选择</div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {DEEPSEEK_MODELS.map(m => {
              const selected = form.model === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  data-deepseek-model-card={m.id}
                  onClick={() => selectDeepSeekModel(m)}
                  className={clsx(
                    'px-3 py-2.5 rounded-[8px] border text-left transition-colors cursor-pointer space-y-1',
                    selected
                      ? 'border-[var(--hh-border-focus)] bg-[var(--hh-bg-subtle)] text-[var(--hh-text-primary)]'
                      : 'border-[var(--hh-border)] bg-[var(--hh-bg-surface)] text-[var(--hh-text-secondary)] hover:border-[var(--hh-border-strong)]',
                  )}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="font-mono text-[12px] font-semibold text-[var(--hh-text-primary)] truncate">
                      {m.id}
                    </span>
                    {m.vision && (
                      <Badge tone="accent">视觉</Badge>
                    )}
                  </div>
                  <div className="text-[11px] text-[var(--hh-text-tertiary)]">{m.tag}</div>
                </button>
              );
            })}
          </div>
          <Input
            id="hh-model"
            data-setting-model
            value={form.model}
            onChange={e => setForm({ ...form, model: e.target.value })}
            placeholder="自定义 DeepSeek 模型 ID"
            className="font-mono"
          />
          {extraModels.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
              <span className="text-[11px] text-[var(--hh-text-tertiary)]">服务端发现：</span>
              {extraModels.slice(0, 6).map(m => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setForm({ ...form, model: m })}
                  className={clsx(
                    'px-2 py-0.5 rounded-[5px] font-mono text-[11px] cursor-pointer transition-colors',
                    form.model === m
                      ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)] font-medium'
                      : 'bg-[var(--hh-bg-subtle)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)]',
                  )}
                >
                  {m}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Fast / Auxiliary Model for Compaction & Memory */}
        <div className="space-y-1.5 pt-2 border-t border-[var(--hh-border)]">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="hh-fast-model" className="text-[12px] font-medium text-[var(--hh-text-secondary)] inline-flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)]" />
              <span>轻量副模型（可选）</span>
            </label>
            <span className="text-[11px] text-[var(--hh-text-tertiary)]">用于上下文压缩与长期记忆提取，留空则跟随主模型</span>
          </div>
          <div className="flex items-center gap-2">
            <Input
              id="hh-fast-model"
              data-setting-fast-model
              value={form.fastModel ?? ''}
              onChange={e => setForm({ ...form, fastModel: e.target.value })}
              placeholder="例如 deepseek-chat（留空跟随主模型）"
              className="font-mono flex-1"
            />
            {form.fastModel && (
              <Button size="sm" variant="ghost" onClick={() => setForm({ ...form, fastModel: '' })}>
                清空
              </Button>
            )}
          </div>
        </div>

        {/* 4-Way Segmented Reasoning Effort Control */}
        <div className="space-y-1.5 pt-2 border-t border-[var(--hh-border)]">
          <div className="text-[12px] font-medium text-[var(--hh-text-secondary)]">默认推理强度</div>
          <div
            data-setting-effort
            className="grid grid-cols-2 sm:grid-cols-4 gap-2"
          >
            {EFFORT_SEGMENTS.map(seg => {
              const active = form.reasoningEffort === seg.value;
              return (
                <button
                  key={seg.value}
                  type="button"
                  data-effort-option={seg.value}
                  onClick={() => setForm({ ...form, reasoningEffort: seg.value })}
                  className={clsx(
                    'px-3 py-2 rounded-[8px] border text-left transition-colors cursor-pointer',
                    active
                      ? 'border-[var(--hh-border-focus)] bg-[var(--hh-bg-subtle)] text-[var(--hh-text-primary)]'
                      : 'border-[var(--hh-border)] bg-[var(--hh-bg-surface)] text-[var(--hh-text-secondary)] hover:border-[var(--hh-border-strong)]',
                  )}
                >
                  <div className="text-[13px] font-medium">{seg.label}</div>
                  <div className="text-[11px] text-[var(--hh-text-tertiary)] mt-0.5">{seg.hint}</div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Collapsible Advanced Token Budgets (Progressive Disclosure) */}
        <div className="pt-2 border-t border-[var(--hh-border)]">
          <button
            type="button"
            onClick={() => setAdvancedOpen(v => !v)}
            className="w-full flex items-center justify-between py-1 text-[12px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] cursor-pointer transition-colors"
          >
            <span className="inline-flex items-center gap-1.5 font-medium">
              <ChevronRight className={clsx('w-3.5 h-3.5 text-[var(--hh-text-tertiary)] transition-transform', advancedOpen && 'rotate-90')} />
              <span>高级参数</span>
            </span>
            <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
              上下文 {formatTokenWindowHint(form.contextWindow)} · 输出上限 {formatTokenWindowHint(form.maxOutputTokens)}
            </span>
          </button>

          {advancedOpen && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-3 hh-animate-in">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label htmlFor="hh-ctx" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">上下文窗口</label>
                  <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
                    {formatTokenWindowHint(form.contextWindow)} tokens
                  </span>
                </div>
                <Input
                  id="hh-ctx"
                  type="number"
                  value={form.contextWindow}
                  onChange={e => setForm({ ...form, contextWindow: Number(e.target.value) })}
                  className="tabular-nums font-mono"
                />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label htmlFor="hh-maxout" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">最大输出上限</label>
                  <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
                    {formatTokenWindowHint(form.maxOutputTokens)} tokens
                  </span>
                </div>
                <Input
                  id="hh-maxout"
                  type="number"
                  value={form.maxOutputTokens}
                  onChange={e => setForm({ ...form, maxOutputTokens: Number(e.target.value) })}
                  className="tabular-nums font-mono"
                />
              </div>
            </div>
          )}
        </div>
      </section>

      {error && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}

      {/* Dirty-State Save Bar */}
      <div className="flex items-center justify-between gap-3 pt-1">
        <span role="status" className="text-[12px] text-[var(--hh-text-tertiary)]">
          {savedHint ?? (isDirty ? '有未保存的更改' : '配置已是最新')}
        </span>
        <div className="flex items-center gap-2">
          {isDirty && (
            <Button size="md" variant="ghost" disabled={busy !== null} onClick={handleReset}>
              <RotateCcw className="w-3.5 h-3.5" /> 还原
            </Button>
          )}
          <Button
            size="md"
            variant="primary"
            data-setting-save
            disabled={busy !== null || stale || !isDirty}
            onClick={() => { void handleSave(); }}
          >
            {busy === 'save' ? '保存中…' : '保存更改'}
          </Button>
        </div>
      </div>
    </fieldset>
  );
}

const NOTE_KIND_OPTIONS = [
  { value: 'remember', label: '记住' },
  { value: 'correct', label: '纠正' },
  { value: 'forget', label: '遗忘' },
] as const;

const MEMORY_LIMITS = '撤回、删除、清空或停用只影响长期记忆。继续旧会话时，原对话、工具回执和历史推理仍可能发给模型。已导出的副本不会删除。';

export function MemorySection() {
  const sessions = useSessionsStore(s => s.sessions);
  const activeSessionId = useSessionsStore(s => s.activeSessionId);
  const [chosenSessionId, setChosenSessionId] = useState<string | null>(null);
  const selectedSessionId = chosenSessionId ?? activeSessionId ?? sessions[0]?.sessionId ?? '';
  const [freshSourceId, setFreshSourceId] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [scopeFilter, setScopeFilter] = useState<string>('__all__');
  const [scopes, setScopes] = useState<MemoryScope[]>([]);
  const [status, setStatus] = useState<MemoryStatusView | null>(null);
  const [sessionMem, setSessionMem] = useState<SessionMemoryView | null>(null);
  const [outputs, setOutputs] = useState<Stage1Output[]>([]);
  const [notes, setNotes] = useState<MemoryNote[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<Array<{ sessionId: string; fileName: string; snippet: string; score: number }> | null>(null);
  const [searching, setSearching] = useState(false);
  const [quoteDetail, setQuoteDetail] = useState<{ sessionId: string; quotes: { messageIndex: number; text: string }[] } | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [noteScope, setNoteScope] = useState<'global' | 'project'>('global');
  const [noteKind, setNoteKind] = useState<'remember' | 'forget' | 'correct'>('remember');
  const [noteText, setNoteText] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [loading, setLoading] = useState(true);
  const loadGeneration = useRef(0);
  const busy = mutating || loading || searching;
  const [error, setError] = useState<string | null>(null);

  const activeScopeParam = scopeFilter === '__all__' ? undefined : scopeFilter;

  const load = useCallback(async () => {
    const generation = ++loadGeneration.current;
    setLoading(true);
    try {
      const [st, outRes, noteRes, scopesRes, sm] = await Promise.all([
        fetchMemoryStatus(),
        fetchMemoryOutputs(activeScopeParam),
        fetchMemoryNotes(activeScopeParam),
        fetchMemoryScopes().catch(() => ({ scopes: [] as MemoryScope[], summaries: [] })),
        selectedSessionId ? fetchSessionMemory(selectedSessionId).catch(() => null) : null,
      ]);
      if (generation !== loadGeneration.current) return;
      setStatus(st);
      setOutputs(outRes.outputs);
      setNotes(noteRes.notes);
      setScopes(scopesRes.scopes);
      setSessionMem(sm?.sessionId === selectedSessionId ? sm : null);
      setError(null);
    } catch (err) {
      if (generation !== loadGeneration.current) return;
      setSessionMem(null);
      setOutputs([]);
      setNotes([]);
      setError(describeError(err));
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, [selectedSessionId, activeScopeParam]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (editingId && !outputs.some(out => out.sessionId === editingId)) {
      setEditingId(null);
      setEditText('');
    }
  }, [outputs, editingId]);

  const toggleGlobal = async (patch: { enabled?: boolean; generate?: boolean; use?: boolean }) => {
    setMutating(true); setError(null); setOutcome(null);
    try {
      const next = await updateMemoryConfig(patch);
      setStatus(next);
      if (patch.enabled === false && !next.config.enabled) setOutcome('已停用长期记忆，已有记忆仍保留。');
      else if (patch.use === false && !next.config.use) setOutcome('已关闭自动引用，已有记忆仍保留。');
      else if (patch.generate === false && !next.config.generate) setOutcome('已关闭自动提取，已有记忆仍保留。');
      else setOutcome('已更新长期记忆设置。');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setMutating(false);
    }
  };

  const toggleSessionFlag = async (patch: { use?: boolean; generate?: boolean }) => {
    if (!selectedSessionId) return;
    setMutating(true); setError(null); setOutcome(null);
    try {
      const next = await updateSessionMemory(selectedSessionId, patch);
      if (next.sessionId !== selectedSessionId) throw new Error('会话已变化，请刷新后核对记忆设置。');
      setSessionMem(next);
      if (patch.use === false && !next.flags.use) setOutcome('所选会话已停用记忆引用，其他会话不受影响。');
      else if (patch.generate === false && !next.flags.generate) setOutcome('所选会话已停止参与提取，已有记忆仍保留。');
      else setOutcome('已更新所选会话的记忆设置。');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setMutating(false);
    }
  };

  const removeMemory = async (remove: () => Promise<boolean>, success: string, unchanged: string) => {
    if (busy) return;
    setMutating(true); setError(null); setOutcome(null);
    try {
      const changed = await remove();
      setOutcome(changed === true ? success : unchanged);
      setSearchHits(null);
      setQuoteDetail(null);
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setConfirmClear(false);
      setMutating(false);
    }
  };

  const runConsolidate = async () => {
    setMutating(true); setError(null);
    try {
      const report = await triggerMemoryConsolidation(true);
      if (report.skipped) {
        toast.info(`跳过整理（${report.skipped}）`);
      } else {
        const outcomes = Object.values(report.scopeReports ?? {});
        const superseded = outcomes.filter(o => o === 'superseded').length || Number(report.phase2 === 'superseded');
        const failed = outcomes.filter(o => o === 'failed').length || Number(report.phase2 === 'failed');
        const summary = `提取 ${report.withOutput} 条，更新 ${report.scopesUpdated} 个作用域`;
        const reasons = [superseded ? `${superseded} 个作用域的来源或任务归属已变，旧结果未写回` : '',
          report.failed ? `${report.failed} 次提取失败` : '', failed ? `${failed} 个作用域整理失败` : ''].filter(Boolean);
        if (reasons.length) toast.info([summary, ...reasons].join('。'));
        else toast.success(summary);
      }
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setMutating(false);
    }
  };

  const runSearch = async () => {
    if (busy) return;
    const q = searchQuery.trim();
    if (!q) {
      setSearchHits(null);
      return;
    }
    setSearching(true);
    setError(null);
    try {
      const res = await searchMemory({
        q,
        ...(activeScopeParam ? { projectScope: activeScopeParam } : {}),
        ...(selectedSessionId ? { sessionId: selectedSessionId } : {}),
        limit: 12,
      });
      setSearchHits(res.hits);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setSearching(false);
    }
  };

  const addNote = async () => {
    if (busy || !noteText.trim()) return;
    const targetProjectScope =
      noteScope === 'global'
        ? 'global'
        : sessionMem?.scope.projectScope ?? (activeScopeParam && activeScopeParam !== 'global' ? activeScopeParam : outputs[0]?.projectScope ?? 'global');
    setMutating(true); setError(null);
    try {
      await createMemoryNote({
        scope: noteScope,
        projectScope: targetProjectScope,
        kind: noteKind,
        text: noteText.trim(),
        ...(selectedSessionId && noteScope === 'project' ? { sessionId: selectedSessionId } : {}),
      });
      setNoteText('');
      toast.success(noteScope === 'global' ? '已添加全局记忆笔记' : '已添加项目记忆笔记');
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setMutating(false);
    }
  };

  const sessionOptions = sessions.map(s => ({
    value: s.sessionId,
    label: s.title?.trim() || '未命名会话',
    description: s.cwd,
  }));

  const uniqueProjectScopes = Array.from(new Set(['global', ...scopes.map(sc => sc.projectScope)]));
  const scopeOptions = [
    { value: '__all__', label: '全部作用域' },
    ...uniqueProjectScopes.map(sc => ({
      value: sc,
      label: sc === 'global' ? '全局 (global)' : sc,
    })),
  ];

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
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => { void load(); }} title="刷新">
            <RefreshCw className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>

      <aside
        aria-label="长期记忆与会话历史"
        className="sticky top-0 z-10 rounded-[10px] border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] px-3.5 py-3 text-[13px] leading-relaxed"
      >
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="font-medium">长期记忆与会话历史</span>
          <Button
            size="xs"
            disabled={busy || !sessions.length}
            onClick={() => setFreshSourceId(selectedSessionId)}
            aria-haspopup="dialog"
          >
            <Plus className="w-3.5 h-3.5" /> 同目录新会话
          </Button>
        </div>
        <div role="status" aria-atomic="true" className="mt-1.5 text-[var(--hh-text-secondary)]">
          {outcome && <div className="font-medium text-[var(--hh-text-primary)]">{outcome}</div>}
          <span id="memory-limits" className="block text-balance">{MEMORY_LIMITS}</span>
        </div>
        {error && <div role="alert" className="mt-1.5 max-h-20 overflow-auto break-all text-[var(--hh-err)]">{error}</div>}
      </aside>
      {freshSourceId !== null && (
        <FreshSessionDialog initialSourceId={freshSourceId} onClose={() => setFreshSourceId(null)} />
      )}

      {status && (
        <section className="rounded-[10px] border border-[var(--hh-border)] p-4 space-y-3.5">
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
          <div className="flex items-center gap-6 pt-3 border-t border-[var(--hh-border)] text-[12px] text-[var(--hh-text-secondary)] flex-wrap">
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

      {sessions.length > 0 && (
        <section className="rounded-[10px] border border-[var(--hh-border)] p-4 space-y-3">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <span className="text-[13px] font-medium text-[var(--hh-text-primary)]">项目记忆摘要</span>
            <SelectField
              size="sm"
              className="w-56 max-w-full"
              value={selectedSessionId}
              disabled={busy}
              onValueChange={id => {
                if (id === selectedSessionId) return;
                setChosenSessionId(id);
                setSessionMem(null);
                setOutcome(null);
                setSearchHits(null);
              }}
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
              {sessionMem.summaryState === 'stale' || sessionMem.summaryState === 'source_missing' ? (
                <div className="text-[12px] text-[var(--hh-text-secondary)]">
                  来源已变化，暂停使用旧摘要。仍有效的笔记可单独使用，重新整理后检查新摘要。
                </div>
              ) : sessionMem.summary ? (
                <div className="p-4 rounded-[8px] border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)] max-h-64 overflow-y-auto">
                  <MarkdownView content={sessionMem.summary.text} />
                </div>
              ) : (
                <div className="text-[12px] text-[var(--hh-text-tertiary)]">该项目暂无合并摘要</div>
              )}
            </>
          )}
        </section>
      )}

      {/* Scope Filter & Memory Search Bar */}
      <section className="rounded-[10px] border border-[var(--hh-border)] p-3.5 space-y-3">
        <div className="flex items-center gap-2 flex-wrap lg:flex-nowrap">
          <SelectField
            size="sm"
            className="w-44 shrink-0"
            value={scopeFilter}
            disabled={busy}
            onValueChange={v => { setScopeFilter(v); setSearchHits(null); }}
            options={scopeOptions}
            placeholder="作用域筛选"
          />
          <div className="relative flex-1 min-w-[180px]">
            <Search className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <Input
              value={searchQuery}
              onChange={e => {
                setSearchQuery(e.target.value);
                if (!e.target.value.trim()) setSearchHits(null);
              }}
              onKeyDown={e => { if (e.key === 'Enter' && !isImeComposing(e)) void runSearch(); }}
              placeholder="搜索长期记忆片段…"
              className="pl-8"
            />
          </div>
          <Button size="sm" variant="secondary" disabled={busy || !searchQuery.trim()} onClick={() => { void runSearch(); }}>
            {searching ? '检索中…' : '检索'}
          </Button>
        </div>
        {searchHits !== null && (
          <div className="space-y-1.5 pt-2 border-t border-[var(--hh-border)]">
            <div className="flex items-center justify-between text-[11px] text-[var(--hh-text-tertiary)]">
              <span>检索命中 {searchHits.length} 条</span>
              <button type="button" onClick={() => { setSearchQuery(''); setSearchHits(null); }} className="hover:text-[var(--hh-text-primary)] cursor-pointer">
                清除结果
              </button>
            </div>
            {searchHits.length === 0 ? (
              <div className="text-[12px] text-[var(--hh-text-tertiary)] py-1">未找到匹配的记忆片段</div>
            ) : (
              <div className="divide-y divide-[var(--hh-border)] rounded-[7px] border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)]">
                {searchHits.map((hit, idx) => (
                  <div key={`${hit.sessionId}:${hit.fileName}:${idx}`} className="px-3 py-2 space-y-0.5 text-[12px]">
                    <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--hh-text-tertiary)] font-mono">
                      <span className="truncate">{hit.fileName}</span>
                      <span>score {hit.score.toFixed(2)}</span>
                    </div>
                    <div className="text-[var(--hh-text-secondary)] whitespace-pre-wrap">{hit.snippet}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="space-y-2.5">
        <h3 className="text-[13px] font-medium text-[var(--hh-text-primary)] m-0">
          记忆条目 · {outputs.length}
        </h3>
        {outputs.length === 0 ? (
          <div className="py-2 text-[12px] text-[var(--hh-text-tertiary)]">暂无记录</div>
        ) : (
          <div className="rounded-[10px] border border-[var(--hh-border)] divide-y divide-[var(--hh-border)]">
            {outputs.map(out => (
              <div key={out.sessionId} className="p-4 space-y-2">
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
                      aria-label="删除记忆条目"
                      aria-describedby="memory-limits"
                      title="只删除此记忆条目，保留会话历史和导出副本"
                      onClick={() => {
                        void removeMemory(
                          async () => (await deleteMemoryOutput(out.sessionId)).deleted,
                          '已删除记忆条目。',
                          '本次未删除记忆条目，请核对列表。',
                        );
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
                          setMutating(true);
                          void editMemoryOutput(out.sessionId, editText)
                            .then(() => { setEditingId(null); toast.success('已保存修改'); return load(); })
                            .catch(err => setError(describeError(err)))
                            .finally(() => setMutating(false));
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

      <section className="rounded-[10px] border border-[var(--hh-border)] p-4 space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">手工笔记 · {notes.length}</div>
          <span className="text-[12px] text-[var(--hh-text-secondary)]">对话按记忆设置引用有效笔记</span>
        </div>
        <div className="flex items-center gap-2 flex-wrap lg:flex-nowrap">
          <SelectField
            size="md"
            className="w-24 shrink-0"
            value={noteScope}
            onValueChange={v => setNoteScope(v as 'global' | 'project')}
            options={[
              { value: 'global', label: '全局' },
              { value: 'project', label: '当前项目' },
            ]}
          />
          <SelectField
            size="md"
            className="w-24 shrink-0"
            value={noteKind}
            onValueChange={v => setNoteKind(v as 'remember' | 'correct' | 'forget')}
            options={NOTE_KIND_OPTIONS}
          />
          <Input
            data-memory-note-input
            value={noteText}
            onChange={e => setNoteText(e.target.value)}
            placeholder="写下希望跨会话记住的规则或偏好…"
            className="flex-1 min-w-[180px]"
            onKeyDown={e => { if (e.key === 'Enter' && !isImeComposing(e)) void addNote(); }}
          />
          <Button size="md" variant="primary" data-memory-note-add disabled={busy || !noteText.trim()} onClick={() => { void addNote(); }}>
            <Plus className="w-3.5 h-3.5" /> 添加
          </Button>
        </div>
        {notes.length > 0 && (
          <div className="divide-y divide-[var(--hh-border)] pt-1">
            {notes.map(n => {
              const kind = formatMemoryKind(n.kind);
              return (
                <div key={n.noteId} className="py-2.5 flex items-center justify-between gap-2 text-[12px]">
                  <div className="flex items-center gap-2 min-w-0">
                    <Badge tone={kind.tone}>{kind.label}</Badge>
                    <Badge tone="neutral">{n.projectScope === 'global' ? '全局' : '项目'}</Badge>
                    <span className="text-[var(--hh-text-primary)] truncate">{n.text}</span>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label="撤回笔记"
                    aria-describedby="memory-limits"
                    title="只撤回此笔记，保留会话历史和导出副本"
                    onClick={() => {
                      void removeMemory(
                        async () => (await deleteMemoryNote(n.noteId)).retracted,
                        '已撤回笔记。',
                        '本次未撤回笔记，请核对列表。',
                      );
                    }}
                    className="p-1 rounded-[5px] hover:bg-[var(--hh-err-bg)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-err)] cursor-pointer shrink-0 disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="rounded-[10px] border border-[var(--hh-err-border)] bg-[var(--hh-err-bg)]/40 px-4 py-3.5 flex items-center justify-between gap-3">
        <div>
          <div className="text-[13px] font-medium text-[var(--hh-err)]">清空全部记忆</div>
          <div className="text-[12px] text-[var(--hh-text-secondary)] mt-0.5">删除所有记忆条目、摘要和笔记，不影响对话记录</div>
        </div>
        <Button size="sm" variant="danger" disabled={busy} aria-describedby="memory-limits" onClick={() => setConfirmClear(true)}>清空全部</Button>
      </section>

      <ModalDialog
        open={confirmClear}
        onOpenChange={open => { if (!busy) setConfirmClear(open); }}
        title="清空全部长期记忆？"
        description="该操作会立即清除所有记忆条目与笔记，且无法撤销。"
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={() => setConfirmClear(false)}>取消</Button>
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => {
                void removeMemory(
                  async () => (await deleteAllMemory()).ok,
                  '已清空全部长期记忆。',
                  '未确认清空，请核对列表。',
                );
              }}
            >
              确认清空
            </Button>
          </>
        }
      >
        <p className="m-0 text-[13px] leading-relaxed text-[var(--hh-text-secondary)]">{MEMORY_LIMITS}工作区文件会保留。</p>
      </ModalDialog>
    </div>
  );
}

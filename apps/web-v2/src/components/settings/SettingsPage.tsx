import { useCallback, useEffect, useState } from 'react';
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
import { toast } from '../../stores/toast-store.ts';
import { formatMemoryKind, formatTokenWindowHint } from '../../lib/format.ts';
import { Badge, Button, Input, ModalDialog, SelectField, Switch, Textarea } from '../ui/primitives.tsx';
import { MarkdownView } from '../chat/MarkdownView.tsx';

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
            <span className="font-mono text-[var(--hh-text-primary)]">{info.model}</span>
          </div>
          <div className="px-4 py-3 flex items-center justify-between gap-4">
            <span className="text-[var(--hh-text-secondary)]">运行状态</span>
            <div className="flex items-center gap-2">
              <Badge tone={info.demo ? 'warn' : 'ok'}>{info.demo ? '演示模式' : '本地服务'}</Badge>
              <Badge tone={info.configured ? 'ok' : 'neutral'}>{info.configured ? '密钥就绪' : '未配置密钥'}</Badge>
            </div>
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

interface ProviderPreset {
  readonly id: 'deepseek' | 'openai' | 'openrouter' | 'ollama' | 'custom';
  readonly label: string;
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly models: readonly string[];
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
}

const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-flash', 'deepseek-chat', 'deepseek-reasoner'],
    contextWindow: 1_048_576,
    maxOutputTokens: 8192,
  },
  {
    id: 'openai',
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5.4',
    models: ['gpt-5.4', 'gpt-5-mini', 'o3'],
    contextWindow: 400_000,
    maxOutputTokens: 16384,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    models: ['anthropic/claude-sonnet-4', 'openai/gpt-5.4', 'deepseek/deepseek-r1'],
    contextWindow: 200_000,
    maxOutputTokens: 8192,
  },
  {
    id: 'ollama',
    label: '本地 Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen3:32b',
    models: ['qwen3:32b', 'deepseek-r1:32b', 'llama3.3'],
    contextWindow: 131_072,
    maxOutputTokens: 8192,
  },
];

function detectPresetId(baseUrl: string): ProviderPreset['id'] {
  const norm = baseUrl.trim().replace(/\/+$/, '').toLowerCase();
  for (const p of PROVIDER_PRESETS) {
    if (norm === p.baseUrl.toLowerCase() || (p.id === 'deepseek' && norm.includes('api.deepseek.com'))) {
      return p.id;
    }
  }
  return 'custom';
}

function hostFromUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

const EFFORT_SEGMENTS: readonly { readonly value: ReasoningEffort; readonly label: string; readonly hint: string }[] = [
  { value: 'low', label: '低', hint: '响应快' },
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
  const [busy, setBusy] = useState<'save' | 'clear' | null>(null);
  const [savedHint, setSavedHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (settings) setForm({ ...settings.provider });
  }, [settings]);

  const isDirty = Boolean(
    form &&
    settings &&
    (keyInput.trim() !== '' ||
      form.baseUrl.trim() !== settings.provider.baseUrl ||
      form.model.trim() !== settings.provider.model ||
      form.reasoningEffort !== settings.provider.reasoningEffort ||
      Number(form.contextWindow) !== settings.provider.contextWindow ||
      Number(form.maxOutputTokens) !== settings.provider.maxOutputTokens),
  );

  const applyPreset = (preset: ProviderPreset) => {
    if (!form) return;
    setSavedHint(null);
    setError(null);
    setForm({
      ...form,
      baseUrl: preset.baseUrl,
      model: preset.models.includes(form.model) ? form.model : preset.defaultModel,
      contextWindow: preset.contextWindow,
      maxOutputTokens: preset.maxOutputTokens,
    });
  };

  const handleReset = () => {
    if (!settings) return;
    setForm({ ...settings.provider });
    setKeyInput('');
    setError(null);
    setSavedHint(null);
  };

  const handleSave = async () => {
    if (!form || !settings) return;
    const prev = settings;
    setBusy('save'); setError(null); setSavedHint(null);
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
      setShowKey(false);
      const msg = prev.hasApiKey && !next.hasApiKey && originChanged
        ? '服务地址已变更，请重新填写 API 密钥'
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
    setBusy('clear'); setError(null); setSavedHint(null);
    try {
      await saveSettings({ apiKey: null });
      setKeyInput('');
      toast.info('已清除本地保存的 API 密钥');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false ? null : null);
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

  const activePresetId = detectPresetId(form.baseUrl);
  const activePreset = PROVIDER_PRESETS.find(p => p.id === activePresetId) ?? null;

  const credLabel = !settings.hasApiKey
    ? '未配置'
    : settings.credentialSource === 'saved'
      ? '本机已保存'
      : '环境变量';

  return (
    <div className="space-y-6" data-settings-model>
      <div>
        <h2 className="text-[18px] font-semibold m-0 tracking-tight">模型与密钥</h2>
        <p className="text-[13px] text-[var(--hh-text-secondary)] mt-1 m-0">
          选择模型服务商、配置访问密钥与默认推理深度。
        </p>
      </div>

      {/* Active Connection Overview Banner */}
      <div className="rounded-[10px] border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)]/65 px-4 py-3 flex items-center justify-between gap-3 flex-wrap">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-mono text-[13px] font-semibold text-[var(--hh-text-primary)]">
              {settings.provider.model}
            </span>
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
          <Badge tone={settings.hasApiKey ? 'ok' : 'warn'}>{credLabel}</Badge>
        </div>
      </div>

      {/* Group 1: Provider Connection & API Key */}
      <section className="rounded-[10px] border border-[var(--hh-border)] p-4 space-y-4">
        <div className="space-y-2">
          <div className="text-[12px] font-medium text-[var(--hh-text-secondary)]">服务商预设</div>
          <div className="flex items-center gap-1.5 flex-wrap">
            {PROVIDER_PRESETS.map(preset => {
              const selected = activePresetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => applyPreset(preset)}
                  className={clsx(
                    'h-7 px-2.5 rounded-[6px] text-[12px] transition-colors cursor-pointer border',
                    selected
                      ? 'bg-[var(--hh-primary)] text-[var(--hh-primary-fg)] border-transparent font-medium'
                      : 'bg-[var(--hh-bg-surface)] text-[var(--hh-text-secondary)] border-[var(--hh-border)] hover:border-[var(--hh-border-strong)] hover:text-[var(--hh-text-primary)]',
                  )}
                >
                  {preset.label}
                </button>
              );
            })}
            <span
              className={clsx(
                'h-7 px-2.5 inline-flex items-center rounded-[6px] text-[12px] border',
                activePresetId === 'custom'
                  ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)] border-[var(--hh-border-strong)] font-medium'
                  : 'border-transparent text-[var(--hh-text-tertiary)]',
              )}
            >
              {activePresetId === 'custom' ? '自定义兼容接口' : '或自定义地址'}
            </span>
          </div>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="hh-origin" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">服务地址</label>
          <Input
            id="hh-origin"
            data-setting-origin
            value={form.baseUrl}
            onChange={e => setForm({ ...form, baseUrl: e.target.value })}
            placeholder="https://api.deepseek.com"
            className="font-mono"
          />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label htmlFor="hh-apikey" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">API 密钥</label>
            <span className="text-[11px] text-[var(--hh-text-tertiary)]">仅保存本机，切换地址需重绑</span>
          </div>
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Input
                id="hh-apikey"
                data-setting-apikey
                type={showKey ? 'text' : 'password'}
                autoComplete="new-password"
                value={keyInput}
                onChange={e => setKeyInput(e.target.value)}
                placeholder={settings.hasApiKey ? '已保存，输入新密钥可替换' : 'sk-...'}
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

      {/* Group 2: Model Selection & Reasoning Effort */}
      <section className="rounded-[10px] border border-[var(--hh-border)] p-4 space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="hh-model" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">模型名称</label>
          <Input
            id="hh-model"
            data-setting-model
            value={form.model}
            onChange={e => setForm({ ...form, model: e.target.value })}
            className="font-mono"
          />
          {activePreset && (
            <div className="flex items-center gap-1.5 flex-wrap pt-1">
              {activePreset.models.map(m => (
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

        {/* 3-Way Segmented Reasoning Effort Control */}
        <div className="space-y-1.5">
          <div className="text-[12px] font-medium text-[var(--hh-text-secondary)]">默认推理强度</div>
          <div
            data-setting-effort
            className="grid grid-cols-3 gap-2"
          >
            {EFFORT_SEGMENTS.map(seg => {
              const active = form.reasoningEffort === seg.value;
              return (
                <button
                  key={seg.value}
                  type="button"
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
            disabled={busy !== null || !isDirty}
            onClick={() => { void handleSave(); }}
          >
            {busy === 'save' ? '保存中…' : '保存更改'}
          </Button>
        </div>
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
    setBusy(true); setError(null);
    try {
      const next = await updateMemoryConfig(patch);
      setStatus(next);
      toast.success('已更新长期记忆设置');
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
    setBusy(true); setError(null);
    try {
      await triggerMemoryConsolidation(true);
      toast.success('已完成记忆整理');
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
      toast.success('已添加记忆笔记');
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
                      onClick={() => {
                        setBusy(true);
                        void deleteMemoryOutput(out.sessionId)
                          .then(() => { toast.info('已删除记忆条目'); return load(); })
                          .finally(() => setBusy(false));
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
                            .then(() => { setEditingId(null); toast.success('已保存修改'); return load(); })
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

      <section className="rounded-[10px] border border-[var(--hh-border)] p-4 space-y-3">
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
          <div className="divide-y divide-[var(--hh-border)] pt-1">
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
                    onClick={() => {
                      void deleteMemoryNote(n.noteId).then(() => {
                        toast.info('已删除笔记');
                        return load();
                      });
                    }}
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

      <section className="rounded-[10px] border border-[var(--hh-err-border)] bg-[var(--hh-err-bg)]/40 px-4 py-3.5 flex items-center justify-between gap-3">
        <div>
          <div className="text-[13px] font-medium text-[var(--hh-err)]">清空全部记忆</div>
          <div className="text-[12px] text-[var(--hh-text-secondary)] mt-0.5">删除所有记忆条目、摘要和笔记，不影响对话记录</div>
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
                  .then(() => { setConfirmClear(false); toast.info('已清空全部长期记忆'); return load(); })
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

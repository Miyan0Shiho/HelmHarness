import { useEffect } from 'react';
import {
  ArrowLeft,
  Sliders,
  Cpu,
  BookMarked,
  Plug,
  Compass,
  Webhook,
  Wrench,
} from 'lucide-react';
import { clsx } from 'clsx';
import {
  useUiStore,
  type ExtensionsTab,
  type SettingsTab,
} from '../../stores/ui-store.ts';
import { HelmMark } from '../ui/primitives.tsx';
import { GeneralSection, MemorySection, ModelSection } from '../settings/SettingsPage.tsx';
import {
  HooksSection,
  McpSection,
  SkillsRulesSection,
  ToolchainSection,
} from '../extensions/ExtensionsHub.tsx';

interface NavEntry {
  readonly view: 'settings' | 'extensions';
  readonly id: SettingsTab | ExtensionsTab;
  readonly label: string;
  readonly icon: React.ReactNode;
}

const SETTINGS_NAV: readonly NavEntry[] = [
  { view: 'settings', id: 'general', label: '通用与外观', icon: <Sliders className="w-3.5 h-3.5 shrink-0" /> },
  { view: 'settings', id: 'model', label: '模型与密钥', icon: <Cpu className="w-3.5 h-3.5 shrink-0" /> },
  { view: 'settings', id: 'memory', label: '长期记忆', icon: <BookMarked className="w-3.5 h-3.5 shrink-0" /> },
];

const EXTENSIONS_NAV: readonly NavEntry[] = [
  { view: 'extensions', id: 'mcp', label: 'MCP 服务', icon: <Plug className="w-3.5 h-3.5 shrink-0" /> },
  { view: 'extensions', id: 'skills', label: '技能与规则', icon: <Compass className="w-3.5 h-3.5 shrink-0" /> },
  { view: 'extensions', id: 'hooks', label: '钩子规则', icon: <Webhook className="w-3.5 h-3.5 shrink-0" /> },
  { view: 'extensions', id: 'toolchain', label: '本地环境', icon: <Wrench className="w-3.5 h-3.5 shrink-0" /> },
];

export function ControlCenter() {
  const mainView = useUiStore(s => s.mainView);
  const settingsTab = useUiStore(s => s.settingsTab);
  const extensionsTab = useUiStore(s => s.extensionsTab);
  const openView = useUiStore(s => s.openView);

  useEffect(() => {
    const targetHash =
      mainView === 'settings'
        ? `#settings/${settingsTab}`
        : mainView === 'extensions'
          ? `#extensions/${extensionsTab}`
          : '';
    if (targetHash && window.location.hash !== targetHash) {
      window.history.replaceState(null, '', targetHash);
    }
    return () => {
      // Clear hash when returning to chat view
      if (useUiStore.getState().mainView === 'chat' && window.location.hash) {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    };
  }, [mainView, settingsTab, extensionsTab]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('[role="dialog"]')) return;
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      e.preventDefault();
      openView('chat');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [openView]);

  const isSettings = mainView === 'settings';
  const isExtensions = mainView === 'extensions';

  const renderNavButton = (item: NavEntry) => {
    const active =
      (item.view === 'settings' && isSettings && settingsTab === item.id) ||
      (item.view === 'extensions' && isExtensions && extensionsTab === item.id);

    return (
      <button
        key={`${item.view}:${item.id}`}
        type="button"
        {...(item.view === 'settings'
          ? { 'data-settings-tab': item.id }
          : { 'data-ext-tab': item.id })}
        onClick={() => openView(item.view, item.id)}
        className={clsx(
          'flex items-center gap-2 px-2.5 py-1.5 rounded-[6px] text-[13px] whitespace-nowrap shrink-0 cursor-pointer transition-colors duration-[var(--hh-dur-fast)]',
          active
            ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)] font-medium'
            : 'text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]',
        )}
      >
        <span className={active ? 'text-[var(--hh-text-primary)]' : 'text-[var(--hh-text-tertiary)]'}>
          {item.icon}
        </span>
        <span>{item.label}</span>
      </button>
    );
  };

  return (
    <div
      data-control-center
      {...(isSettings ? { 'data-settings-page': '' } : {})}
      {...(isExtensions ? { 'data-extensions-hub': '' } : {})}
      className="h-full w-full flex flex-col sm:flex-row overflow-hidden bg-[var(--hh-bg-canvas)] text-[var(--hh-text-primary)]"
    >
      {/* Dedicated Standalone Left Navigation Rail */}
      <aside
        data-control-nav
        className="sm:w-[208px] lg:w-[228px] shrink-0 bg-[var(--hh-bg-subtle)] border-b sm:border-b-0 sm:border-r border-[var(--hh-border)] flex flex-col select-none"
      >
        <div className="h-11 px-3 border-b border-[var(--hh-border)] flex items-center justify-between gap-2 shrink-0">
          <button
            type="button"
            data-back-to-chat
            onClick={() => openView('chat')}
            className="inline-flex items-center gap-1.5 h-7 px-2 -ml-1 rounded-[6px] text-[13px] font-medium text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>返回对话</span>
          </button>
          <kbd className="hidden sm:inline-block px-1.5 py-0.5 rounded-[4px] bg-[var(--hh-bg-muted)] text-[11px] font-mono text-[var(--hh-text-tertiary)]">
            Esc
          </kbd>
        </div>

        <nav
          aria-label="设置与扩展导航"
          className="flex sm:flex-col gap-1 sm:gap-0 p-2 sm:px-2.5 sm:py-3.5 overflow-x-auto sm:overflow-x-hidden sm:overflow-y-auto no-scrollbar sm:flex-1"
        >
          <div className="flex sm:flex-col gap-0.5 shrink-0">
            <div className="hidden sm:block px-2.5 pb-1.5 pt-0.5 text-[11px] font-medium text-[var(--hh-text-tertiary)]">
              设置
            </div>
            {SETTINGS_NAV.map(renderNavButton)}
          </div>

          <div className="w-px my-1 bg-[var(--hh-border)] sm:w-auto sm:h-px sm:my-3.5 sm:mx-2 shrink-0" />

          <div className="flex sm:flex-col gap-0.5 shrink-0">
            <div className="hidden sm:block px-2.5 pb-1.5 pt-0.5 text-[11px] font-medium text-[var(--hh-text-tertiary)]">
              扩展中心
            </div>
            {EXTENSIONS_NAV.map(renderNavButton)}
          </div>
        </nav>

        <div className="hidden sm:flex items-center gap-2 px-4 py-3 border-t border-[var(--hh-border)] text-[12px] text-[var(--hh-text-tertiary)] shrink-0">
          <HelmMark size={14} className="text-[var(--hh-text-secondary)]" />
          <span>HelmHarness</span>
        </div>
      </aside>

      {/* Independent Full-Height Content Canvas */}
      <main className="flex-1 min-w-0 min-h-0 overflow-y-auto bg-[var(--hh-bg-canvas)]">
        <div className="mx-auto w-full max-w-[760px] px-5 sm:px-10 py-7 sm:py-10">
          {isSettings && settingsTab === 'general' && <GeneralSection />}
          {isSettings && settingsTab === 'model' && <ModelSection />}
          {isSettings && settingsTab === 'memory' && <MemorySection />}
          {isExtensions && extensionsTab === 'mcp' && <McpSection />}
          {isExtensions && extensionsTab === 'skills' && <SkillsRulesSection />}
          {isExtensions && extensionsTab === 'hooks' && <HooksSection />}
          {isExtensions && extensionsTab === 'toolchain' && <ToolchainSection />}
        </div>
      </main>
    </div>
  );
}

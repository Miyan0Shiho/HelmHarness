import { create } from 'zustand';

export type ThemePreference = 'light' | 'dark' | 'system';
export type MainView = 'chat' | 'extensions' | 'settings';
export type WorkbenchTab = 'workspace' | 'sources' | 'browser' | 'checkpoints' | 'observability';
export type ExtensionsTab = 'mcp' | 'skills' | 'hooks' | 'toolchain';
export type SettingsTab = 'general' | 'model' | 'memory';

interface SessionWorkbenchPrefs {
  readonly open: boolean;
  readonly tab: WorkbenchTab;
}

const THEME_KEY = 'helmharness.v2.theme';
const RIGHT_WIDTH_KEY = 'helmharness.v2.rightWidth';
const WORKBENCH_MAP_KEY = 'helmharness.v2.workbench';
const DENSITY_KEY = 'helmharness.v2.density';
const RECENT_CWDS_KEY = 'helmharness.v2.recentCwds';

function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function readTheme(): ThemePreference {
  try {
    const raw = localStorage.getItem(THEME_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch { /* ignore */ }
  return 'system';
}

export function applyThemeToDocument(pref: ThemePreference): 'light' | 'dark' {
  const dark =
    pref === 'dark' ||
    (pref === 'system' && typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  const resolved = dark ? 'dark' : 'light';
  document.documentElement.dataset.theme = resolved;
  document.documentElement.classList.toggle('dark', dark);
  return resolved;
}

interface UiState {
  theme: ThemePreference;
  resolvedTheme: 'light' | 'dark';
  density: 'comfortable' | 'compact';
  mainView: MainView;
  extensionsTab: ExtensionsTab;
  settingsTab: SettingsTab;
  leftSidebarOpen: boolean;
  mobileLeftOpen: boolean;
  mobileRightOpen: boolean;
  rightWidth: number;
  workbenchBySession: Record<string, SessionWorkbenchPrefs>;
  /** Pending preview path in right workbench workspace tab */
  workspacePreviewPath: string | null;
  /** Optional 1-based line number to highlight/scroll in workspace preview */
  workspacePreviewLine: number | null;
  /** Optional compaction summary modal/drawer content */
  compactionSummaryOpen: boolean;
  /** Recent workspace paths for quick session creation */
  recentCwds: string[];
  /** Pending mention/file reference queued from right workbench to composer */
  pendingComposerInsert: string | null;

  setTheme: (theme: ThemePreference) => void;
  syncSystemTheme: () => void;
  setDensity: (density: 'comfortable' | 'compact') => void;
  openView: (view: MainView, subTab?: ExtensionsTab | SettingsTab) => void;
  toggleLeftSidebar: () => void;
  setMobileLeftOpen: (open: boolean) => void;
  setMobileRightOpen: (open: boolean) => void;
  setRightWidth: (width: number) => void;
  getWorkbench: (sessionId: string | null) => SessionWorkbenchPrefs;
  setWorkbenchOpen: (sessionId: string | null, open: boolean) => void;
  openWorkbenchTab: (sessionId: string | null, tab: WorkbenchTab) => void;
  openWorkspaceFile: (sessionId: string | null, relPath: string, line?: number | null) => void;
  clearWorkspacePreview: () => void;
  setCompactionSummaryOpen: (open: boolean) => void;
  rememberCwd: (cwd: string) => void;
  queueComposerInsert: (snippet: string | null) => void;
}

const initialTheme = readTheme();

export const useUiStore = create<UiState>((set, get) => ({
  theme: initialTheme,
  resolvedTheme: typeof document !== 'undefined' ? applyThemeToDocument(initialTheme) : 'light',
  density: readStorage<'comfortable' | 'compact'>(DENSITY_KEY, 'comfortable'),
  mainView: 'chat',
  extensionsTab: 'mcp',
  settingsTab: 'model',
  leftSidebarOpen: true,
  mobileLeftOpen: false,
  mobileRightOpen: false,
  rightWidth: Math.min(720, Math.max(280, readStorage<number>(RIGHT_WIDTH_KEY, 380))),
  workbenchBySession: readStorage<Record<string, SessionWorkbenchPrefs>>(WORKBENCH_MAP_KEY, {}),
  workspacePreviewPath: null,
  workspacePreviewLine: null,
  compactionSummaryOpen: false,
  recentCwds: readStorage<string[]>(RECENT_CWDS_KEY, []),
  pendingComposerInsert: null,

  setTheme(theme) {
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* ignore */ }
    const resolvedTheme = applyThemeToDocument(theme);
    set({ theme, resolvedTheme });
  },

  syncSystemTheme() {
    const pref = get().theme;
    if (pref === 'system') {
      set({ resolvedTheme: applyThemeToDocument('system') });
    }
  },

  setDensity(density) {
    try { localStorage.setItem(DENSITY_KEY, JSON.stringify(density)); } catch { /* ignore */ }
    set({ density });
  },

  openView(view, subTab) {
    set(state => ({
      mainView: view,
      mobileLeftOpen: false,
      extensionsTab: view === 'extensions' && subTab ? (subTab as ExtensionsTab) : state.extensionsTab,
      settingsTab: view === 'settings' && subTab ? (subTab as SettingsTab) : state.settingsTab,
    }));
  },

  toggleLeftSidebar() {
    set(state => ({ leftSidebarOpen: !state.leftSidebarOpen }));
  },

  setMobileLeftOpen(open) {
    set({ mobileLeftOpen: open });
  },

  setMobileRightOpen(open) {
    set({ mobileRightOpen: open });
  },

  setRightWidth(width) {
    const clamped = Math.min(720, Math.max(280, Math.round(width)));
    try { localStorage.setItem(RIGHT_WIDTH_KEY, JSON.stringify(clamped)); } catch { /* ignore */ }
    set({ rightWidth: clamped });
  },

  getWorkbench(sessionId) {
    if (!sessionId) return { open: false, tab: 'workspace' };
    const stored = get().workbenchBySession[sessionId];
    if (!stored) return { open: false, tab: 'workspace' };
    // Migrate legacy persisted 'files' tab key cleanly to 'sources'
    const tab = (stored.tab as string) === 'files' ? 'sources' : stored.tab;
    return { open: stored.open, tab };
  },

  setWorkbenchOpen(sessionId, open) {
    if (!sessionId) return;
    set(state => {
      const current = state.workbenchBySession[sessionId] ?? { open: false, tab: 'workspace' as WorkbenchTab };
      const next = { ...state.workbenchBySession, [sessionId]: { ...current, open } };
      try { localStorage.setItem(WORKBENCH_MAP_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return { workbenchBySession: next, mobileRightOpen: open };
    });
  },

  openWorkbenchTab(sessionId, tab) {
    if (!sessionId) return;
    set(state => {
      const next = { ...state.workbenchBySession, [sessionId]: { open: true, tab } };
      try { localStorage.setItem(WORKBENCH_MAP_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return { workbenchBySession: next, mobileRightOpen: true, mainView: 'chat' };
    });
  },

  openWorkspaceFile(sessionId, relPath, line = null) {
    if (!sessionId) return;
    set(state => {
      const next = { ...state.workbenchBySession, [sessionId]: { open: true, tab: 'workspace' as WorkbenchTab } };
      try { localStorage.setItem(WORKBENCH_MAP_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return {
        workbenchBySession: next,
        workspacePreviewPath: relPath,
        workspacePreviewLine: line ?? null,
        mobileRightOpen: true,
        mainView: 'chat',
      };
    });
  },

  clearWorkspacePreview() {
    set({ workspacePreviewPath: null, workspacePreviewLine: null });
  },

  setCompactionSummaryOpen(open) {
    set({ compactionSummaryOpen: open });
  },

  rememberCwd(cwd) {
    const trimmed = cwd.trim();
    if (!trimmed) return;
    set(state => {
      const next = [trimmed, ...state.recentCwds.filter(item => item !== trimmed)].slice(0, 8);
      try { localStorage.setItem(RECENT_CWDS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return { recentCwds: next };
    });
  },

  queueComposerInsert(snippet) {
    set({ pendingComposerInsert: snippet });
  },
}));

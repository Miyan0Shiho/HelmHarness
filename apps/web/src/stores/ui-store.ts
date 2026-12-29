import { create } from 'zustand';
import { useComposerDrafts } from './composer-drafts.ts';
import { forgetRequest, promptRequestKey } from './pending-request.ts';
import { forgetActions } from './action-request.ts';

export type ThemePreference = 'light' | 'dark' | 'system';
export type MainView = 'chat' | 'extensions' | 'settings';
export type WorkbenchTab = 'workspace' | 'sources' | 'browser' | 'checkpoints' | 'observability' | 'tasks';
export type ExtensionsTab = 'mcp' | 'skills' | 'hooks' | 'toolchain';
export type SettingsTab = 'general' | 'model' | 'memory';

export interface SessionWorkbenchPrefs {
  readonly open: boolean;
  readonly tab: WorkbenchTab;
}

export const DEFAULT_WORKBENCH: SessionWorkbenchPrefs = Object.freeze({ open: false, tab: 'workspace' });
const DRAFTS_KEY = 'helmharness.v2.drafts';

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
  /** Transient workspace selection, including optional 1-based line. */
  workspacePreviewBySession: Record<string, { path: string; line: number | null }>;
  /** Optional compaction summary modal/drawer content */
  compactionSummaryOpen: boolean;
  /** Recent workspace paths for quick session creation */
  recentCwds: string[];
  /** Pending mention/file reference queued from right workbench to composer */
  pendingInsertBySession: Record<string, string>;
  /** Per-session persisted composer drafts */
  draftBySession: Record<string, string>;
  draftRevisionBySession: Record<string, number>;
  /** Global command palette open state */
  commandPaletteOpen: boolean;
  /** Global new-session modal open state */
  newSessionModalOpen: boolean;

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
  clearWorkspacePreview: (sessionId: string) => void;
  forgetSession: (sessionId: string) => void;
  setCompactionSummaryOpen: (open: boolean) => void;
  rememberCwd: (cwd: string) => void;
  queueComposerInsert: (sessionId: string | null, snippet: string | null) => void;
  setDraft: (sessionId: string, text: string) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setNewSessionModalOpen: (open: boolean) => void;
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
  workspacePreviewBySession: {},
  compactionSummaryOpen: false,
  recentCwds: readStorage<string[]>(RECENT_CWDS_KEY, []),
  pendingInsertBySession: {},
  draftBySession: readStorage<Record<string, string>>(DRAFTS_KEY, {}),
  draftRevisionBySession: {},
  commandPaletteOpen: false,
  newSessionModalOpen: false,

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
    if (!sessionId) return DEFAULT_WORKBENCH;
    const stored = get().workbenchBySession[sessionId];
    if (!stored) return DEFAULT_WORKBENCH;
    return stored;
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
        workspacePreviewBySession: { ...state.workspacePreviewBySession, [sessionId]: { path: relPath, line } },
        mobileRightOpen: true,
        mainView: 'chat',
      };
    });
  },

  clearWorkspacePreview(sessionId) {
    set(state => {
      const next = { ...state.workspacePreviewBySession };
      delete next[sessionId];
      return { workspacePreviewBySession: next };
    });
  },

  forgetSession(sessionId) {
    forgetActions(sessionId);
    useComposerDrafts.getState().forgetSession(sessionId);
    get().clearWorkspacePreview(sessionId);
    get().queueComposerInsert(sessionId, null);
    get().setDraft(sessionId, '');
    set(state => {
      const next = { ...state.workbenchBySession };
      const revisions = { ...state.draftRevisionBySession };
      delete next[sessionId];
      delete revisions[sessionId];
      try { localStorage.setItem(WORKBENCH_MAP_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return { workbenchBySession: next, draftRevisionBySession: revisions };
    });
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

  queueComposerInsert(sessionId, snippet) {
    if (!sessionId) return;
    set(state => {
      const next = { ...state.pendingInsertBySession };
      if (snippet === null) delete next[sessionId];
      else next[sessionId] = snippet;
      return { pendingInsertBySession: next };
    });
  },

  setDraft(sessionId, text) {
    set(state => {
      if ((state.draftBySession[sessionId] ?? '') === text) return state;
      // A deliberate retype remains a new prompt even after the tab reloads.
      forgetRequest(promptRequestKey(sessionId));
      const next = { ...state.draftBySession };
      if (text === '') delete next[sessionId];
      else next[sessionId] = text;
      try { localStorage.setItem(DRAFTS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return {
        draftBySession: next,
        draftRevisionBySession: {
          ...state.draftRevisionBySession,
          [sessionId]: (state.draftRevisionBySession[sessionId] ?? 0) + 1,
        },
      };
    });
  },

  setCommandPaletteOpen(open) {
    set({ commandPaletteOpen: open });
  },

  setNewSessionModalOpen(open) {
    set({ newSessionModalOpen: open });
  },
}));

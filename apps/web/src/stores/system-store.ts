import { create } from 'zustand';
import { fetchInfo, fetchSettings, updateSettings } from '../api/endpoints.ts';
import { ApiError, describeError } from '../api/client.ts';
import type { ServiceInfo, SettingsUpdate, SettingsView } from '../api/types.ts';

interface SystemState {
  info: ServiceInfo | null;
  settings: SettingsView | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  saveSettings: (patch: SettingsUpdate) => Promise<SettingsView>;
}

let generation = 0;
export const useSystemStore = create<SystemState>((set, get) => ({
  info: null,
  settings: null,
  loading: true,
  error: null,

  async refresh() {
    const request = ++generation;
    try {
      const [info, settings] = await Promise.all([fetchInfo(), fetchSettings()]);
      if (generation === request) set({ info, settings, loading: false, error: null });
    } catch (err) {
      if (generation === request) set({ loading: false, error: describeError(err) });
    }
  },

  async saveSettings(patch) {
    const expectedRevision = patch.expectedRevision ?? get().settings?.revision;
    let next: SettingsView;
    try {
      next = await updateSettings({ ...patch, ...(expectedRevision ? { expectedRevision } : {}) });
    } catch (error) {
      if (error instanceof ApiError && error.code === 'SETTINGS_CHANGED') await get().refresh();
      throw error;
    }
    if (expectedRevision && get().settings?.revision !== expectedRevision && get().settings?.revision !== next.revision) {
      await get().refresh();
      return next;
    }
    const request = ++generation;
    set({ settings: next, loading: false, error: null });
    const info = await fetchInfo().catch(() => null);
    if (info && request === generation) set({ info });
    return next;
  },
}));

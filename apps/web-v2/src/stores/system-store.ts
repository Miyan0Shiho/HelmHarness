import { create } from 'zustand';
import { fetchInfo, fetchSettings, updateSettings } from '../api/endpoints.ts';
import { describeError } from '../api/client.ts';
import type { ProviderSettings, ServiceInfo, SettingsView } from '../api/types.ts';

interface SystemState {
  info: ServiceInfo | null;
  settings: SettingsView | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  saveSettings: (patch: { provider?: Partial<ProviderSettings>; apiKey?: string | null }) => Promise<SettingsView>;
}

export const useSystemStore = create<SystemState>(set => ({
  info: null,
  settings: null,
  loading: true,
  error: null,

  async refresh() {
    try {
      const [info, settings] = await Promise.all([fetchInfo(), fetchSettings()]);
      set({ info, settings, loading: false, error: null });
    } catch (err) {
      set({ loading: false, error: describeError(err) });
    }
  },

  async saveSettings(patch) {
    const next = await updateSettings(patch);
    const info = await fetchInfo().catch(() => null);
    set(state => ({
      settings: next,
      info: info ?? state.info,
      error: null,
    }));
    return next;
  },
}));

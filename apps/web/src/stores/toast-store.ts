import { create } from 'zustand';

export type ToastTone = 'success' | 'info' | 'error';

export interface ToastItem {
  readonly id: string;
  readonly tone: ToastTone;
  readonly message: string;
}

interface ToastState {
  readonly items: readonly ToastItem[];
  readonly push: (tone: ToastTone, message: string) => void;
  readonly dismiss: (id: string) => void;
}

export const useToastStore = create<ToastState>(set => ({
  items: [],
  push(tone, message) {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    set(state => ({ items: [...state.items.slice(-2), { id, tone, message }] }));
    const ms = tone === 'error' ? 4800 : 2800;
    window.setTimeout(() => {
      set(state => ({ items: state.items.filter(item => item.id !== id) }));
    }, ms);
  },
  dismiss(id) {
    set(state => ({ items: state.items.filter(item => item.id !== id) }));
  },
}));

export const toast = {
  success: (message: string) => useToastStore.getState().push('success', message),
  info: (message: string) => useToastStore.getState().push('info', message),
  error: (message: string) => useToastStore.getState().push('error', message),
};

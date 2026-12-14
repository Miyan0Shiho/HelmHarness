export {
  HOOK_EVENTS,
  HookEventSchema,
  HookModeSchema,
  HookRuleSchema,
  HooksConfigSchema,
  ProjectHooksFileSchema,
  TrustedProjectEntrySchema,
  type DiscoveredProjectHooks,
  type HookEventName,
  type HookExecutionRecord,
  type HookMode,
  type HookOutcome,
  type HookRule,
  type HooksConfig,
  type HooksStatusView,
  type TrustedProjectEntry,
} from './types.ts';
export { executeHookCommand, matchesTool, type HookCommandResult } from './executor.ts';
export { HooksStore, defaultHooksConfig, findProjectRoot } from './store.ts';
export { HookManager, type HookManagementApi } from './manager.ts';
export { registerHooksRoutes } from './http.ts';

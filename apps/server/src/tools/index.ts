export { PathGuard } from './path-guard.ts';
export {
  CompositeToolRegistry,
  createCompositeTools,
} from './composite.ts';
export { LocalToolRegistry, createLocalTools, type CreateLocalToolsOptions } from './local-tools.ts';
export { ProcessTaskManager, type ProcessTaskStatus, type ProcessTaskView } from './process-tasks.ts';
export type { PatchOperation, PatchPlan } from './patch-apply.ts';
export type { GlobMatch, GrepMatch } from './file-search.ts';

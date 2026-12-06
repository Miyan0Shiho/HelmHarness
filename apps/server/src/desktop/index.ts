import { DesktopController, type DesktopControllerOptions } from './controller.ts';
import { DesktopToolRegistry } from './tools.ts';
export { registerDesktopRoutes } from './http.ts';

export {
  DesktopController,
  type DesktopControllerOptions,
  type DesktopObserveInput,
  type DesktopClickInput,
  type DesktopScrollInput,
  type DesktopDragInput,
  type DesktopElementTarget,
} from './controller.ts';
export { DesktopToolRegistry, createDesktopTools, type DesktopToolGate } from './tools.ts';
export {
  DesktopManager,
  type DesktopControlOperation,
  type DesktopControlResult,
  type DesktopFinishRunReport,
  type DesktopLeaseView,
  type DesktopManagerMode,
  type DesktopManagerOptions,
  type DesktopManagerState,
  type DesktopSessionHandle,
  type DesktopSessionRecord,
  type DesktopSessionStatus,
  type DesktopSessionSummary,
} from './coordinator.ts';
export {
  DesktopHelperConnection,
  DEFAULT_DESKTOP_HELPER_LIMITS,
  defaultDesktopHelperPath,
  type DesktopHelperConnectOptions,
  type DesktopHelperInfo,
  type DesktopHelperLimits,
} from './helper-client.ts';
export {
  DesktopError,
  type DesktopActionOptions,
  type DesktopApplication,
  type DesktopControl,
  type DesktopControlState,
  type DesktopElement,
  type DesktopErrorCode,
  type DesktopObservation,
  type DesktopPermission,
  type DesktopPermissionState,
  type DesktopScreenshot,
  type DesktopTakeoverReport,
  type DesktopTakeoverSessionReport,
  type DesktopWindow,
  type DesktopWindowBounds,
} from './types.ts';

export interface DesktopSession {
  readonly controller: DesktopController;
  readonly tools: DesktopToolRegistry;
  close(): Promise<void>;
}

/**
 * Minimal single-session integration contract kept for callers that do not
 * need the application-wide coordinator. New service wiring should use
 * DesktopManager so every Session shares the human gate and run lease.
 */
export function createDesktopSession(options: DesktopControllerOptions): DesktopSession {
  const controller = new DesktopController(options);
  return {
    controller,
    tools: new DesktopToolRegistry(controller),
    close: () => controller.close(),
  };
}

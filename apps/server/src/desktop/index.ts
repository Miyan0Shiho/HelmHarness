import { DesktopController, type DesktopControllerOptions } from './controller.ts';
import { DesktopToolRegistry } from './tools.ts';

export {
  DesktopController,
  type DesktopControllerOptions,
  type DesktopObserveInput,
  type DesktopClickInput,
  type DesktopScrollInput,
  type DesktopDragInput,
  type DesktopElementTarget,
} from './controller.ts';
export { DesktopToolRegistry, createDesktopTools } from './tools.ts';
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
  type DesktopWindow,
  type DesktopWindowBounds,
} from './types.ts';

export interface DesktopSession {
  readonly controller: DesktopController;
  readonly tools: DesktopToolRegistry;
  close(): Promise<void>;
}

/**
 * Minimal integration contract: one session/workspace owns one helper
 * connection and one tool registry. The service composes this registry next
 * to the other ToolRegistry ports; it adds no runtime path of its own.
 */
export function createDesktopSession(options: DesktopControllerOptions): DesktopSession {
  const controller = new DesktopController(options);
  return {
    controller,
    tools: new DesktopToolRegistry(controller),
    close: () => controller.close(),
  };
}

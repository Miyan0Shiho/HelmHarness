/**
 * macOS desktop capability boundary.
 *
 * One DesktopController owns one helper connection for one workspace/session.
 * The controller is the only component allowed to dispatch pointer, keyboard
 * or accessibility actions. Tool preparation never touches the controller.
 */
import type { JsonObject } from '@helmharness/runtime';

export type DesktopControl = 'agent' | 'human' | 'draining' | 'releasing';

export type DesktopPermission = 'accessibility' | 'screenRecording';

export interface DesktopPermissionState {
  readonly accessibility: boolean;
  readonly screenRecording: boolean;
  readonly sessionLocked: boolean | null;
  readonly platform: 'darwin';
  readonly helperPid?: number;
  readonly helperPath?: string;
  /** System Settings instruction per ungranted permission. Never auto-opened. */
  readonly settings: Readonly<Record<DesktopPermission, string>>;
}

export interface DesktopApplication {
  /** Present after desktop_get_app; list/find results have no target handle. */
  readonly appHandle?: string;
  readonly pid?: number;
  readonly name: string;
  readonly bundleId?: string;
  /** Installed application path, when findApps returned one. */
  readonly path?: string;
  readonly running: boolean;
  /** Digest-backed selection identity; never shown to the model in full. */
  readonly authorization?: JsonObject;
}

export interface DesktopWindowBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DesktopWindow {
  readonly windowId: string;
  readonly appName: string;
  readonly title: string;
  readonly bounds: DesktopWindowBounds;
  readonly isOnScreen: boolean;
  readonly onCurrentSpace: boolean | null;
  readonly cacheOnly?: boolean;
}

export interface DesktopElement {
  readonly elementId: string;
  readonly role: string;
  readonly title: string | null;
  readonly value: string | null;
  readonly description: string | null;
  readonly identifier: string | null;
  readonly bounds: readonly [number, number, number, number] | null;
  readonly actions: readonly string[];
  readonly enabled: boolean | null;
  readonly selected: boolean | null;
}

export interface DesktopObservation {
  readonly appHandle: string;
  readonly windowId: string | null;
  readonly focusedWindowId: string | null;
  readonly snapshotId: string;
  readonly revision: number;
  readonly tree: string;
  readonly elements: readonly DesktopElement[];
  readonly windows: readonly DesktopWindow[];
  readonly truncated: boolean;
  readonly hasUnreadableElements: boolean;
  readonly observedAt: number;
}

export interface DesktopScreenshot {
  readonly path: string;
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly sha256: string;
  readonly mimeType: 'image/png';
  readonly windowId: string;
  readonly bounds: DesktopWindowBounds;
  readonly revision: number;
}

/** One session's contribution to an application-wide takeover. */
export interface DesktopTakeoverSessionReport {
  readonly sessionId: string;
  readonly aborted: number;
  readonly drained: boolean;
  readonly quarantined: boolean;
  readonly remainingActions: readonly string[];
  readonly releasedInputs: readonly string[];
  readonly tookMs: number;
}

export interface DesktopTakeoverReport {
  readonly reason: string;
  readonly aborted: number;
  readonly drained: boolean;
  readonly quarantined: boolean;
  readonly remainingActions: readonly string[];
  readonly releasedInputs: readonly string[];
  readonly tookMs: number;
  /** Present when an application-wide coordinator performed the takeover. */
  readonly sessions?: readonly DesktopTakeoverSessionReport[];
}

export interface DesktopControlState {
  readonly control: DesktopControl;
  readonly revision: number;
  readonly closed: boolean;
  readonly connected: boolean;
  readonly inflight: readonly string[];
  readonly lastTakeover: DesktopTakeoverReport | null;
}

export interface DesktopActionOptions {
  readonly signal: AbortSignal;
  /** Observation revision supplied with an element or coordinate target. */
  readonly revision?: number;
}

export type DesktopErrorCode =
  | 'DESKTOP_CLOSED'
  | 'DESKTOP_HELPER_UNAVAILABLE'
  | 'DESKTOP_HELPER_START_FAILED'
  | 'DESKTOP_PROTOCOL'
  | 'DESKTOP_TIMEOUT'
  | 'DESKTOP_CANCELLED'
  | 'DESKTOP_OUTCOME_UNKNOWN'
  | 'DESKTOP_HUMAN_CONTROL'
  | 'DESKTOP_TRANSITION'
  | 'DESKTOP_RUN_BUSY'
  | 'DESKTOP_SESSION_MISMATCH'
  | 'DESKTOP_STALE_OBSERVATION'
  | 'DESKTOP_PERMISSION_DENIED'
  | 'DESKTOP_INPUT_INVALID'
  | 'DESKTOP_NATIVE';

export class DesktopError extends Error {
  readonly code: DesktopErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: DesktopErrorCode, message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = 'DesktopError';
    this.code = code;
    this.details = details;
  }
}

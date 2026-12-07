/**
 * Authoritative wire contract for HelmHarness application-wide desktop control.
 *
 * This module is dependency-free: it imports no Node built-ins, React or
 * Runtime code, so the Web client, the Host service and controlled fixtures
 * can share exactly the same shapes.
 *
 * The per-session desktop tools are not this transport. They remain Runtime
 * tools and are gated by the same coordinator in the service. This contract
 * covers the small control surface the application needs:
 *
 *   GET  /api/desktop
 *     -> 200 DesktopManagerView
 *   GET  /api/sessions/:id/desktop
 *     -> 200 DesktopSessionView
 *     -> 404 { error: DesktopError } when the Session does not exist
 *   POST /api/sessions/:id/desktop/control
 *     body DesktopControlAction
 *     -> 200 DesktopActionResponse (accepted true or false)
 *   POST /api/sessions/:id/desktop/recover
 *     body DesktopRecoverAction
 *     -> 200 DesktopActionResponse
 *   POST /api/sessions/:id/desktop/permissions
 *     body DesktopPermissionsAction
 *     -> 200 DesktopPermissionsResponse (starts helper; never prompts)
 *
 * Reading these endpoints and preparing desktop tools never starts or connects
 * the native helper. Permission probes are explicit operations. Human control
 * is a gate over the whole application, not one Session.
 */

/** Contract revision, bumped only for incompatible wire changes. */
export const DESKTOP_CONTRACT_VERSION = 'desktop-control/v1' as const;

/** Application-wide input ownership. */
export type DesktopManagerMode = 'agent' | 'human' | 'draining' | 'releasing';

/** Per-session connection state. */
export type DesktopSessionStatus = 'idle' | 'connected' | 'quarantined' | 'closed';

/** Same transitions as the manager mode; kept named for readers of a session. */
export type DesktopControlMode = DesktopManagerMode;

/** Stable wire error codes. */
export type DesktopErrorCode =
  | 'unknown_session'
  | 'not_open'
  | 'closed'
  | 'human_control'
  | 'transitioning'
  | 'run_busy'
  | 'drain_failed'
  | 'quarantined'
  | 'invalid_action'
  | 'permission_denied'
  | 'helper_unavailable'
  | 'internal';

/** A machine-readable failure. retryable is advisory only. */
export interface DesktopError {
  readonly code: DesktopErrorCode;
  readonly message: string;
  readonly retryable?: boolean;
}

export interface DesktopTakeoverSessionView {
  readonly sessionId: string;
  readonly aborted: number;
  readonly drained: boolean;
  readonly quarantined: boolean;
  readonly remainingActions: readonly string[];
  readonly releasedInputs: readonly string[];
  readonly tookMs: number;
}

export interface DesktopTakeoverView {
  readonly reason: string;
  readonly aborted: number;
  readonly drained: boolean;
  readonly quarantined: boolean;
  readonly remainingActions: readonly string[];
  readonly releasedInputs: readonly string[];
  readonly tookMs: number;
  /** Present for an application-wide takeover. */
  readonly sessions?: readonly DesktopTakeoverSessionView[];
}

export interface DesktopLeaseView {
  readonly runId: string;
  readonly sessionId: string;
  readonly acquiredAt: number;
}

export interface DesktopSessionView {
  readonly sessionId: string;
  readonly status: DesktopSessionStatus;
  readonly control: DesktopControlMode;
  readonly revision: number;
  readonly connected: boolean;
  readonly inflight: readonly string[];
  /** Private, hash-named artifact directory for this Session. */
  readonly artifactsDir: string;
  readonly lastTakeover: DesktopTakeoverView | null;
}

export interface DesktopManagerView {
  readonly mode: DesktopManagerMode;
  readonly revision: number;
  readonly lease: DesktopLeaseView | null;
  readonly sessions: readonly DesktopSessionView[];
  readonly lastTakeover: DesktopTakeoverView | null;
  readonly updatedAt: number;
}

export type DesktopControlActionKind = 'take' | 'release' | 'release_inputs';

export interface DesktopControlAction {
  readonly requestId: string;
  readonly action: DesktopControlActionKind;
  readonly reason?: string;
}

export interface DesktopRecoverAction {
  readonly requestId: string;
}

export interface DesktopPermissionsAction {
  readonly requestId: string;
}

/** A read-only native probe. It never asks macOS to grant permission. */
export interface DesktopPermissionsView {
  readonly accessibility: boolean;
  readonly screenRecording: boolean;
  readonly sessionLocked: boolean | null;
  readonly platform: 'darwin';
  readonly helperPid?: number;
  readonly helperPath?: string;
  readonly settings: {
    readonly accessibility: string;
    readonly screenRecording: string;
  };
}

export type DesktopActionResponse =
  | {
    readonly requestId: string;
    readonly accepted: true;
    readonly view: DesktopManagerView;
    readonly session: DesktopSessionView;
  }
  | {
    readonly requestId: string;
    readonly accepted: false;
    readonly error: DesktopError;
    readonly view?: DesktopManagerView;
    readonly session?: DesktopSessionView;
  };

export type DesktopPermissionsResponse =
  | { readonly requestId: string; readonly accepted: true; readonly permissions: DesktopPermissionsView }
  | Extract<DesktopActionResponse, { readonly accepted: false }>;

export function desktopStatePath(): string {
  return '/api/desktop';
}

export function desktopSessionPath(sessionId: string): string {
  return '/api/sessions/' + encodeURIComponent(sessionId) + '/desktop';
}

export function desktopControlPath(sessionId: string): string {
  return desktopSessionPath(sessionId) + '/control';
}

export function desktopRecoverPath(sessionId: string): string {
  return desktopSessionPath(sessionId) + '/recover';
}

export function desktopPermissionsPath(sessionId: string): string {
  return desktopSessionPath(sessionId) + '/permissions';
}

const MODES: readonly string[] = ['agent', 'human', 'draining', 'releasing'];
const STATUSES: readonly string[] = ['idle', 'connected', 'quarantined', 'closed'];
const CONTROL_ACTIONS: readonly string[] = ['take', 'release', 'release_inputs'];
const ERROR_CODES: readonly string[] = [
  'unknown_session', 'not_open', 'closed', 'human_control', 'transitioning', 'run_busy',
  'drain_failed', 'quarantined', 'invalid_action', 'permission_denied', 'helper_unavailable', 'internal',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

export function isDesktopError(value: unknown): value is DesktopError {
  return isRecord(value)
    && typeof value['code'] === 'string'
    && ERROR_CODES.includes(value['code'])
    && typeof value['message'] === 'string'
    && (value['retryable'] === undefined || typeof value['retryable'] === 'boolean');
}

export function isDesktopTakeoverSessionView(value: unknown): value is DesktopTakeoverSessionView {
  return isRecord(value)
    && isNonEmptyString(value['sessionId'])
    && isNonNegativeInteger(value['aborted'])
    && typeof value['drained'] === 'boolean'
    && typeof value['quarantined'] === 'boolean'
    && isStringArray(value['remainingActions'])
    && isStringArray(value['releasedInputs'])
    && isNonNegativeNumber(value['tookMs']);
}

export function isDesktopTakeoverView(value: unknown): value is DesktopTakeoverView {
  if (!isRecord(value)) return false;
  if (typeof value['reason'] !== 'string') return false;
  if (!isNonNegativeInteger(value['aborted'])) return false;
  if (typeof value['drained'] !== 'boolean' || typeof value['quarantined'] !== 'boolean') return false;
  if (!isStringArray(value['remainingActions']) || !isStringArray(value['releasedInputs'])) return false;
  if (!isNonNegativeNumber(value['tookMs'])) return false;
  if (value['sessions'] === undefined) return true;
  return Array.isArray(value['sessions']) && value['sessions'].every(isDesktopTakeoverSessionView);
}

export function isDesktopSessionView(value: unknown): value is DesktopSessionView {
  if (!isRecord(value)) return false;
  if (!isNonEmptyString(value['sessionId'])) return false;
  if (!STATUSES.includes(String(value['status']))) return false;
  if (!MODES.includes(String(value['control']))) return false;
  if (!isNonNegativeInteger(value['revision'])) return false;
  if (typeof value['connected'] !== 'boolean') return false;
  if (!isStringArray(value['inflight'])) return false;
  if (!isNonEmptyString(value['artifactsDir'])) return false;
  if (value['lastTakeover'] !== null && !isDesktopTakeoverView(value['lastTakeover'])) return false;
  return true;
}

export function isDesktopManagerView(value: unknown): value is DesktopManagerView {
  if (!isRecord(value)) return false;
  if (!MODES.includes(String(value['mode']))) return false;
  if (!isNonNegativeInteger(value['revision'])) return false;
  const lease = value['lease'];
  if (lease !== null && (!isRecord(lease)
    || !isNonEmptyString(lease['runId'])
    || !isNonEmptyString(lease['sessionId'])
    || !isNonNegativeNumber(lease['acquiredAt']))) return false;
  if (!Array.isArray(value['sessions']) || !value['sessions'].every(isDesktopSessionView)) return false;
  if (value['lastTakeover'] !== null && !isDesktopTakeoverView(value['lastTakeover'])) return false;
  if (!isNonNegativeNumber(value['updatedAt'])) return false;
  return true;
}

export function isDesktopControlAction(value: unknown): value is DesktopControlAction {
  return isRecord(value)
    && isNonEmptyString(value['requestId'])
    && typeof value['action'] === 'string'
    && CONTROL_ACTIONS.includes(value['action'])
    && (value['reason'] === undefined || typeof value['reason'] === 'string');
}

export function isDesktopRecoverAction(value: unknown): value is DesktopRecoverAction {
  return isRecord(value) && isNonEmptyString(value['requestId']);
}

export function isDesktopActionResponse(value: unknown): value is DesktopActionResponse {
  if (!isRecord(value) || !isNonEmptyString(value['requestId'])) return false;
  if (value['accepted'] === true) {
    return isDesktopManagerView(value['view']) && isDesktopSessionView(value['session']);
  }
  if (value['accepted'] !== false) return false;
  if (!isDesktopError(value['error'])) return false;
  if (value['view'] !== undefined && !isDesktopManagerView(value['view'])) return false;
  if (value['session'] !== undefined && !isDesktopSessionView(value['session'])) return false;
  return true;
}

export function isDesktopPermissionsView(value: unknown): value is DesktopPermissionsView {
  if (!isRecord(value) || !isRecord(value['settings'])) return false;
  return typeof value['accessibility'] === 'boolean'
    && typeof value['screenRecording'] === 'boolean'
    && (value['sessionLocked'] === null || typeof value['sessionLocked'] === 'boolean')
    && value['platform'] === 'darwin'
    && (value['helperPid'] === undefined || isNonNegativeInteger(value['helperPid']))
    && (value['helperPath'] === undefined || isNonEmptyString(value['helperPath']))
    && typeof value['settings']['accessibility'] === 'string'
    && typeof value['settings']['screenRecording'] === 'string';
}

export function isDesktopPermissionsResponse(value: unknown): value is DesktopPermissionsResponse {
  if (!isRecord(value) || !isNonEmptyString(value['requestId'])) return false;
  return value['accepted'] === true
    ? isDesktopPermissionsView(value['permissions'])
    : isDesktopActionResponse(value);
}

/** Map a server error code to the wire vocabulary without importing server code. */
export function desktopErrorCode(code: string): DesktopErrorCode {
  switch (code) {
    case 'DESKTOP_SESSION_MISMATCH':
    case 'SESSION_NOT_FOUND':
      return 'unknown_session';
    case 'DESKTOP_CLOSED':
      return 'closed';
    case 'DESKTOP_HUMAN_CONTROL':
      return 'human_control';
    case 'DESKTOP_TRANSITION':
      return 'transitioning';
    case 'DESKTOP_RUN_BUSY':
      return 'run_busy';
    case 'DESKTOP_INPUT_INVALID':
      return 'invalid_action';
    case 'DESKTOP_PERMISSION_DENIED':
      return 'permission_denied';
    case 'DESKTOP_HELPER_UNAVAILABLE':
    case 'DESKTOP_HELPER_START_FAILED':
      return 'helper_unavailable';
    default:
      return 'internal';
  }
}

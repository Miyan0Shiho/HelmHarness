/**
 * Three-column shell geometry solver.
 *
 * Keeps the main conversation and right workbench side-by-side (same hierarchy,
 * sibling flex tracks) across full-screen AND non-fullscreen desktop windows
 * down to 660px. Only falls back to an overlay sheet on true mobile/ultra-narrow
 * viewports where `CENTER_MIN + RIGHTBAR_MIN` physically cannot fit.
 */

export const LEFT_SIDEBAR_WIDTH = 264;
export const CENTER_MIN = 380;
export const RIGHTBAR_MIN = 280;
export const RIGHTBAR_DEFAULT = 380;
export const RIGHTBAR_MAX_RATIO = 0.62;
export const SIDEBAR_DOCK_BREAKPOINT = 1024;
export const RIGHT_DOCK_MIN_VIEWPORT = CENTER_MIN + RIGHTBAR_MIN; // 660px

export interface ShellLayoutInput {
  readonly viewport: number;
  readonly leftOpen: boolean;
  readonly rightOpen: boolean;
  readonly rightWidth: number;
}

export interface ShellLayout {
  readonly viewport: number;
  readonly leftMode: 'dock' | 'drawer';
  readonly leftDockedOpen: boolean;
  readonly leftTrackWidth: number;
  readonly rightMode: 'dock' | 'drawer';
  readonly rightDockedOpen: boolean;
  readonly rightTrackWidth: number;
  readonly rightMaxWidth: number;
}

export function clampPx(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function solveShellLayout(input: ShellLayoutInput): ShellLayout {
  const viewport = Math.max(320, Math.round(input.viewport));
  const leftMode: 'dock' | 'drawer' = viewport >= SIDEBAR_DOCK_BREAKPOINT ? 'dock' : 'drawer';
  const leftDockedOpen = leftMode === 'dock' && input.leftOpen;
  const leftTrackWidth = leftDockedOpen ? LEFT_SIDEBAR_WIDTH : 0;

  const availableForRight = viewport - leftTrackWidth - CENTER_MIN;
  const canDockRight = availableForRight >= RIGHTBAR_MIN;
  const rightMode: 'dock' | 'drawer' = canDockRight ? 'dock' : 'drawer';
  const rightMaxWidth = canDockRight
    ? Math.max(RIGHTBAR_MIN, Math.min(availableForRight, Math.round(viewport * RIGHTBAR_MAX_RATIO)))
    : RIGHTBAR_MIN;
  const rightDockedOpen = rightMode === 'dock' && input.rightOpen;
  const rightTrackWidth = rightDockedOpen
    ? clampPx(input.rightWidth, RIGHTBAR_MIN, rightMaxWidth)
    : 0;

  return {
    viewport,
    leftMode,
    leftDockedOpen,
    leftTrackWidth,
    rightMode,
    rightDockedOpen,
    rightTrackWidth,
    rightMaxWidth,
  };
}

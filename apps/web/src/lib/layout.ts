/**
 * Three-column shell geometry solver.
 *
 * Aligns with DeepSeek Harness's column geometry: BOTH the left sidebar and
 * right workbench remain docked sibling columns (same hierarchy as main chat,
 * zero overlay backdrops) across full-screen AND non-fullscreen desktop windows.
 * Only falls back to overlay drawers on phone-sized viewports where side-by-side
 * columns physically cannot fit.
 */

export const LEFT_SIDEBAR_WIDTH = 264;
export const LEFT_SIDEBAR_COMPACT_WIDTH = 232;
export const CENTER_MIN = 360;
export const CENTER_COMPACT_MIN = 300;
export const RIGHTBAR_MIN = 280;
export const RIGHTBAR_DEFAULT = 380;
export const RIGHTBAR_MAX_RATIO = 0.62;
export const SIDEBAR_AUTO_COLLAPSE = 1024;
export const LEFT_DOCK_MIN_VIEWPORT = LEFT_SIDEBAR_COMPACT_WIDTH + CENTER_COMPACT_MIN; // 532px
export const RIGHT_DOCK_MIN_VIEWPORT = CENTER_COMPACT_MIN + RIGHTBAR_MIN; // 580px
export const THREE_COL_MIN_VIEWPORT = LEFT_SIDEBAR_WIDTH + CENTER_MIN + RIGHTBAR_MIN; // 904px

export interface ShellLayoutInput {
  readonly viewport: number;
  readonly leftOpen: boolean;
  readonly narrowLeftOpen: boolean;
  readonly rightOpen: boolean;
  readonly rightWidth: number;
}

export interface ShellLayout {
  readonly viewport: number;
  readonly isNarrowDesktop: boolean;
  readonly leftMode: 'dock' | 'drawer';
  readonly leftDockedOpen: boolean;
  readonly leftWidth: number;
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
  const leftCanDock = viewport >= LEFT_DOCK_MIN_VIEWPORT;
  const rightCanDock = viewport >= RIGHT_DOCK_MIN_VIEWPORT;
  const isNarrowDesktop = leftCanDock && viewport < SIDEBAR_AUTO_COLLAPSE;

  const leftMode: 'dock' | 'drawer' = leftCanDock ? 'dock' : 'drawer';
  const leftWidth = viewport >= 720 ? LEFT_SIDEBAR_WIDTH : LEFT_SIDEBAR_COMPACT_WIDTH;
  const leftWanted = isNarrowDesktop ? input.narrowLeftOpen : input.leftOpen;
  const leftDockedOpen = leftMode === 'dock' && leftWanted;
  const leftTrackWidth = leftDockedOpen ? leftWidth : 0;

  const rightMode: 'dock' | 'drawer' = rightCanDock ? 'dock' : 'drawer';
  const centerFloor = viewport >= 720 ? CENTER_MIN : CENTER_COMPACT_MIN;
  const availableForRight = viewport - leftTrackWidth - centerFloor;
  const canFitRight = rightMode === 'dock' && availableForRight >= RIGHTBAR_MIN;
  const rightMaxWidth = canFitRight
    ? Math.max(RIGHTBAR_MIN, Math.min(availableForRight, Math.round(viewport * RIGHTBAR_MAX_RATIO)))
    : RIGHTBAR_MIN;
  const rightDockedOpen = canFitRight && input.rightOpen;
  const rightTrackWidth = rightDockedOpen
    ? clampPx(input.rightWidth, RIGHTBAR_MIN, rightMaxWidth)
    : 0;

  return {
    viewport,
    isNarrowDesktop,
    leftMode,
    leftDockedOpen,
    leftWidth,
    leftTrackWidth,
    rightMode,
    rightDockedOpen,
    rightTrackWidth,
    rightMaxWidth,
  };
}

/**
 * Pure helpers for scripts/desktop/verify-native.mjs.
 *
 * Kept dependency-free so the hidden-window selection rule can be tested
 * without a helper, permissions or a real desktop.
 */

export const FIXTURE_TITLE = 'HelmHarness Desktop Fixture';

export function isVisibleWindow(window) {
  return typeof window === 'object' && window !== null
    && window.isOnScreen === true
    && typeof window.bounds === 'object' && window.bounds !== null
    && Number.isFinite(window.bounds.width) && window.bounds.width > 0
    && Number.isFinite(window.bounds.height) && window.bounds.height > 0;
}

/**
 * Select only the fixture's own visible window.
 *
 * The fixture writes its real NSWindow.windowNumber to the state file. When
 * that number is known, it must match a visible window exactly; a hidden or
 * stale window is never substituted. Without a number, a unique visible window
 * with the fixture title is required.
 */
export function selectOwnVisibleWindow(windows, state, expectedTitle = FIXTURE_TITLE) {
  if (!Array.isArray(windows)) return null;
  const visible = windows.filter(isVisibleWindow);
  const expected = state !== null && typeof state === 'object'
    && Number.isInteger(state.windowNumber) && state.windowNumber > 0
    ? String(state.windowNumber)
    : null;
  if (expected !== null) {
    return visible.find(window => String(window.windowId) === expected) ?? null;
  }
  const titled = visible.filter(window => typeof window.title === 'string' && window.title.includes(expectedTitle));
  if (titled.length === 1) return titled[0];
  if (visible.length === 1) return visible[0];
  return null;
}

/** True only for a decoded PNG signature. */
export function isPngSignature(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 8) return false;
  return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
}

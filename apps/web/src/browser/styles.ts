/**
 * Browser panel styles. A single injected stylesheet keeps the esbuild plugin
 * bundle free of a CSS loader while still using the shell's design variables.
 */

const STYLE_ID = 'helmharness-browser-panel-styles'

export const BROWSER_PANEL_CSS = `
.hhb-root {
  --hhb-hairline: var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06));
  --hhb-line: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.12));
  --hhb-stage: var(--dsw-alias-bg-module-platform, #f5f6f7);
  --hhb-surface: var(--dsw-alias-bg-base, #fff);
  --hhb-ink: var(--dsw-alias-label-primary, #0f1115);
  --hhb-ink-2: var(--dsw-alias-label-secondary, #61666b);
  --hhb-ink-3: var(--dsw-alias-label-tertiary, #81858c);
  --hhb-agent: var(--dsw-alias-state-business-primary, #4176e6);
  --hhb-agent-soft: var(--dsw-alias-state-business-tertiary, #e4edfd);
  --hhb-human: var(--dsw-alias-state-warn-primary, #f59e0b);
  --hhb-human-soft: var(--dsw-alias-state-warn-tertiary, #fef5e7);
  --hhb-danger: var(--dsw-alias-state-error-primary, #ec1313);
  --hhb-radius: var(--dsw-radius-sm, 8px);
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: hidden;
  background: var(--hhb-surface);
  color: var(--hhb-ink);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.45;
  container-type: inline-size;
}
.hhb-root *, .hhb-root *::before, .hhb-root *::after { box-sizing: border-box; }
.hhb-root button, .hhb-root input, .hhb-root textarea { font-family: inherit; }

.hhb-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
  padding: 6px 10px;
  border-bottom: 1px solid var(--dsw-alias-state-warn-secondary, #f7ad31);
  background: var(--hhb-human-soft);
  color: var(--dsw-alias-state-warn-label, #dd8629);
  font-size: 11.5px;
}
.hhb-bannerText { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hhb-bannerAction {
  margin-left: auto;
  flex: 0 0 auto;
  border: 0;
  padding: 2px 4px;
  border-radius: 4px;
  background: transparent;
  color: inherit;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.hhb-bannerAction:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, 0.06)); }

.hhb-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  padding: 6px 10px;
  border-bottom: 1px solid var(--hhb-hairline);
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
}
.hhb-tabs::-webkit-scrollbar { display: none; }
.hhb-tab {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: 0 0 auto;
  min-width: 0;
  max-width: 190px;
  height: 26px;
  padding: 0 3px 0 2px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--hhb-ink-2);
  font-size: 12px;
}
.hhb-tabSelect {
  display: block;
  min-width: 0;
  max-width: 158px;
  height: 24px;
  padding: 0 5px 0 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  overflow: hidden;
}
.hhb-tabSelect:disabled { cursor: default; }
.hhb-tabSelect:focus-visible { outline-offset: -2px; }
.hhb-tab:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, 0.06)); }
.hhb-tab[data-active="true"] {
  border-color: var(--hhb-line);
  background: var(--dsw-alias-bg-layer-2, #fff);
  color: var(--hhb-ink);
}
.hhb-tabTitle { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hhb-tabClose {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--hhb-ink-3);
  cursor: pointer;
  opacity: 0;
}
.hhb-tabClose:disabled { opacity: 0 !important; pointer-events: none; }
.hhb-tab:hover .hhb-tabClose, .hhb-tab[data-active="true"] .hhb-tabClose, .hhb-tabClose:focus-visible { opacity: 1; }
.hhb-tabClose:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, 0.06)); color: var(--hhb-ink); }
.hhb-tabAdd {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 26px;
  height: 26px;
  margin-left: 2px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--hhb-ink-2);
  cursor: pointer;
}
.hhb-tabAdd:hover { border-color: var(--hhb-line); color: var(--hhb-ink); }

.hhb-toolbar {
  display: flex;
  align-items: center;
  gap: 3px;
  flex: 0 0 auto;
  padding: 6px 10px;
  border-bottom: 1px solid var(--hhb-hairline);
}
.hhb-iconButton {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--hhb-ink-2);
  cursor: pointer;
}
.hhb-iconButton:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, 0.06));
  color: var(--hhb-ink);
}
.hhb-iconButton:disabled { opacity: 0.35; cursor: default; }
.hhb-addressWrap {
  position: relative;
  display: flex;
  align-items: center;
  flex: 1 1 auto;
  min-width: 96px;
  margin: 0 4px;
}
.hhb-addressIcon {
  position: absolute;
  left: 8px;
  display: grid;
  place-items: center;
  color: var(--hhb-ink-3);
  pointer-events: none;
}
.hhb-address {
  width: 100%;
  height: 30px;
  padding: 0 9px 0 28px;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--hhb-ink-2);
  font-size: 12.5px;
  line-height: 28px;
  outline: none;
  text-overflow: ellipsis;
}
.hhb-address[data-editable="false"] {
  border-color: transparent;
  background: transparent;
  box-shadow: none;
}
.hhb-address[data-editable="true"] {
  border-color: var(--hhb-line);
  background: var(--dsw-alias-bg-layer-2, #fff);
  color: var(--hhb-ink);
}
.hhb-address[data-editable="true"]:focus {
  border-color: var(--hhb-agent);
  box-shadow: 0 0 0 2px var(--hhb-agent-soft);
}
.hhb-address::placeholder { color: var(--hhb-ink-3); }

.hhb-stage {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1 1 auto;
  min-height: 0;
  padding: 42px 12px 12px;
  overflow: hidden;
  background: var(--hhb-stage);
}
.hhb-viewTools {
  position: absolute;
  top: 8px;
  right: 12px;
  left: 12px;
  display: flex;
  align-items: center;
  gap: 8px;
}
.hhb-scaleOptions { display: inline-flex; border: 1px solid var(--hhb-line); border-radius: 6px; overflow: hidden; }
.hhb-scaleOptions button, .hhb-panToggle {
  min-height: 26px;
  padding: 0 9px;
  border: 0;
  background: var(--hhb-surface);
  color: var(--hhb-ink-2);
  font-size: 12px;
  cursor: pointer;
}
.hhb-scaleOptions button + button { border-left: 1px solid var(--hhb-line); }
.hhb-panToggle { border: 1px solid var(--hhb-line); border-radius: 6px; }
.hhb-scaleOptions button[aria-pressed="true"], .hhb-panToggle[aria-pressed="true"] { color: var(--hhb-ink); background: var(--dsw-alias-bg-layer-2, #e9ebee); font-weight: 600; }
.hhb-scaleOptions button:disabled { opacity: 0.45; cursor: default; }
.hhb-readout {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--hhb-ink-3);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 10px;
  line-height: 1;
  letter-spacing: 0.03em;
  pointer-events: none;
}
.hhb-readoutDot { width: 4px; height: 4px; border-radius: 50%; background: currentColor; opacity: 0.55; }
.hhb-stageBody {
  position: relative;
  overflow: auto;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}
.hhb-frameCanvas { display: flex; align-items: center; justify-content: center; min-width: 100%; min-height: 100%; width: max-content; }
.hhb-frame {
  position: relative;
  flex: 0 0 auto;
  overflow: hidden;
  border-radius: 6px;
  background: #fff;
  box-shadow: 0 0 0 1px var(--hhb-line);
  transition: box-shadow 140ms ease;
}
.hhb-frame[data-frame-tone="agent"] {
  box-shadow: 0 0 0 2px var(--hhb-agent);
}
.hhb-frame[data-frame-tone="human"],
.hhb-frame[data-input-focused="true"] {
  box-shadow: 0 0 0 2px var(--hhb-human);
}
.hhb-frameImage {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  user-select: none;
  -webkit-user-drag: none;
}
.hhb-overlay {
  position: absolute;
  inset: 0;
  touch-action: none;
  cursor: default;
}
.hhb-overlay[data-moving="true"] { cursor: grab; }
.hhb-overlay[data-moving="true"]:active { cursor: grabbing; }
.hhb-framePlaceholder {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  width: 100%;
  height: 100%;
  color: var(--hhb-ink-3);
  font-size: 12px;
  background: #fff;
}
.hhb-progress {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 2px;
  overflow: hidden;
  background: transparent;
}
.hhb-progressBar {
  width: 34%;
  height: 100%;
  background: var(--hhb-agent);
  animation: hhb-slide 1.15s ease-in-out infinite;
}
@keyframes hhb-slide {
  0% { transform: translateX(-120%); }
  100% { transform: translateX(330%); }
}

.hhb-stageState {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  width: min(100%, 330px);
  padding: 24px 20px;
  text-align: center;
}
.hhb-emptyMark {
  display: grid;
  place-items: center;
  width: 64px;
  height: 48px;
  border: 1px solid var(--hhb-line);
  border-radius: 8px;
  background: var(--hhb-surface);
  color: var(--hhb-ink-3);
}
.hhb-emptyMark[data-tone="error"] { border-color: var(--dsw-alias-state-error-secondary, #f25a5a); color: var(--hhb-danger); }
.hhb-emptyTitle { margin: 0; color: var(--hhb-ink); font-size: 14px; font-weight: 600; line-height: 1.4; }
.hhb-emptyBody { margin: 0; color: var(--hhb-ink-2); font-size: 12px; line-height: 1.65; overflow-wrap: anywhere; }
.hhb-primaryButton {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 30px;
  padding: 0 14px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: var(--hhb-agent);
  color: var(--dsw-alias-label-primary-inverted, #fff);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.hhb-primaryButton:hover:not(:disabled) { filter: brightness(0.95); }
.hhb-primaryButton:disabled { opacity: 0.5; cursor: default; }

.hhb-status {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: 0 0 auto;
  min-height: 46px;
  padding: 7px 10px;
  border-top: 1px solid var(--hhb-hairline);
  background: var(--hhb-surface);
}
.hhb-statusRail {
  flex: 0 0 auto;
  width: 2px;
  height: 26px;
  border-radius: 2px;
  background: var(--dsw-alias-state-idle-primary, #cfd3d6);
}
.hhb-status[data-tone="agent"] .hhb-statusRail { background: var(--hhb-agent); }
.hhb-status[data-tone="human"] .hhb-statusRail { background: var(--hhb-human); }
.hhb-status[data-tone="error"] .hhb-statusRail { background: var(--hhb-danger); }
.hhb-statusText { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.hhb-statusLabel { color: var(--hhb-ink); font-size: 12.5px; font-weight: 600; line-height: 1.35; }
.hhb-statusHint {
  min-width: 0;
  overflow: hidden;
  color: var(--hhb-ink-2);
  font-size: 11px;
  line-height: 1.35;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hhb-statusHint[data-error="true"] { color: var(--hhb-danger); white-space: normal; }
.hhb-statusRight {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
  margin-left: auto;
}
.hhb-liveDot { width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-success-primary, #22a06b); }
.hhb-liveDot[data-stream="connecting"], .hhb-liveDot[data-stream="idle"] { background: var(--dsw-alias-state-idle-primary, #cfd3d6); }
.hhb-liveDot[data-stream="reconnecting"] { background: var(--hhb-human); }
.hhb-liveDot[data-stream="failed"] { background: var(--hhb-danger); }
.hhb-viewportText {
  color: var(--hhb-ink-3);
  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 10.5px;
  letter-spacing: 0.02em;
  white-space: nowrap;
}
.hhb-controlButton {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 11px;
  border: 1px solid transparent;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
}
.hhb-controlButton[data-variant="primary"] { background: var(--hhb-agent); color: var(--dsw-alias-label-primary-inverted, #fff); }
.hhb-controlButton[data-variant="release"] {
  border-color: var(--dsw-alias-state-warn-secondary, #f7ad31);
  background: transparent;
  color: var(--dsw-alias-state-warn-label, #dd8629);
}
.hhb-controlButton[data-variant="quiet"] {
  border-color: var(--hhb-line);
  background: transparent;
  color: var(--hhb-ink);
}
.hhb-controlButton:hover:not(:disabled) { filter: brightness(0.97); }
.hhb-controlButton[data-variant="release"]:hover:not(:disabled) { background: var(--hhb-human-soft); }
.hhb-controlButton:disabled { opacity: 0.45; cursor: default; }

.hhb-inputSink {
  position: absolute;
  top: 0;
  left: 0;
  width: 1px;
  height: 1px;
  padding: 0;
  border: 0;
  opacity: 0;
  resize: none;
  pointer-events: none;
}
.hhb-srOnly {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}

.hhb-root :focus-visible { outline: 2px solid var(--hhb-agent); outline-offset: 1px; }
.hhb-controlButton:focus-visible, .hhb-primaryButton:focus-visible { outline-offset: 2px; }

@container (max-width: 440px) {
  .hhb-toolbar { flex-wrap: wrap; padding-bottom: 8px; }
  .hhb-addressWrap { order: 10; flex: 1 0 100%; margin: 4px 0 0; }
  .hhb-stage { padding: 42px 8px 8px; }
  .hhb-frameCanvas { align-items: flex-start; }
  .hhb-viewTools { right: 8px; left: 8px; }
  .hhb-status { flex-wrap: wrap; row-gap: 8px; }
  .hhb-statusRight { width: 100%; margin-left: 0; justify-content: flex-end; }
  .hhb-controlButton { flex: 1 1 auto; }
  .hhb-statusHint { white-space: normal; }
}

@media (prefers-reduced-motion: reduce) {
  .hhb-frame { transition: none; }
  .hhb-progressBar { animation: none; width: 100%; opacity: 0.55; }
}
`

/** Inject the panel stylesheet once per document. */
export function ensureBrowserPanelStyles(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = BROWSER_PANEL_CSS
  document.head.append(style)
}

import { pathBasename } from '../../lib/format.ts';

export interface SerializedComposerContent {
  readonly text: string;
  readonly skills: readonly string[];
  readonly files: readonly string[];
  readonly isEmpty: boolean;
}

export interface ActiveCaretText {
  readonly node: Text;
  readonly offset: number;
  readonly textBefore: string;
}

const COMPASS_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;opacity:0.9"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>';

const FILE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;opacity:0.9"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>';

const CLOSE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

export function createInlineTokenElement(
  kind: 'skill' | 'file',
  value: string,
  onMutated: () => void,
): HTMLSpanElement {
  const pill = document.createElement('span');
  pill.contentEditable = 'false';
  pill.dataset.inlineToken = kind;
  pill.dataset.tokenValue = value;
  if (kind === 'skill') {
    pill.dataset.selectedSkill = value;
    pill.title = `技能 /skill:${value}（发送时自动激活）`;
  } else {
    pill.dataset.selectedFile = value;
    pill.title = `工作区文件 @${value}`;
  }
  pill.className = [
    'inline-flex items-center gap-1 align-baseline mx-[2px] pl-1.5 pr-1 py-[1px]',
    'rounded-[5px] border border-[var(--hh-link-border)] bg-[var(--hh-link-bg)]',
    'text-[12.5px] leading-[1.35] text-[var(--hh-link)] select-none whitespace-nowrap max-w-[240px]',
  ].join(' ');

  const icon = document.createElement('span');
  icon.className = 'inline-flex items-center shrink-0';
  icon.innerHTML = kind === 'skill' ? COMPASS_SVG : FILE_SVG;

  const label = document.createElement('span');
  label.className = 'font-mono text-[12px] font-medium truncate';
  label.textContent = kind === 'skill' ? value : pathBasename(value);

  const removeBtn = document.createElement('button');
  removeBtn.type = 'button';
  removeBtn.tabIndex = -1;
  removeBtn.setAttribute('aria-label', kind === 'skill' ? `移除技能 ${value}` : `移除文件 ${value}`);
  removeBtn.className =
    'inline-flex items-center justify-center p-[1px] rounded hover:bg-[var(--hh-link-bg-hover)] text-[var(--hh-link)] opacity-60 hover:opacity-100 cursor-pointer shrink-0 transition-opacity';
  removeBtn.innerHTML = CLOSE_SVG;
  removeBtn.addEventListener('mousedown', e => {
    e.preventDefault();
    e.stopPropagation();
  });
  removeBtn.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    const next = pill.nextSibling;
    pill.remove();
    // Clean up single trailing spacer if it was inserted right after the pill
    if (next && next.nodeType === Node.TEXT_NODE && next.textContent === ' ') {
      next.parentNode?.removeChild(next);
    }
    onMutated();
  });

  pill.append(icon, label, removeBtn);
  return pill;
}

export function serializeEditor(root: HTMLElement): SerializedComposerContent {
  const skills: string[] = [];
  const files: string[] = [];
  const parts: string[] = [];

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const cleaned = (node.textContent ?? '').replaceAll('\u200B', '');
      if (cleaned) parts.push(cleaned);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const tokenKind = el.dataset.inlineToken;
    const tokenValue = el.dataset.tokenValue;
    if ((tokenKind === 'skill' || tokenKind === 'file') && tokenValue) {
      if (tokenKind === 'skill') {
        skills.push(tokenValue);
        parts.push(`/skill:${tokenValue}`);
      } else {
        files.push(tokenValue);
        parts.push(`@${tokenValue}`);
      }
      return;
    }
    if (el.tagName === 'BR') {
      parts.push('\n');
      return;
    }
    const isBlock = el.tagName === 'DIV' || el.tagName === 'P';
    if (isBlock && parts.length > 0 && !parts[parts.length - 1]!.endsWith('\n')) {
      parts.push('\n');
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }
  };

  for (const child of Array.from(root.childNodes)) {
    walk(child);
  }

  // Strip a single browser-inserted trailing newline inside empty contentEditable
  let raw = parts.join('');
  if (raw === '\n' && skills.length === 0 && files.length === 0) raw = '';

  return {
    text: raw,
    skills: Array.from(new Set(skills)),
    files: Array.from(new Set(files)),
    isEmpty: raw.trim() === '' && skills.length === 0 && files.length === 0,
  };
}

export function hydrateEditorFromText(
  root: HTMLElement,
  serialized: string,
  onMutated: () => void,
): void {
  root.innerHTML = '';
  if (!serialized) return;

  const tokenRe = /((?<![a-zA-Z0-9_/:])\/skill:([a-zA-Z0-9_-]+))|((?<![a-zA-Z0-9_])@([A-Za-z0-9._/\-:#]+))/g;
  const lines = serialized.split('\n');
  lines.forEach((line, lineIdx) => {
    if (lineIdx > 0) root.append(document.createElement('br'));
    let last = 0;
    let m: RegExpExecArray | null;
    tokenRe.lastIndex = 0;
    while ((m = tokenRe.exec(line)) !== null) {
      if (m.index > last) {
        root.append(document.createTextNode(line.slice(last, m.index)));
      }
      if (m[2]) {
        root.append(createInlineTokenElement('skill', m[2], onMutated));
      } else if (m[4]) {
        root.append(createInlineTokenElement('file', m[4], onMutated));
      }
      last = m.index + m[0].length;
    }
    if (last < line.length) {
      root.append(document.createTextNode(line.slice(last)));
    }
  });
}

export function moveCaretToEnd(root: HTMLElement): void {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(root);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

export function getActiveCaretText(root: HTMLElement): ActiveCaretText | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!range.collapsed || !root.contains(range.startContainer)) return null;

  if (range.startContainer.nodeType === Node.TEXT_NODE) {
    const node = range.startContainer as Text;
    const offset = range.startOffset;
    return {
      node,
      offset,
      textBefore: (node.textContent ?? '').slice(0, offset),
    };
  }
  return null;
}

export function replaceRangeInTextNode(
  root: HTMLElement,
  node: Text,
  start: number,
  end: number,
  replacement: string | { readonly kind: 'skill' | 'file'; readonly value: string },
  onMutated: () => void,
): { readonly node: Text; readonly offset: number } | null {
  const parent = node.parentNode;
  if (!parent || !root.contains(node)) return null;
  const full = node.textContent ?? '';
  const before = full.slice(0, start);
  const after = full.slice(end);

  const sel = window.getSelection();
  if (typeof replacement === 'string') {
    node.textContent = before + replacement + after;
    const nextOffset = before.length + replacement.length;
    if (sel) {
      const range = document.createRange();
      range.setStart(node, nextOffset);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    return { node, offset: nextOffset };
  }

  const pill = createInlineTokenElement(replacement.kind, replacement.value, onMutated);
  const trailingText = after.startsWith(' ') ? after : ` ${after}`;
  const afterNode = document.createTextNode(trailingText);

  if (before.length > 0) {
    node.textContent = before;
    parent.insertBefore(pill, node.nextSibling);
    parent.insertBefore(afterNode, pill.nextSibling);
  } else {
    parent.insertBefore(pill, node);
    parent.insertBefore(afterNode, node);
    parent.removeChild(node);
  }

  if (sel) {
    const range = document.createRange();
    range.setStart(afterNode, 1);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  }
  return { node: afterNode, offset: 1 };
}

export function insertInlineTokenAtSelection(
  root: HTMLElement,
  token: { readonly kind: 'skill' | 'file'; readonly value: string },
  onMutated: () => void,
): void {
  const pill = createInlineTokenElement(token.kind, token.value, onMutated);
  const spacer = document.createTextNode(' ');
  const sel = window.getSelection();

  if (sel && sel.rangeCount > 0 && root.contains(sel.getRangeAt(0).startContainer)) {
    const range = sel.getRangeAt(0);
    range.deleteContents();
    if (range.startContainer.nodeType === Node.TEXT_NODE) {
      const textNode = range.startContainer as Text;
      const offset = range.startOffset;
      const full = textNode.textContent ?? '';
      const before = full.slice(0, offset);
      const after = full.slice(offset);
      const parent = textNode.parentNode!;
      const afterNode = document.createTextNode(after.startsWith(' ') ? after : ` ${after}`);
      if (before.length > 0) {
        textNode.textContent = before;
        parent.insertBefore(pill, textNode.nextSibling);
        parent.insertBefore(afterNode, pill.nextSibling);
      } else {
        parent.insertBefore(pill, textNode);
        parent.insertBefore(afterNode, textNode);
        parent.removeChild(textNode);
      }
      const nextRange = document.createRange();
      nextRange.setStart(afterNode, 1);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);
      return;
    }
    range.insertNode(spacer);
    range.insertNode(pill);
    const nextRange = document.createRange();
    nextRange.setStart(spacer, 1);
    nextRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(nextRange);
    return;
  }

  root.append(pill, spacer);
  moveCaretToEnd(root);
}

/**
 * Handles atomic Backspace deletion of an inline pill right before the caret
 * (including when only the auto-inserted single space separates the caret from the pill).
 */
export function tryDeleteTokenBeforeCaret(root: HTMLElement): boolean {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  if (!range.collapsed || !root.contains(range.startContainer)) return false;

  const isToken = (n: Node | null): n is HTMLElement =>
    Boolean(n && n.nodeType === Node.ELEMENT_NODE && (n as HTMLElement).dataset.inlineToken);

  if (range.startContainer.nodeType === Node.TEXT_NODE) {
    const textNode = range.startContainer as Text;
    const offset = range.startOffset;
    const prev = textNode.previousSibling;
    if (offset === 0 && isToken(prev)) {
      prev.remove();
      return true;
    }
    // If caret is right after the single spacer space immediately following a pill, delete both
    if (offset === 1 && textNode.textContent?.startsWith(' ') && isToken(prev)) {
      prev.remove();
      textNode.textContent = textNode.textContent.slice(1);
      const nextRange = document.createRange();
      nextRange.setStart(textNode, 0);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);
      return true;
    }
    return false;
  }

  if (range.startContainer.nodeType === Node.ELEMENT_NODE && range.startOffset > 0) {
    const prev = range.startContainer.childNodes[range.startOffset - 1] ?? null;
    if (isToken(prev)) {
      prev.remove();
      return true;
    }
  }
  return false;
}

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type {
  JsonObject,
  JsonValue,
  PreparedToolCall,
  ToolCall,
  ToolDefinition,
  ToolExecutionContext,
  ToolRegistry,
  ToolResult,
} from '@helmharness/runtime';
import { ToolInputError } from '@helmharness/runtime';
import { BrowserControlError, type BrowserController } from './controller.ts';

const EmptyInput = z.object({}).strict();
const NavigateInput = z.object({ url: z.string().min(1).max(4096) }).strict();
const ClickInput = z.object({ selector: z.string().min(1).max(500) }).strict();
const FillInput = z.object({
  selector: z.string().min(1).max(500),
  text: z.string().max(10_000),
}).strict();
const PressInput = z.object({ key: z.string().min(1).max(50) }).strict();
const WaitInput = z.object({
  selector: z.string().min(1).max(500),
  timeoutMs: z.number().int().min(100).max(30_000).default(5000),
}).strict();
const TabInput = z.object({ pageId: z.string().min(1).max(100) }).strict();
const TabOpenInput = z.object({ url: z.string().min(1).max(4096).optional() }).strict();
const HistoryInput = z.object({ action: z.enum(['back', 'forward', 'reload']) }).strict();
const ScrollInput = z.object({
  deltaX: z.number().int().min(-10_000).max(10_000).default(0),
  deltaY: z.number().int().min(-10_000).max(10_000).default(500),
}).strict();
const LocateInput = z.object({
  selector: z.string().min(1).max(500),
  limit: z.number().int().min(1).max(50).default(10),
}).strict();

const EMPTY_SCHEMA: JsonObject = { type: 'object', additionalProperties: false, properties: {}, required: [] };
const NAVIGATE_SCHEMA: JsonObject = {
  type: 'object', additionalProperties: false,
  properties: {
    url: { type: 'string', description: 'Absolute http(s) URL to open in the controlled browser.' },
  },
  required: ['url'],
};
const SELECTOR_SCHEMA: JsonObject = {
  type: 'object', additionalProperties: false,
  properties: { selector: { type: 'string', description: 'CSS selector inside the active page.' } },
  required: ['selector'],
};
const FILL_SCHEMA: JsonObject = {
  type: 'object', additionalProperties: false,
  properties: {
    selector: { type: 'string', description: 'CSS selector for the input to fill.' },
    text: { type: 'string', description: 'Text to type into the input.' },
  },
  required: ['selector', 'text'],
};
const PRESS_SCHEMA: JsonObject = {
  type: 'object', additionalProperties: false,
  properties: { key: { type: 'string', description: 'Keyboard key, for example Enter, Tab or Escape.' } },
  required: ['key'],
};
const WAIT_SCHEMA: JsonObject = {
  type: 'object', additionalProperties: false,
  properties: {
    selector: { type: 'string', description: 'CSS selector to wait for.' },
    timeoutMs: { type: 'integer', minimum: 100, maximum: 30000, description: 'Maximum wait (default 5000 ms).' },
  },
  required: ['selector'],
};
const TAB_SCHEMA: JsonObject = {
  type: 'object', additionalProperties: false,
  properties: { pageId: { type: 'string', description: 'Tab id returned by browser_tabs.' } },
  required: ['pageId'],
};
const TAB_OPEN_SCHEMA: JsonObject = {
  type: 'object', additionalProperties: false,
  properties: {
    url: { type: 'string', description: 'Optional http(s) URL; omit for an empty tab.' },
  },
  required: [],
};
const HISTORY_SCHEMA: JsonObject = {
  type: 'object', additionalProperties: false,
  properties: {
    action: { type: 'string', enum: ['back', 'forward', 'reload'], description: 'History operation.' },
  },
  required: ['action'],
};
const SCROLL_SCHEMA: JsonObject = {
  type: 'object', additionalProperties: false,
  properties: {
    deltaX: { type: 'integer', minimum: -10000, maximum: 10000, description: 'Horizontal wheel delta (default 0).' },
    deltaY: { type: 'integer', minimum: -10000, maximum: 10000, description: 'Vertical wheel delta (default 500).' },
  },
  required: [],
};
const LOCATE_SCHEMA: JsonObject = {
  type: 'object', additionalProperties: false,
  properties: {
    selector: { type: 'string', description: 'CSS selector to locate.' },
    limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum elements (default 10).' },
  },
  required: ['selector'],
};

const DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'browser_observe',
    description: 'Read the active page URL, title, visible text, tabs, cookies and stream state. Read-only; allowed while a human holds control.',
    inputSchema: EMPTY_SCHEMA,
    requiresApproval: false,
  },
  {
    name: 'browser_screenshot',
    description: 'Capture the active page as a PNG in the browser artifact directory. Read-only; allowed while a human holds control.',
    inputSchema: EMPTY_SCHEMA,
    requiresApproval: false,
  },
  {
    name: 'browser_locate',
    description: 'List elements matching a CSS selector with tag, text, attributes, bounding box and visibility. Read-only.',
    inputSchema: LOCATE_SCHEMA,
    requiresApproval: false,
  },
  {
    name: 'browser_downloads',
    description: 'List downloads captured by the controlled browser, including sanitized filename and local path. Read-only.',
    inputSchema: EMPTY_SCHEMA,
    requiresApproval: false,
  },
  {
    name: 'browser_navigate',
    description: 'Navigate the active controlled-browser tab to an http(s) URL. Blocked while a human holds control.',
    inputSchema: NAVIGATE_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'browser_click',
    description: 'Click the first element matching a CSS selector in the active tab. Blocked while a human holds control.',
    inputSchema: SELECTOR_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'browser_fill',
    description: 'Fill an input in the active tab. Blocked while a human holds control.',
    inputSchema: FILL_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'browser_press',
    description: 'Press one keyboard key in the active tab. Blocked while a human holds control.',
    inputSchema: PRESS_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'browser_wait',
    description: 'Wait for an element to appear. Aborted by human takeover. Blocked while a human holds control.',
    inputSchema: WAIT_SCHEMA,
    requiresApproval: false,
  },
  {
    name: 'browser_scroll',
    description: 'Scroll the active page with wheel deltas and return the resulting scroll position. Blocked while a human holds control.',
    inputSchema: SCROLL_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'browser_history',
    description: 'Go back, go forward or reload the active tab. Blocked while a human holds control.',
    inputSchema: HISTORY_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'browser_tabs',
    description: 'List tabs in the same controlled browser context. Read-only; allowed while a human holds control.',
    inputSchema: EMPTY_SCHEMA,
    requiresApproval: false,
  },
  {
    name: 'browser_tab_open',
    description: 'Open a new tab in the same controlled context, optionally navigating to an http(s) URL. Blocked while a human holds control.',
    inputSchema: TAB_OPEN_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'browser_tab_close',
    description: 'Close one controlled-browser tab. Blocked while a human holds control.',
    inputSchema: TAB_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'browser_tab_select',
    description: 'Bring one controlled-browser tab to the front. Blocked while a human holds control.',
    inputSchema: TAB_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'browser_cookies',
    description: 'List cookie names, domains and value digests from the controlled context. Values are never returned.',
    inputSchema: EMPTY_SCHEMA,
    requiresApproval: false,
  },
];

type ToolName = (typeof DEFINITIONS)[number]['name'];

interface PreparedState {
  readonly tool: ToolName;
  readonly input: JsonObject;
}

function parseToolInput<T>(schema: z.ZodType<T>, name: string, input: JsonValue): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue =>
      issue.path.length === 0 ? issue.message : issue.path.join('.') + ': ' + issue.message,
    );
    throw new ToolInputError(name + ' input does not match its schema.', issues);
  }
  return parsed.data;
}

function errorResult(message: string): ToolResult {
  return { content: message, isError: true };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function controlFailure(error: unknown): ToolResult | null {
  if (error instanceof BrowserControlError) {
    return errorResult('Browser action rejected [' + error.code + ']: ' + error.message);
  }
  return null;
}

export interface BrowserArtifactOptions {
  /** Absolute directory for screenshots captured through tools. */
  readonly artifactsDir: string;
}

export class BrowserToolRegistry implements ToolRegistry {
  readonly #controller: BrowserController;
  readonly #artifactsDir: string;
  readonly #prepared = new Map<string, PreparedState>();

  constructor(controller: BrowserController, options: BrowserArtifactOptions) {
    this.#controller = controller;
    this.#artifactsDir = options.artifactsDir;
  }

  list(): readonly ToolDefinition[] {
    return DEFINITIONS;
  }

  async prepare(call: ToolCall, input: JsonValue): Promise<PreparedToolCall> {
    const name = call.name as ToolName;
    const normalized = this.#normalize(name, input);
    this.#prepared.set(call.id, { tool: name, input: normalized });
    return { call, input: normalized };
  }

  async execute(prepared: PreparedToolCall, context: ToolExecutionContext): Promise<ToolResult> {
    const state = this.#prepared.get(context.toolCallId);
    if (state === undefined) {
      throw new ToolInputError('Tool call was not prepared by this registry.', []);
    }
    if (prepared.call.id !== context.toolCallId || prepared.call.name !== state.tool) {
      throw new ToolInputError('Prepared tool call does not match its execution context.', []);
    }
    try {
      const input = this.#validatePrepared(state, prepared.input);
      switch (state.tool) {
        case 'browser_observe':
          return await this.#observe();
        case 'browser_screenshot':
          return await this.#screenshot();
        case 'browser_locate': {
          const elements = await this.#controller.locate(String(input.selector), Number(input.limit));
          return { content: JSON.stringify({ elements }), isError: false };
        }
        case 'browser_downloads': {
          const downloads = await this.#controller.downloads();
          return { content: JSON.stringify({ downloads }), isError: false };
        }
        case 'browser_tabs':
          return { content: JSON.stringify({ tabs: this.#controller.tabs() }), isError: false };
        case 'browser_cookies':
          return { content: JSON.stringify({ cookies: await this.#controller.cookies() }), isError: false };
        case 'browser_navigate':
          await this.#controller.navigate(String(input.url));
          return { content: 'Navigated to ' + String(input.url) + '.', isError: false };
        case 'browser_click':
          await this.#controller.click(String(input.selector));
          return { content: 'Clicked ' + String(input.selector) + '.', isError: false };
        case 'browser_fill':
          await this.#controller.fill(String(input.selector), String(input.text));
          return { content: 'Filled ' + String(input.selector) + '.', isError: false };
        case 'browser_press':
          await this.#controller.press(String(input.key));
          return { content: 'Pressed ' + String(input.key) + '.', isError: false };
        case 'browser_wait':
          await this.#controller.waitFor(String(input.selector), Number(input.timeoutMs));
          return { content: 'Selector ' + String(input.selector) + ' is present.', isError: false };
        case 'browser_scroll': {
          const position = await this.#controller.scroll(Number(input.deltaX), Number(input.deltaY));
          return { content: JSON.stringify({ position }), isError: false };
        }
        case 'browser_history': {
          const action = String(input.action) as 'back' | 'forward' | 'reload';
          const url = await this.#controller.history(action);
          return {
            content: url === null ? 'History ' + action + ' had no entry.' : 'History ' + action + ' -> ' + url,
            isError: false,
          };
        }
        case 'browser_tab_open': {
          const url = input.url === undefined ? undefined : String(input.url);
          const pageId = url === undefined ? await this.#controller.newTab() : await this.#controller.newTab(url);
          return { content: 'Opened tab ' + pageId + '.', isError: false };
        }
        case 'browser_tab_close':
          await this.#controller.closeTab(String(input.pageId));
          return { content: 'Closed tab ' + String(input.pageId) + '.', isError: false };
        case 'browser_tab_select':
          await this.#controller.selectTab(String(input.pageId));
          return { content: 'Selected tab ' + String(input.pageId) + '.', isError: false };
        default:
          throw new ToolInputError('Unknown tool: ' + state.tool + '.', ['name']);
      }
    } catch (error) {
      const control = controlFailure(error);
      if (control !== null) return control;
      return errorResult(state.tool + ' failed: ' + messageOf(error));
    } finally {
      this.#prepared.delete(context.toolCallId);
    }
  }

  #validatePrepared(state: PreparedState, input: JsonValue): JsonObject {
    const normalized = this.#normalize(state.tool, input);
    if (JSON.stringify(normalized) !== JSON.stringify(state.input)) {
      throw new ToolInputError('Prepared input changed after schema validation.', []);
    }
    return normalized;
  }

  #normalize(name: ToolName, input: JsonValue): JsonObject {
    switch (name) {
      case 'browser_observe':
      case 'browser_screenshot':
      case 'browser_tabs':
      case 'browser_cookies':
      case 'browser_downloads': {
        parseToolInput(EmptyInput, name, input);
        return {};
      }
      case 'browser_locate': {
        const parsed = parseToolInput(LocateInput, name, input);
        return { selector: parsed.selector, limit: parsed.limit };
      }
      case 'browser_navigate': {
        const parsed = parseToolInput(NavigateInput, name, input);
        return { url: parsed.url };
      }
      case 'browser_click': {
        const parsed = parseToolInput(ClickInput, name, input);
        return { selector: parsed.selector };
      }
      case 'browser_fill': {
        const parsed = parseToolInput(FillInput, name, input);
        return { selector: parsed.selector, text: parsed.text };
      }
      case 'browser_press': {
        const parsed = parseToolInput(PressInput, name, input);
        return { key: parsed.key };
      }
      case 'browser_wait': {
        const parsed = parseToolInput(WaitInput, name, input);
        return { selector: parsed.selector, timeoutMs: parsed.timeoutMs };
      }
      case 'browser_scroll': {
        const parsed = parseToolInput(ScrollInput, name, input);
        return { deltaX: parsed.deltaX, deltaY: parsed.deltaY };
      }
      case 'browser_history': {
        const parsed = parseToolInput(HistoryInput, name, input);
        return { action: parsed.action };
      }
      case 'browser_tab_open': {
        const parsed = parseToolInput(TabOpenInput, name, input);
        if (parsed.url === undefined) return {};
        return { url: parsed.url };
      }
      case 'browser_tab_close':
      case 'browser_tab_select': {
        const parsed = parseToolInput(TabInput, name, input);
        return { pageId: parsed.pageId };
      }
      default:
        throw new ToolInputError('Unknown tool: ' + String(name) + '.', ['name']);
    }
  }

  async #observe(): Promise<ToolResult> {
    const observation = await this.#controller.observe();
    const content = {
      url: observation.url,
      title: observation.title,
      text: observation.text,
      control: observation.control,
      revision: observation.revision,
      tabs: observation.tabs,
      stream: observation.stream,
      cookies: observation.cookies,
      screenshot: observation.screenshot,
    };
    return { content: JSON.stringify(content), isError: false };
  }

  async #screenshot(): Promise<ToolResult> {
    const shot = await this.#controller.screenshot();
    mkdirSync(this.#artifactsDir, { recursive: true });
    const name = 'browser-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + shot.sha256.slice(0, 8) + '.png';
    const path = join(this.#artifactsDir, name);
    writeFileSync(path, shot.bytes, { mode: 0o600 });
    return {
      content: JSON.stringify({
        path,
        bytes: shot.bytes.length,
        width: shot.width,
        height: shot.height,
        sha256: shot.sha256,
      }),
      isError: false,
    };
  }
}

export function createBrowserTools(
  controller: BrowserController,
  options: BrowserArtifactOptions,
): BrowserToolRegistry {
  return new BrowserToolRegistry(controller, options);
}

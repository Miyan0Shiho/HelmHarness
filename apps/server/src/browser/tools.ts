import { createHash } from 'node:crypto';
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
    name: 'browser_tabs',
    description: 'List tabs in the same controlled browser context. Read-only; allowed while a human holds control.',
    inputSchema: EMPTY_SCHEMA,
    requiresApproval: false,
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
    switch (name) {
      case 'browser_observe':
      case 'browser_screenshot':
      case 'browser_tabs':
      case 'browser_cookies': {
        parseToolInput(EmptyInput, name, input);
        const state: PreparedState = { tool: name, input: {} };
        this.#prepared.set(call.id, state);
        return { call, input: {} };
      }
      case 'browser_navigate': {
        const parsed = parseToolInput(NavigateInput, name, input);
        const normalized: JsonObject = { url: parsed.url };
        this.#prepared.set(call.id, { tool: name, input: normalized });
        return { call, input: normalized };
      }
      case 'browser_click': {
        const parsed = parseToolInput(ClickInput, name, input);
        const normalized: JsonObject = { selector: parsed.selector };
        this.#prepared.set(call.id, { tool: name, input: normalized });
        return { call, input: normalized };
      }
      case 'browser_fill': {
        const parsed = parseToolInput(FillInput, name, input);
        const normalized: JsonObject = { selector: parsed.selector, text: parsed.text };
        this.#prepared.set(call.id, { tool: name, input: normalized });
        return { call, input: normalized };
      }
      case 'browser_press': {
        const parsed = parseToolInput(PressInput, name, input);
        const normalized: JsonObject = { key: parsed.key };
        this.#prepared.set(call.id, { tool: name, input: normalized });
        return { call, input: normalized };
      }
      case 'browser_wait': {
        const parsed = parseToolInput(WaitInput, name, input);
        const normalized: JsonObject = { selector: parsed.selector, timeoutMs: parsed.timeoutMs };
        this.#prepared.set(call.id, { tool: name, input: normalized });
        return { call, input: normalized };
      }
      case 'browser_tab_select': {
        const parsed = parseToolInput(TabInput, name, input);
        const normalized: JsonObject = { pageId: parsed.pageId };
        this.#prepared.set(call.id, { tool: name, input: normalized });
        return { call, input: normalized };
      }
      default:
        throw new ToolInputError('Unknown tool: ' + call.name + '.', ['name']);
    }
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
      case 'browser_cookies': {
        parseToolInput(EmptyInput, name, input);
        return {};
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
      case 'browser_tab_select': {
        const parsed = parseToolInput(TabInput, name, input);
        return { pageId: parsed.pageId };
      }
      default:
        throw new ToolInputError('Unknown tool: ' + name + '.', ['name']);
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

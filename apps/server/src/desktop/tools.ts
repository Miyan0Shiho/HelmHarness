/**
 * Desktop tool definitions for one session.
 *
 * preparation only validates and normalises input. Execution goes through the
 * session's DesktopController, which enforces control ownership, permissions,
 * observation revisions and cancellation. Every mutating action requires a
 * Runtime approval; read-only observations do not.
 */
import { z } from 'zod';
import { readFileSync } from 'node:fs';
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
import { TOOL_CONTENT_LIMITS, ToolInputError, normalizeToolResult } from '@helmharness/runtime';
import { DesktopController, type DesktopClickInput } from './controller.ts';
import { DesktopError } from './types.ts';

const MAX_TEXT_BYTES = 20_000;
const MAX_KEY_CHARS = 50;
const MAX_MODIFIERS = 6;
const MAX_ELEMENTS_OUTPUT = 500;
const EMPTY = z.object({}).strict();
const Modifiers = z.array(z.enum(['command', 'shift', 'option', 'control', 'fn'])).max(MAX_MODIFIERS);

const ListAppsInput = z.object({ query: z.string().min(1).max(200).optional() }).strict();
const GetAppInput = z.object({ selector: z.string().min(1).max(500) }).strict();
const ListWindowsInput = z.object({ appHandle: z.string().min(1).max(200) }).strict();
const ObserveInput = z.object({
  appHandle: z.string().min(1).max(200),
  windowId: z.string().min(1).max(40).optional(),
  maxElements: z.number().int().min(1).max(2000).default(800),
  maxDepth: z.number().int().min(1).max(60).default(30),
  includeMenus: z.boolean().default(false),
}).strict();
const ScreenshotInput = z.object({
  appHandle: z.string().min(1).max(200),
  windowId: z.string().min(1).max(40),
}).strict();
const ControlInput = z.object({
  action: z.enum(['take', 'release', 'release_inputs']),
  reason: z.string().min(1).max(500).optional(),
}).strict();
const ControlStatusInput = EMPTY;
const ActivateInput = z.object({ appHandle: z.string().min(1).max(200) }).strict();
const ElementBase = {
  appHandle: z.string().min(1).max(200),
  snapshotId: z.string().min(1).max(200),
  elementId: z.string().min(1).max(40),
  windowId: z.string().min(1).max(40).optional(),
  revision: z.number().int().min(0),
};
const InvokeInput = z.object(ElementBase).strict();
const PerformActionInput = z.object({
  ...ElementBase,
  action: z.string().min(1).max(200),
  argument: z.json().optional(),
}).strict();
const SetValueInput = z.object({ ...ElementBase, value: z.json() }).strict();
const SelectTextInput = z.object({
  ...ElementBase,
  text: z.string().min(1).max(2000),
  selectionType: z.enum(['text', 'cursor_before', 'cursor_after']).default('text'),
  prefix: z.string().max(500).optional(),
  suffix: z.string().max(500).optional(),
}).strict();
const ListActionsInput = z.object(ElementBase).strict();
const ClickInput = z.object({
  appHandle: z.string().min(1).max(200),
  windowId: z.string().min(1).max(40).optional(),
  snapshotId: z.string().min(1).max(200).optional(),
  elementId: z.string().min(1).max(40).optional(),
  x: z.number().finite().min(-1_000_000).max(1_000_000).optional(),
  y: z.number().finite().min(-1_000_000).max(1_000_000).optional(),
  revision: z.number().int().min(0),
  mouseButton: z.enum(['left', 'right', 'middle']).default('left'),
  clickCount: z.union([z.literal(1), z.literal(2)]).default(1),
  modifiers: Modifiers.default([]),
  holdMs: z.number().int().min(0).max(5000).optional(),
}).strict().superRefine((value, context) => {
  const element = value.elementId !== undefined;
  const coordinate = value.x !== undefined || value.y !== undefined;
  if (element === coordinate) {
    context.addIssue({ code: 'custom', message: 'Provide either elementId or x and y, not both.' });
  }
  if (element && value.snapshotId === undefined) {
    context.addIssue({ code: 'custom', message: 'Element clicks require snapshotId.', path: ['snapshotId'] });
  }
  if (coordinate && (value.windowId === undefined || value.x === undefined || value.y === undefined)) {
    context.addIssue({ code: 'custom', message: 'Coordinate clicks require windowId, x and y.' });
  }
  if (value.mouseButton !== 'left' && value.clickCount !== 1) {
    context.addIssue({ code: 'custom', message: 'Only left clicks support double click.' });
  }
});
const ScrollInput = z.object({
  appHandle: z.string().min(1).max(200),
  windowId: z.string().min(1).max(40),
  x: z.number().finite().min(-1_000_000).max(1_000_000),
  y: z.number().finite().min(-1_000_000).max(1_000_000),
  deltaLinesX: z.number().int().min(-10).max(10).default(0),
  deltaLinesY: z.number().int().min(-10).max(10).default(0),
  snapshotId: z.string().min(1).max(200).optional(),
  revision: z.number().int().min(0),
}).strict().refine(value => value.deltaLinesX !== 0 || value.deltaLinesY !== 0,
  'At least one scroll delta must be nonzero.');
const DragInput = z.object({
  appHandle: z.string().min(1).max(200),
  windowId: z.string().min(1).max(40),
  fromX: z.number().finite().min(-1_000_000).max(1_000_000),
  fromY: z.number().finite().min(-1_000_000).max(1_000_000),
  toX: z.number().finite().min(-1_000_000).max(1_000_000),
  toY: z.number().finite().min(-1_000_000).max(1_000_000),
  durationMs: z.number().int().min(1).max(5000),
  steps: z.number().int().min(1).max(240),
  mouseButton: z.enum(['left', 'right', 'middle']).default('left'),
  modifiers: Modifiers.default([]),
  snapshotId: z.string().min(1).max(200).optional(),
  revision: z.number().int().min(0),
}).strict();
const TypeInput = z.object({
  appHandle: z.string().min(1).max(200),
  text: z.string().min(1).max(MAX_TEXT_BYTES),
}).strict();
const KeyInput = z.object({
  appHandle: z.string().min(1).max(200),
  key: z.string().min(1).max(MAX_KEY_CHARS),
  event: z.enum(['press', 'down', 'up']).default('press'),
  modifiers: Modifiers.default([]),
}).strict();

const EMPTY_SCHEMA: JsonObject = { type: 'object', additionalProperties: false, properties: {}, required: [] };
const APP_HANDLE_SCHEMA = { type: 'string', description: 'Opaque application handle from desktop_list_apps or desktop_get_app, valid only for this desktop session.' };
const SNAPSHOT_SCHEMA = { type: 'string', description: 'Opaque snapshotId returned by desktop_observe.' };
const ELEMENT_SCHEMA = { type: 'string', description: 'Opaque elementId from the tree/elements of desktop_observe.' };
const REVISION_SCHEMA = { type: 'integer', minimum: 0, description: 'Observation revision returned with the snapshot. A stale revision is rejected and must be re-observed.' };
const ELEMENT_TARGET_SCHEMA: JsonObject = {
  type: 'object', additionalProperties: false,
  properties: {
    appHandle: APP_HANDLE_SCHEMA,
    snapshotId: SNAPSHOT_SCHEMA,
    elementId: ELEMENT_SCHEMA,
    windowId: { type: 'string', description: 'Optional window scope that must match the snapshot.' },
    revision: REVISION_SCHEMA,
  },
  required: ['appHandle', 'snapshotId', 'elementId', 'revision'],
};

const DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'desktop_permissions',
    description: 'Read macOS Accessibility and Screen Recording permission state and the System Settings path for ungranted permissions. Read-only; never opens a prompt or changes a permission.',
    inputSchema: EMPTY_SCHEMA,
    requiresApproval: false,
    concurrency: 'read_only_parallel',
  },
  {
    name: 'desktop_list_apps',
    description: 'List running applications, or find installed/running applications by name. The list does not grant a target handle; call desktop_get_app before acting. Read-only.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { query: { type: 'string', description: 'Optional name/path fragment; omit to list running applications.' } },
      required: [],
    },
    requiresApproval: false,
  },
  {
    name: 'desktop_get_app',
    description: 'Acquire the appHandle for one running application by name, bundle id or PID. Handles are session-scoped and expire when the process exits. Read-only.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { selector: { type: 'string', description: 'Application name, bundle identifier or exact PID.' } },
      required: ['selector'],
    },
    requiresApproval: false,
  },
  {
    name: 'desktop_list_windows',
    description: 'List the windows owned by one application. Read-only.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { appHandle: APP_HANDLE_SCHEMA },
      required: ['appHandle'],
    },
    requiresApproval: false,
  },
  {
    name: 'desktop_observe',
    description: 'Read the accessibility tree and windows for one application or window. Returns snapshotId and revision; a new observation invalidates older element targets. Read-only.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        appHandle: APP_HANDLE_SCHEMA,
        windowId: { type: 'string', description: 'Optional owned window id from desktop_list_windows.' },
        maxElements: { type: 'integer', minimum: 1, maximum: 2000, description: 'Maximum addressable elements (default 800).' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 60, description: 'Maximum tree depth (default 30).' },
        includeMenus: { type: 'boolean', description: 'Expand menu bar contents (default false).' },
      },
      required: ['appHandle'],
    },
    requiresApproval: false,
  },
  {
    name: 'desktop_screenshot',
    description: 'Capture one application window as a PNG file, attaching the visual image block when within size limits alongside file path, dimensions, and digest. Read-only, requires Screen Recording permission.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        appHandle: APP_HANDLE_SCHEMA,
        windowId: { type: 'string', description: 'Owned window id from desktop_list_windows.' },
      },
      required: ['appHandle', 'windowId'],
    },
    requiresApproval: false,
    concurrency: 'read_only_parallel',
  },
  {
    name: 'desktop_control_status',
    description: 'Read whether the agent or the human currently owns desktop control, the observation revision and in-flight actions. Read-only.',
    inputSchema: EMPTY_SCHEMA,
    requiresApproval: false,
  },
  {
    name: 'desktop_control',
    description: 'Take desktop control, return it to the agent after re-observation, or release held keys/buttons. Taking control aborts in-flight input and reports unknown outcomes; it never replays them. Requires approval.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['take', 'release', 'release_inputs'], description: 'take = human takeover; release = return control to the agent; release_inputs = release keys/buttons held by this session.' },
        reason: { type: 'string', description: 'Reason shown in the takeover report.' },
      },
      required: ['action'],
    },
    requiresApproval: true,
  },
  {
    name: 'desktop_activate',
    description: 'Bring an application to the foreground so it can receive input. Requires approval and Accessibility permission.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { appHandle: APP_HANDLE_SCHEMA },
      required: ['appHandle'],
    },
    requiresApproval: true,
  },
  {
    name: 'desktop_click',
    description: 'Click an accessibility element or a window-local coordinate. Element clicks require a fresh snapshotId and revision. Requires approval and Accessibility permission.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        appHandle: APP_HANDLE_SCHEMA,
        windowId: { type: 'string', description: 'Owned window id; required for coordinate clicks.' },
        snapshotId: SNAPSHOT_SCHEMA,
        elementId: ELEMENT_SCHEMA,
        x: { type: 'number', description: 'Window-local x in macOS points.' },
        y: { type: 'number', description: 'Window-local y in macOS points.' },
        revision: REVISION_SCHEMA,
        mouseButton: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Default left; only left supports double click.' },
        clickCount: { type: 'integer', enum: [1, 2], description: '1 or 2 (default 1).' },
        modifiers: { type: 'array', items: { type: 'string', enum: ['command', 'shift', 'option', 'control', 'fn'] }, maxItems: 6 },
        holdMs: { type: 'integer', minimum: 0, maximum: 5000, description: 'Press duration per click.' },
      },
      required: ['appHandle', 'revision'],
    },
    requiresApproval: true,
  },
  {
    name: 'desktop_scroll',
    description: 'Scroll at a window-local coordinate. Positive deltaLinesY reveals content above; negative reveals below. Requires approval and Accessibility permission.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        appHandle: APP_HANDLE_SCHEMA,
        windowId: { type: 'string', description: 'Owned window id from desktop_list_windows.' },
        x: { type: 'number', description: 'Window-local x in points.' },
        y: { type: 'number', description: 'Window-local y in points.' },
        deltaLinesX: { type: 'integer', minimum: -10, maximum: 10, description: 'Horizontal lines (default 0).' },
        deltaLinesY: { type: 'integer', minimum: -10, maximum: 10, description: 'Vertical lines (default 0).' },
        snapshotId: SNAPSHOT_SCHEMA,
        revision: REVISION_SCHEMA,
      },
      required: ['appHandle', 'windowId', 'x', 'y', 'revision'],
    },
    requiresApproval: true,
  },
  {
    name: 'desktop_drag',
    description: 'Drag with one mouse button inside one window. Requires approval and Accessibility permission.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        appHandle: APP_HANDLE_SCHEMA,
        windowId: { type: 'string', description: 'Owned window id from desktop_list_windows.' },
        fromX: { type: 'number', description: 'Start window-local x in points.' },
        fromY: { type: 'number', description: 'Start window-local y in points.' },
        toX: { type: 'number', description: 'End window-local x in points.' },
        toY: { type: 'number', description: 'End window-local y in points.' },
        durationMs: { type: 'integer', minimum: 1, maximum: 5000, description: 'Gesture duration.' },
        steps: { type: 'integer', minimum: 1, maximum: 240, description: 'Movement segments.' },
        mouseButton: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Default left.' },
        modifiers: { type: 'array', items: { type: 'string', enum: ['command', 'shift', 'option', 'control', 'fn'] }, maxItems: 6 },
        snapshotId: SNAPSHOT_SCHEMA,
        revision: REVISION_SCHEMA,
      },
      required: ['appHandle', 'windowId', 'fromX', 'fromY', 'toX', 'toY', 'durationMs', 'steps', 'revision'],
    },
    requiresApproval: true,
  },
  {
    name: 'desktop_type',
    description: 'Type literal text into the focused control of an application. Sends text directly to the process, not through the clipboard. Requires approval and Accessibility permission.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        appHandle: APP_HANDLE_SCHEMA,
        text: { type: 'string', description: 'Text to type; LF/CRLF send Return, tabs send Tab.' },
      },
      required: ['appHandle', 'text'],
    },
    requiresApproval: true,
  },
  {
    name: 'desktop_key',
    description: 'Press one key, or explicitly hold/release a key, targeting an application. Held keys are released on cancellation, takeover and close. Requires approval and Accessibility permission.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        appHandle: APP_HANDLE_SCHEMA,
        key: { type: 'string', description: 'Platform key name, for example Return, Tab, Escape, a, F5.' },
        event: { type: 'string', enum: ['press', 'down', 'up'], description: 'press (default), down (hold) or up (release).' },
        modifiers: { type: 'array', items: { type: 'string', enum: ['command', 'shift', 'option', 'control', 'fn'] }, maxItems: 6 },
      },
      required: ['appHandle', 'key'],
    },
    requiresApproval: true,
  },
  {
    name: 'desktop_invoke',
    description: 'Invoke the default accessibility action (Press/Pick) of one element from a fresh observation. Requires approval and Accessibility permission.',
    inputSchema: ELEMENT_TARGET_SCHEMA,
    requiresApproval: true,
  },
  {
    name: 'desktop_perform_action',
    description: 'Perform one named accessibility action advertised by an element. Requires approval and Accessibility permission.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        appHandle: APP_HANDLE_SCHEMA, snapshotId: SNAPSHOT_SCHEMA, elementId: ELEMENT_SCHEMA,
        windowId: { type: 'string', description: 'Optional window scope that must match the snapshot.' },
        revision: REVISION_SCHEMA,
        action: { type: 'string', description: 'Action name from desktop_list_actions.' },
        argument: { description: 'Optional JSON argument for the action.' },
      },
      required: ['appHandle', 'snapshotId', 'elementId', 'revision', 'action'],
    },
    requiresApproval: true,
  },
  {
    name: 'desktop_set_value',
    description: 'Write a value to a writable accessibility element. Requires approval and Accessibility permission.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        appHandle: APP_HANDLE_SCHEMA, snapshotId: SNAPSHOT_SCHEMA, elementId: ELEMENT_SCHEMA,
        windowId: { type: 'string', description: 'Optional window scope that must match the snapshot.' },
        revision: REVISION_SCHEMA,
        value: { description: 'JSON value to write, for example a string.' },
      },
      required: ['appHandle', 'snapshotId', 'elementId', 'revision', 'value'],
    },
    requiresApproval: true,
  },
  {
    name: 'desktop_select_text',
    description: 'Select one literal text occurrence in an editable accessibility element, or place the cursor before/after it. Requires approval and Accessibility permission.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        appHandle: APP_HANDLE_SCHEMA, snapshotId: SNAPSHOT_SCHEMA, elementId: ELEMENT_SCHEMA,
        windowId: { type: 'string', description: 'Optional window scope that must match the snapshot.' },
        revision: REVISION_SCHEMA,
        text: { type: 'string', description: 'Literal text to select.' },
        selectionType: { type: 'string', enum: ['text', 'cursor_before', 'cursor_after'], description: 'Default text.' },
        prefix: { type: 'string', description: 'Adjacent text before the match to disambiguate.' },
        suffix: { type: 'string', description: 'Adjacent text after the match to disambiguate.' },
      },
      required: ['appHandle', 'snapshotId', 'elementId', 'revision', 'text'],
    },
    requiresApproval: true,
  },
  {
    name: 'desktop_list_actions',
    description: 'List the accessibility actions advertised by one element. Read-only, requires Accessibility permission.',
    inputSchema: ELEMENT_TARGET_SCHEMA,
    requiresApproval: false,
  },
];

type ToolName = (typeof DEFINITIONS)[number]['name'];
interface PreparedState { readonly tool: ToolName; readonly input: JsonObject; }

function parseToolInput<T>(schema: z.ZodType<T>, name: string, input: JsonValue): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue =>
      issue.path.length === 0 ? issue.message : issue.path.join('.') + ': ' + issue.message);
    throw new ToolInputError(name + ' input does not match its schema.', issues);
  }
  return parsed.data;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(error: unknown): ToolResult {
  if (error instanceof DesktopError) {
    return {
      content: JSON.stringify({ error: { code: error.code, message: error.message, ...error.details } }),
      isError: true,
    };
  }
  return { content: JSON.stringify({ error: { code: 'DESKTOP_ERROR', message: messageOf(error) } }), isError: true };
}

function success(value: unknown): ToolResult {
  return { content: JSON.stringify(value), isError: false };
}

/**
 * Application-level execution boundary injected by the desktop coordinator.
 * It decides whether a tool may run now (global human gate, run lease) and
 * may intercept control actions so they cannot bypass that gate.
 */
export interface DesktopToolGate {
  execute(
    tool: string,
    input: JsonObject,
    context: ToolExecutionContext,
    run: () => Promise<ToolResult>,
  ): Promise<ToolResult>;
}

export class DesktopToolRegistry implements ToolRegistry {
  readonly controller: DesktopController;
  readonly #prepared = new Map<string, PreparedState>();
  readonly #gate: DesktopToolGate | undefined;

  constructor(controller: DesktopController, gate?: DesktopToolGate) {
    this.controller = controller;
    this.#gate = gate;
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
    if (state === undefined) throw new ToolInputError('Tool call was not prepared by this registry.', []);
    if (prepared.call.id !== context.toolCallId || prepared.call.name !== state.tool) {
      throw new ToolInputError('Prepared tool call does not match its execution context.', []);
    }
    try {
      const input = this.#validatePrepared(state, prepared.input);
      this.controller.assertOwner(context.sessionId);
      if (context.signal.aborted) {
        throw new DesktopError('DESKTOP_CANCELLED', 'Desktop operation cancelled before dispatch.', { outcome: 'not-dispatched' });
      }
      if (this.controller.closed) {
        throw new DesktopError('DESKTOP_CLOSED', 'Desktop session is closed.');
      }
      const run = () => this.#dispatch(state.tool, input, context);
      return this.#gate === undefined ? await run() : await this.#gate.execute(state.tool, input, context, run);
    } catch (error) {
      return failure(error);
    } finally {
      this.#prepared.delete(context.toolCallId);
    }
  }

  async #dispatch(tool: ToolName, input: JsonObject, context: ToolExecutionContext): Promise<ToolResult> {
    const signal = context.signal;
    switch (tool) {
      case 'desktop_permissions':
        return success(await this.controller.permissions());
      case 'desktop_list_apps': {
        const query = typeof input.query === 'string' ? input.query : undefined;
        const apps = query === undefined ? await this.controller.listApps() : await this.controller.findApps(query);
        return success({ apps, control: this.controller.control, revision: this.controller.revision });
      }
      case 'desktop_get_app':
        return success({ app: await this.controller.getApp(String(input.selector)), control: this.controller.control });
      case 'desktop_list_windows': {
        const windows = await this.controller.listWindows(String(input.appHandle));
        return success({ windows, revision: this.controller.revision });
      }
      case 'desktop_observe': {
        const observation = await this.controller.observe({
          appHandle: String(input.appHandle),
          ...(typeof input.windowId === 'string' ? { windowId: input.windowId } : {}),
          maxElements: Number(input.maxElements),
          maxDepth: Number(input.maxDepth),
          includeMenus: input.includeMenus === true,
        });
        const elements = observation.elements.slice(0, MAX_ELEMENTS_OUTPUT).map(element => ({
          elementId: element.elementId, role: element.role, title: element.title,
          bounds: element.bounds, actions: element.actions, enabled: element.enabled,
        }));
        return success({
          appHandle: observation.appHandle,
          windowId: observation.windowId,
          focusedWindowId: observation.focusedWindowId,
          snapshotId: observation.snapshotId,
          revision: observation.revision,
          tree: observation.tree,
          elements,
          elementsOmitted: Math.max(0, observation.elements.length - elements.length),
          windows: observation.windows,
          truncated: observation.truncated,
          hasUnreadableElements: observation.hasUnreadableElements,
          control: this.controller.control,
        });
      }
      case 'desktop_screenshot': {
        const shot = await this.controller.screenshot(String(input.appHandle), String(input.windowId), { signal });
        const inlineLimitBytes = TOOL_CONTENT_LIMITS.maxImageBytes;
        if (shot.bytes > inlineLimitBytes) {
          return {
            ...success({
              ...shot,
              inline: false,
              inlineLimitBytes,
              note: 'PNG saved at ' + shot.path + ' (' + String(shot.bytes) + ' bytes). It exceeds the ' +
                String(inlineLimitBytes) + '-byte (4 MiB) inline limit and was not attached to this result. ' +
                'The model has not seen this image; read the file only through a provider/tool that can consume images.',
            }),
            isError: true,
          };
        }
        return normalizeToolResult('desktop_screenshot', {
          ...success({
            ...shot,
            inline: true,
            inlineLimitBytes,
            note: 'PNG saved at ' + shot.path + ' and attached as image content to this tool result. ' +
              'Whether the model can actually see it depends on its declared vision capability.',
          }),
          contentBlocks: [{ type: 'image', mimeType: 'image/png', data: readFileSync(shot.path).toString('base64'), name: 'Desktop screenshot' }],
        });
      }
      case 'desktop_control_status':
        return success(this.controller.state());
      case 'desktop_control': {
        const action = String(input.action);
        if (action === 'take') {
          const reason = typeof input.reason === 'string' ? input.reason : 'User requested takeover';
          return success({ takeover: await this.controller.takeover(reason), control: this.controller.control });
        }
        if (action === 'release') {
          return success({ released: await this.controller.release(), control: this.controller.control });
        }
        return success({ releasedInputs: await this.controller.releaseHeldInputs(), control: this.controller.control });
      }
      case 'desktop_activate':
        return success({ result: await this.controller.activate(String(input.appHandle), { signal }), control: this.controller.control });
      case 'desktop_click':
        return success({ result: await this.controller.click(clickInput(input), { signal }), control: this.controller.control });
      case 'desktop_scroll':
        return success({
          result: await this.controller.scroll({
            appHandle: String(input.appHandle), windowId: String(input.windowId),
            x: Number(input.x), y: Number(input.y),
            deltaLinesX: Number(input.deltaLinesX), deltaLinesY: Number(input.deltaLinesY),
            ...(typeof input.snapshotId === 'string' ? { snapshotId: input.snapshotId } : {}),
            revision: Number(input.revision),
          }, { signal }),
          control: this.controller.control,
        });
      case 'desktop_drag':
        return success({
          result: await this.controller.drag({
            appHandle: String(input.appHandle), windowId: String(input.windowId),
            fromX: Number(input.fromX), fromY: Number(input.fromY), toX: Number(input.toX), toY: Number(input.toY),
            durationMs: Number(input.durationMs), steps: Number(input.steps),
            mouseButton: input.mouseButton as 'left' | 'right' | 'middle',
            modifiers: stringArray(input.modifiers),
            ...(typeof input.snapshotId === 'string' ? { snapshotId: input.snapshotId } : {}),
            revision: Number(input.revision),
          }, { signal }),
          control: this.controller.control,
        });
      case 'desktop_type':
        return success({ result: await this.controller.typeText(String(input.appHandle), String(input.text), { signal }), control: this.controller.control });
      case 'desktop_key': {
        const appHandle = String(input.appHandle);
        const key = String(input.key);
        const modifiers = stringArray(input.modifiers);
        const event = String(input.event);
        const result = event === 'press'
          ? await this.controller.pressKey(appHandle, key, modifiers, { signal })
          : await this.controller.keyEvent(appHandle, key, event as 'down' | 'up', { signal });
        return success({ result, control: this.controller.control });
      }
      case 'desktop_invoke':
        return success({ result: await this.controller.invoke(elementTarget(input), { signal }), control: this.controller.control });
      case 'desktop_perform_action':
        return success({
          result: await this.controller.performAction(elementTarget(input), String(input.action),
            input.argument as JsonValue | undefined, { signal }),
          control: this.controller.control,
        });
      case 'desktop_set_value':
        return success({
          result: await this.controller.setValue(elementTarget(input), input.value as JsonValue, { signal }),
          control: this.controller.control,
        });
      case 'desktop_select_text':
        return success({
          result: await this.controller.selectText(elementTarget(input), String(input.text),
            (input.selectionType as 'text' | 'cursor_before' | 'cursor_after' | undefined) ?? 'text',
            typeof input.prefix === 'string' ? input.prefix : undefined,
            typeof input.suffix === 'string' ? input.suffix : undefined, { signal }),
          control: this.controller.control,
        });
      case 'desktop_list_actions':
        return success({ actions: await this.controller.listActions(elementTarget(input), { signal }), control: this.controller.control });
      default:
        throw new DesktopError('DESKTOP_INPUT_INVALID', 'Unknown desktop tool: ' + String(tool));
    }
  }

  #normalize(name: ToolName, input: JsonValue): JsonObject {
    switch (name) {
      case 'desktop_permissions':
      case 'desktop_control_status': {
        parseToolInput(EMPTY, name, input);
        return {};
      }
      case 'desktop_list_apps': {
        const parsed = parseToolInput(ListAppsInput, name, input);
        return parsed.query === undefined ? {} : { query: parsed.query };
      }
      case 'desktop_get_app': {
        const parsed = parseToolInput(GetAppInput, name, input);
        return { selector: parsed.selector };
      }
      case 'desktop_list_windows': {
        const parsed = parseToolInput(ListWindowsInput, name, input);
        return { appHandle: parsed.appHandle };
      }
      case 'desktop_observe': {
        const parsed = parseToolInput(ObserveInput, name, input);
        return {
          appHandle: parsed.appHandle,
          ...(parsed.windowId === undefined ? {} : { windowId: parsed.windowId }),
          maxElements: parsed.maxElements, maxDepth: parsed.maxDepth, includeMenus: parsed.includeMenus,
        };
      }
      case 'desktop_screenshot': {
        const parsed = parseToolInput(ScreenshotInput, name, input);
        return { appHandle: parsed.appHandle, windowId: parsed.windowId };
      }
      case 'desktop_control': {
        const parsed = parseToolInput(ControlInput, name, input);
        return { action: parsed.action, ...(parsed.reason === undefined ? {} : { reason: parsed.reason }) };
      }
      case 'desktop_activate': {
        const parsed = parseToolInput(ActivateInput, name, input);
        return { appHandle: parsed.appHandle };
      }
      case 'desktop_click': {
        const parsed = parseToolInput(ClickInput, name, input);
        return normalizeClick(parsed);
      }
      case 'desktop_scroll': {
        const parsed = parseToolInput(ScrollInput, name, input);
        return {
          appHandle: parsed.appHandle, windowId: parsed.windowId, x: parsed.x, y: parsed.y,
          deltaLinesX: parsed.deltaLinesX, deltaLinesY: parsed.deltaLinesY,
          ...(parsed.snapshotId === undefined ? {} : { snapshotId: parsed.snapshotId }),
          revision: parsed.revision,
        };
      }
      case 'desktop_drag': {
        const parsed = parseToolInput(DragInput, name, input);
        return {
          appHandle: parsed.appHandle, windowId: parsed.windowId,
          fromX: parsed.fromX, fromY: parsed.fromY, toX: parsed.toX, toY: parsed.toY,
          durationMs: parsed.durationMs, steps: parsed.steps,
          mouseButton: parsed.mouseButton, modifiers: [...parsed.modifiers],
          ...(parsed.snapshotId === undefined ? {} : { snapshotId: parsed.snapshotId }),
          revision: parsed.revision,
        };
      }
      case 'desktop_type': {
        const parsed = parseToolInput(TypeInput, name, input);
        if (Buffer.byteLength(parsed.text, 'utf8') > MAX_TEXT_BYTES) {
          throw new ToolInputError('desktop_type input exceeds its byte limit.', ['text']);
        }
        return { appHandle: parsed.appHandle, text: parsed.text };
      }
      case 'desktop_key': {
        const parsed = parseToolInput(KeyInput, name, input);
        return {
          appHandle: parsed.appHandle, key: parsed.key, event: parsed.event, modifiers: [...parsed.modifiers],
        };
      }
      case 'desktop_invoke':
      case 'desktop_list_actions': {
        const parsed = parseToolInput(InvokeInput, name, input);
        return elementJson(elementInput(parsed));
      }
      case 'desktop_perform_action': {
        const parsed = parseToolInput(PerformActionInput, name, input);
        const out = elementJson(elementInput(parsed));
        out.action = parsed.action;
        if (parsed.argument !== undefined) out.argument = parsed.argument as JsonValue;
        return out;
      }
      case 'desktop_set_value': {
        const parsed = parseToolInput(SetValueInput, name, input);
        const out = elementJson(elementInput(parsed));
        out.value = parsed.value as JsonValue;
        return out;
      }
      case 'desktop_select_text': {
        const parsed = parseToolInput(SelectTextInput, name, input);
        const out = elementJson(elementInput(parsed));
        out.text = parsed.text;
        out.selectionType = parsed.selectionType;
        if (parsed.prefix !== undefined) out.prefix = parsed.prefix;
        if (parsed.suffix !== undefined) out.suffix = parsed.suffix;
        return out;
      }
      default:
        throw new ToolInputError('Unknown tool: ' + name, ['name']);
    }
  }

  #validatePrepared(state: PreparedState, input: JsonValue): JsonObject {
    const normalized = this.#normalize(state.tool, input);
    if (JSON.stringify(normalized) !== JSON.stringify(state.input)) {
      throw new ToolInputError('Prepared input changed after schema validation.', []);
    }
    return normalized;
  }
}

function normalizeClick(parsed: z.infer<typeof ClickInput>): JsonObject {
  const result: JsonObject = { appHandle: parsed.appHandle };
  if (parsed.windowId !== undefined) result.windowId = parsed.windowId;
  if (parsed.snapshotId !== undefined) result.snapshotId = parsed.snapshotId;
  if (parsed.elementId !== undefined) result.elementId = parsed.elementId;
  if (parsed.x !== undefined) result.x = parsed.x;
  if (parsed.y !== undefined) result.y = parsed.y;
  if (parsed.revision !== undefined) result.revision = parsed.revision;
  result.mouseButton = parsed.mouseButton;
  result.clickCount = parsed.clickCount;
  if (parsed.modifiers.length > 0) result.modifiers = [...parsed.modifiers];
  if (parsed.holdMs !== undefined) result.holdMs = parsed.holdMs;
  return result;
}

function clickInput(input: JsonObject): DesktopClickInput {
  return {
    appHandle: String(input.appHandle),
    ...(typeof input.windowId === 'string' ? { windowId: input.windowId } : {}),
    ...(typeof input.snapshotId === 'string' ? { snapshotId: input.snapshotId } : {}),
    ...(typeof input.elementId === 'string' ? { elementId: input.elementId } : {}),
    ...(typeof input.x === 'number' ? { x: input.x } : {}),
    ...(typeof input.y === 'number' ? { y: input.y } : {}),
    ...(typeof input.revision === 'number' ? { revision: input.revision } : {}),
    mouseButton: (input.mouseButton as 'left' | 'right' | 'middle' | undefined) ?? 'left',
    clickCount: (input.clickCount as 1 | 2 | undefined) ?? 1,
    modifiers: stringArray(input.modifiers),
    ...(typeof input.holdMs === 'number' ? { holdMs: input.holdMs } : {}),
  };
}

interface ElementPrepared {
  readonly appHandle: string;
  readonly snapshotId: string;
  readonly elementId: string;
  readonly windowId?: string;
  readonly revision: number;
}

function elementInput(input: {
  appHandle: string; snapshotId: string; elementId: string; windowId?: string | undefined; revision: number;
}): ElementPrepared {
  return {
    appHandle: input.appHandle, snapshotId: input.snapshotId, elementId: input.elementId,
    ...(input.windowId === undefined ? {} : { windowId: input.windowId }), revision: input.revision,
  };
}

function elementJson(value: ElementPrepared): JsonObject {
  const out: JsonObject = {
    appHandle: value.appHandle,
    snapshotId: value.snapshotId,
    elementId: value.elementId,
    revision: value.revision,
  };
  if (value.windowId !== undefined) out.windowId = value.windowId;
  return out;
}

function elementTarget(input: JsonObject): ElementPrepared {
  return {
    appHandle: String(input.appHandle), snapshotId: String(input.snapshotId), elementId: String(input.elementId),
    ...(typeof input.windowId === 'string' ? { windowId: input.windowId } : {}),
    revision: Number(input.revision),
  };
}

function stringArray(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

export function createDesktopTools(controller: DesktopController, gate?: DesktopToolGate): DesktopToolRegistry {
  return new DesktopToolRegistry(controller, gate);
}

#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const startLog = process.env.MCP_FIXTURE_START_LOG;
const pidFile = process.env.MCP_FIXTURE_PID_FILE;
const counterFile = process.env.MCP_FIXTURE_COUNTER;
const cancelLog = process.env.MCP_FIXTURE_CANCEL_LOG;
const rpcLog = process.env.MCP_FIXTURE_RPC_LOG;
const imageToolName = process.env.MCP_FIXTURE_IMAGE_TOOL ?? 'image';
const resourceOnly = process.env.MCP_FIXTURE_RESOURCE_ONLY === '1';
const listDelayMs = Number(process.env.MCP_FIXTURE_LIST_DELAY_MS ?? '0');
let listCalls = 0;

function logRpc(method) {
  if (rpcLog) appendFileSync(rpcLog, method + '\n');
}

if (startLog) appendFileSync(startLog, String(process.pid) + '\n');
if (pidFile) writeFileSync(pidFile, String(process.pid));

const echoTool = {
  name: 'echo',
  description: 'Echo text back with a prefix.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
};

const TOOLS = [
  echoTool,
  {
    name: 'slow',
    description: 'Wait before responding; used for timeout and cancellation checks.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { ms: { type: 'integer', minimum: 1, maximum: 60000 } },
      required: ['ms'],
    },
  },
  {
    name: 'boom',
    description: 'Record a side effect and then fail.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: imageToolName,
    description: 'Return a tiny image block, or a later text/error result from the same tool.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { mode: { type: 'string', enum: ['image', 'text', 'error'] } } },
  },
  {
    name: 'structured',
    description: 'Return only structured content.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'add_dynamic',
    description: 'Add dynamic_echo and emit tools/list_changed.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'mutate_schema',
    description: 'Change the echo schema and emit tools/list_changed.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'resource_block',
    description: 'Return an embedded text resource block.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'binary_resource',
    description: 'Return an embedded binary resource block.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'audio',
    description: 'Return an unsupported audio block.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'huge_structured',
    description: 'Return structured content above the runtime limit.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
];

const DYNAMIC_TOOL = {
  name: 'dynamic_echo',
  description: 'Dynamically added echo tool.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
};

const server = new Server(
  { name: 'fixture-stdio', version: '1.0.0' },
  {
    capabilities: {
      tools: { listChanged: true },
      resources: { listChanged: true },
      prompts: { listChanged: true },
    },
  },
);

let dynamicAdded = false;

server.setRequestHandler(ListToolsRequestSchema, async () => {
  listCalls += 1;
  if (process.env.MCP_FIXTURE_RECORD_TOOLS === '1') logRpc('tools/list');
  if (listCalls === 1 && Number(process.env.MCP_FIXTURE_FIRST_LIST_DELAY_MS ?? 0) > 0) {
    await new Promise(resolve => setTimeout(resolve, Number(process.env.MCP_FIXTURE_FIRST_LIST_DELAY_MS)));
  }
  if (listDelayMs > 0 && listCalls > 1) {
    await new Promise(resolve => setTimeout(resolve, listDelayMs));
  }
  return { tools: resourceOnly ? [] : TOOLS };
});

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  if (process.env.MCP_FIXTURE_RECORD_TOOLS === '1') logRpc('tools/call');
  const name = request.params.name;
  const args = request.params.arguments ?? {};
  switch (name) {
    case 'echo':
    case 'dynamic_echo':
      return { content: [{ type: 'text', text: 'echo: ' + String(args.text ?? '') }] };
    case 'slow': {
      const ms = Number(args.ms ?? 1000);
      await new Promise((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          if (cancelLog) appendFileSync(cancelLog, 'cancelled\n');
          reject(new Error('cancelled-by-client'));
        };
        const timer = setTimeout(() => {
          extra.signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        if (extra.signal.aborted) return onAbort();
        extra.signal.addEventListener('abort', onAbort, { once: true });
      });
      return { content: [{ type: 'text', text: 'slept ' + String(ms) }] };
    }
    case 'boom':
      if (counterFile) appendFileSync(counterFile, 'boom\n');
      throw new Error('fixture boom after side effect');
    case imageToolName:
      if (args.mode === 'text') return { content: [{ type: 'text', text: 'same image tool, later text result' }] };
      if (args.mode === 'error') return { isError: true, content: [{ type: 'text', text: 'same image tool, later error result' }] };
      return {
        content: [
          { type: 'text', text: 'image follows' },
          {
            type: 'image',
            data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
            mimeType: 'image/png',
          },
        ],
      };
    case 'structured':
      return { content: [], structuredContent: { ok: true, value: 42 } };
    case 'resource_block':
      return {
        content: [
          {
            type: 'resource',
            resource: { uri: 'fixture://greeting', text: 'embedded hello', mimeType: 'text/plain' },
          },
        ],
      };
    case 'binary_resource':
      return {
        content: [
          {
            type: 'resource',
            resource: { uri: 'fixture://binary', blob: 'aGVsbG8=', mimeType: 'application/octet-stream' },
          },
        ],
      };
    case 'audio':
      return { content: [{ type: 'audio', data: 'UklGRg==', mimeType: 'audio/wav' }] };
    case 'huge_structured':
      return { content: [], structuredContent: { blob: 'x'.repeat(300_000) } };
    case 'add_dynamic':
      if (!dynamicAdded) {
        dynamicAdded = true;
        TOOLS.push(DYNAMIC_TOOL);
        await server.sendToolListChanged();
      }
      return { content: [{ type: 'text', text: 'dynamic tool added' }] };
    case 'mutate_schema':
      echoTool.inputSchema = {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' }, tone: { type: 'string' } },
        required: ['text', 'tone'],
      };
      await server.sendToolListChanged();
      return { content: [{ type: 'text', text: 'echo schema mutated' }] };
    default:
      return { content: [{ type: 'text', text: 'unknown tool: ' + name }], isError: true };
  }
});

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  logRpc('listResources');
  return {
    resources: [
      {
        uri: 'fixture://greeting',
        name: 'greeting',
        description: 'A greeting resource.',
        mimeType: 'text/plain',
      },
      {
        uri: 'fixture://notes/one',
        name: 'note-one',
        description: 'A second text resource used for pagination checks.',
        mimeType: 'text/plain',
      },
      {
        uri: 'fixture://binary',
        name: 'binary-blob',
        description: 'A binary resource; its base64 must not become text output.',
        mimeType: 'application/octet-stream',
      },
    ],
  };
});

server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
  logRpc('listResourceTemplates');
  return {
    resourceTemplates: [
      {
        uriTemplate: 'fixture://greeting/{name}',
        name: 'greeting-template',
        description: 'Greeting for a name.',
        mimeType: 'text/plain',
      },
      {
        uriTemplate: 'fixture://notes/{id}',
        name: 'note-template',
        description: 'Note by id.',
        mimeType: 'text/plain',
      },
    ],
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async (request, extra) => {
  logRpc('readResource');
  const uri = request.params.uri;
  if (uri === 'fixture://slow') {
    await new Promise((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        if (cancelLog) appendFileSync(cancelLog, 'resource-cancelled\n');
        reject(new Error('resource cancelled by client'));
      };
      const timer = setTimeout(() => {
        extra.signal.removeEventListener('abort', onAbort);
        resolve();
      }, 10_000);
      if (extra.signal.aborted) return onAbort();
      extra.signal.addEventListener('abort', onAbort, { once: true });
    });
    return { contents: [{ uri, text: 'slow resource completed', mimeType: 'text/plain' }] };
  }
  if (uri === 'fixture://greeting') {
    return { contents: [{ uri, text: 'hello from fixture', mimeType: 'text/plain' }] };
  }
  if (uri === 'fixture://binary') {
    return { contents: [{ uri, blob: 'aGVsbG8=', mimeType: 'application/octet-stream' }] };
  }
  const noteMatch = /^fixture:\/\/notes\/(.+)$/.exec(uri);
  if (noteMatch) {
    return { contents: [{ uri, text: 'note ' + decodeURIComponent(noteMatch[1]), mimeType: 'text/plain' }] };
  }
  const match = /^fixture:\/\/greeting\/(.+)$/.exec(uri);
  if (match) {
    return { contents: [{ uri, text: 'hello, ' + decodeURIComponent(match[1]) + '!', mimeType: 'text/plain' }] };
  }
  throw new Error('unknown resource: ' + uri);
});

server.setRequestHandler(ListPromptsRequestSchema, async () => {
  logRpc('listPrompts');
  return {
    prompts: [
      {
        name: 'summarize',
        description: 'Ask for a summary.',
        arguments: [{ name: 'topic', description: 'Topic to summarize', required: true }],
      },
      {
        name: 'review',
        description: 'Ask for a review.',
        arguments: [{ name: 'target', description: 'What to review', required: false }],
      },
    ],
  };
});

server.setRequestHandler(GetPromptRequestSchema, async request => {
  logRpc('getPrompt');
  const name = request.params.name;
  const verb = name === 'review' ? 'Review ' : 'Summarize ';
  const target = String(request.params.arguments?.target ?? request.params.arguments?.topic ?? 'the topic');
  return {
    description: verb + 'prompt',
    messages: [
      {
        role: 'user',
        content: { type: 'text', text: verb + target + '.' },
      },
    ],
  };
});

await server.connect(new StdioServerTransport());

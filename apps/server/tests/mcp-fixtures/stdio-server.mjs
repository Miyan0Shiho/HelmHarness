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
    name: 'image',
    description: 'Return a tiny image block.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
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

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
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
    case 'image':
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

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: 'fixture://greeting',
      name: 'greeting',
      description: 'A greeting resource.',
      mimeType: 'text/plain',
    },
  ],
}));

server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
  resourceTemplates: [
    {
      uriTemplate: 'fixture://greeting/{name}',
      name: 'greeting-template',
      description: 'Greeting for a name.',
      mimeType: 'text/plain',
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async request => {
  const uri = request.params.uri;
  if (uri === 'fixture://greeting') {
    return { contents: [{ uri, text: 'hello from fixture', mimeType: 'text/plain' }] };
  }
  const match = /^fixture:\/\/greeting\/(.+)$/.exec(uri);
  if (match) {
    return { contents: [{ uri, text: 'hello, ' + decodeURIComponent(match[1]) + '!', mimeType: 'text/plain' }] };
  }
  throw new Error('unknown resource: ' + uri);
});

server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: [
    {
      name: 'summarize',
      description: 'Ask for a summary.',
      arguments: [{ name: 'topic', description: 'Topic to summarize', required: true }],
    },
  ],
}));

server.setRequestHandler(GetPromptRequestSchema, async request => ({
  description: 'Summarize prompt',
  messages: [
    {
      role: 'user',
      content: { type: 'text', text: 'Summarize ' + String(request.params.arguments?.topic ?? 'the topic') + '.' },
    },
  ],
}));

await server.connect(new StdioServerTransport());
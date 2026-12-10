import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createImageToolRegistry, toolImages } from '../src/tool-results/model.ts'

const image = { type: 'image', mimeType: 'image/png', data: 'AQID', name: 'proof.png' }

test('presentation accepts bounded raster metadata and declines old or malformed records', () => {
  assert.deepEqual(toolImages({ helmHarnessImages: [image] }), [image])
  for (const meta of [undefined, {}, { helmHarnessImages: [{ ...image, mimeType: 'image/svg+xml' }] },
    { helmHarnessImages: [{ ...image, data: 'not base64' }] }, { helmHarnessImages: [null] },
    { helmHarnessImages: [{ ...image, data: 'A'.repeat(5_592_408) }] }]) {
    assert.deepEqual(toolImages(meta), [])
  }
})

test('arbitrary MCP and built-in image names share one registration across session snapshots and events', () => {
  const registrations: string[] = []
  const registry = createImageToolRegistry(name => { registrations.push(name) })
  const messages = (callId: string, name: string, blocks: unknown[]) => [
    { role: 'assistant', toolCalls: [{ id: callId, name }] },
    { role: 'tool', toolCallId: callId, contentBlocks: blocks },
  ]
  registry.snapshot(messages('session-a-call', 'mcp__arbitrary__render_diagram', [image]))
  registry.snapshot(messages('session-b-call', 'mcp__arbitrary__render_diagram', [image]))
  registry.event({ type: 'tool.finished', toolName: 'mcp__arbitrary__render_diagram', message: messages('c', '', [image])[1] })
  for (const name of ['read_image', 'browser_screenshot', 'desktop_screenshot']) registry.snapshot(messages(name, name, [image]))
  registry.snapshot(messages('plain', 'read', [{ type: 'text', text: 'ordinary native card' }]))
  registry.snapshot(messages('bad', 'invalid_image', [{ ...image, mimeType: 'text/html' }]))
  assert.deepEqual(registrations, ['mcp__arbitrary__render_diagram', 'read_image', 'browser_screenshot', 'desktop_screenshot'])
})

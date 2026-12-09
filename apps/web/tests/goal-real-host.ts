/// <reference lib="es2023.array" />
/** Node 26 test host: backend imports use ES2023 arrays; no goal data is seeded. */
import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import type { Provider, ProviderEvent, ProviderRequest, ToolCall } from '../../../packages/runtime/src/index.ts'
import { createApplication } from '../../server/src/application.ts'
import { createDshBackend } from '../../server/src/dsh/index.ts'

const [dataDir, workspace, phase, logFile] = z.tuple([
  z.string().min(1), z.string().min(1), z.enum(['hold', 'complete']), z.string().min(1),
]).parse(process.argv.slice(2))
const requestText = '请创建持续目标并跨回合推进：验证真实目标控制、暂停恢复、预算与重启后的显式续行。'
let calls = 0
function record(value: object): void {
  appendFileSync(logFile, JSON.stringify({ at: Date.now(), pid: process.pid, phase, ...value }) + '\n', { mode: 0o600 })
}
async function* answer(content: string, toolCalls: readonly ToolCall[] = []): AsyncIterable<ProviderEvent> {
  if (content !== '') yield { type: 'content', delta: content }
  yield { type: 'turn', usage: null, message: {
    role: 'assistant', content, reasoning: '', toolCalls,
    finishReason: toolCalls.length === 0 ? 'stop' : 'tool_calls',
  } }
}
function tool(name: string, input: object): ToolCall {
  record({ kind: 'tool-request', name })
  return { id: 'real-goal-' + String(calls) + '-' + name, name, argumentsJson: JSON.stringify(input) }
}
function caller(request: ProviderRequest, id: string): string | undefined {
  for (const message of request.messages) {
    if (message.role === 'assistant') {
      const call = message.toolCalls.find(item => item.id === id)
      if (call !== undefined) return call.name
    }
  }
  return undefined
}
const provider: Provider = {
  id: 'controlled-real-goal-ui',
  async *stream(request, { signal }) {
    if (++calls > 24) throw new Error('Controlled acceptance exceeded its model-step limit.')
    const last = request.messages.at(-1)
    const continuation = last?.role === 'user' && last.content.includes('persistent goal')
    record({ kind: 'request', call: calls, role: last?.role, continuation,
      ...(last?.role === 'user' ? { userContent: last.content, origin: last.origin } : {}) })
    if (last?.role === 'tool') {
      if (last.isError) throw new Error('Real goal tool failed: ' + last.content)
      const name = caller(request, last.toolCallId)
      if (name === 'get_goal') {
        const { goal } = z.object({ goal: z.object({ goalId: z.string(), revision: z.number().int().positive() }) })
          .parse(JSON.parse(last.content))
        yield* answer('', [tool('update_goal', {
          goalId: goal.goalId, expectedRevision: goal.revision, action: 'complete',
          summary: '真实目标控制验收完成：创建、续行、暂停、恢复、预算、停止和重启后的显式恢复均有证据。',
          evidence: [{ kind: 'ui-runtime-sqlite', summary: '真实 DSH 操作与 Service/Runtime/SQLite 状态一致。',
            details: resolve(logFile, '..', 'real-evidence.json') + '；Provider 为受控脚本，不调用产品模型。' }],
        })])
        return
      }
      if (name === 'create_goal' || name === 'update_goal') {
        yield* answer(name === 'create_goal' ? '持续目标已经创建，当前回合后继续工作。' : '目标已经携验证证据完成。')
        return
      }
      throw new Error('Unexpected tool result in the controlled goal scenario: ' + String(name))
    }
    if (last?.role === 'user' && last.content === requestText) {
      yield* answer('', [tool('create_goal', { objective: '验证真实目标控制、暂停恢复、预算与重启后的显式续行。',
        userRequest: requestText, maxRounds: 8 })])
      return
    }
    if (continuation) {
      if (phase === 'complete') {
        yield* answer('', [tool('get_goal', {})])
        return
      }
      yield { type: 'content', delta: '受控续行正在运行；等待用户暂停、停止或关闭服务。' }
      record({ kind: 'held', call: calls })
      await new Promise<never>((_resolve, reject) => {
        const aborted = (): void => {
          record({ kind: 'aborted', call: calls })
          const error = new Error('Controlled continuation was cancelled.')
          error.name = 'AbortError'
          reject(error)
        }
        if (signal.aborted) aborted()
        else signal.addEventListener('abort', aborted, { once: true })
      })
      return
    }
    yield* answer('真实服务已就绪。请明确提出持续目标。')
  },
}

const app = await createApplication({
  dataDir, workspace, webRoot: resolve(import.meta.dirname, '..'), demo: true, environment: {},
  providerFactory: () => provider,
  backendFactory: service => createDshBackend(service, { approvalTransport: 'waterfall' }),
})
const url = await app.listen(0)
record({ kind: 'ready', url })
console.log('GOAL_REAL_HOST_READY ' + JSON.stringify({ url, pid: process.pid }))
let closing = false
const close = async (): Promise<void> => {
  if (closing) return
  closing = true
  try { await app.close(); record({ kind: 'closed' }); process.exitCode = 0 }
  catch (error) { console.error(error); process.exitCode = 1 }
}
process.once('SIGTERM', () => { void close() })
process.once('SIGINT', () => { void close() })

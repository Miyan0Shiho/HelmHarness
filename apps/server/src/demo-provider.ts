/** Explicit, network-free demonstration provider. The normal product path never selects it. */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { AssistantMessage, Provider, ProviderEvent, ProviderRequest, ToolCall } from '@helmharness/runtime';

export function createDemoProvider(): Provider {
  return {
    id: 'helmharness-controlled-demo',
    async *stream(request: ProviderRequest, { signal }): AsyncIterable<ProviderEvent> {
      signal.throwIfAborted();
      const last = request.messages.at(-1);
      let content: string;
      const toolCalls: ToolCall[] = [];
      if (/compact, factual summary/.test(request.instructions)) {
        content = 'The user is testing HelmHarness in a controlled local environment. Preserve the workspace, approvals, tool results and the latest user goal. Continue from the recent conversation.';
      } else if (last?.role === 'tool') {
        content = last.isError ? `工具未执行成功：${last.content}` : `工具已完成。\n\n${last.content}`;
      } else {
        const input = last?.content ?? '';
        const write = /^WRITE ([^\n]+)\n([\s\S]*)$/.exec(input);
        const read = /^READ (.+)$/.exec(input);
        const shell = /^SHELL (.+)$/.exec(input);
        if (write?.[1] !== undefined) toolCalls.push({ id: randomUUID(), name: 'write_file', argumentsJson: JSON.stringify({ path: write[1], content: write[2] ?? '' }) });
        else if (read?.[1] !== undefined) toolCalls.push({ id: randomUUID(), name: 'read_file', argumentsJson: JSON.stringify({ path: read[1] }) });
        else if (shell?.[1] !== undefined && request.tools.some(tool => tool.name === 'shell')) toolCalls.push({ id: randomUUID(), name: 'shell', argumentsJson: JSON.stringify({ command: shell[1] }) });
        else if (input === 'LIST') toolCalls.push({ id: randomUUID(), name: 'list', argumentsJson: '{}' });
        content = toolCalls.length > 0 ? '' : shell
          ? '当前会话没有可用的 Shell 工具，命令未执行。请检查主机的命令沙箱和会话权限。'
          : `这是受控演示中的流式回复。你刚才说：${input}`;
        if (/SLOW/i.test(input)) {
          for (let index = 0; index < 60; index += 1) {
            signal.throwIfAborted();
            yield { type: 'content', delta: '正在生成… ' };
            await delay(150, undefined, { signal });
          }
        }
      }
      const chunks = content.match(/[\s\S]{1,16}/g) ?? [];
      yield { type: 'reasoning', delta: '受控演示：不会发出模型网络请求。' };
      for (const chunk of chunks) {
        signal.throwIfAborted(); yield { type: 'content', delta: chunk }; await delay(35, undefined, { signal });
      }
      const message: AssistantMessage = {
        role: 'assistant', content, reasoning: '受控演示：不会发出模型网络请求。', toolCalls,
        finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      };
      yield { type: 'turn', message, usage: null };
    },
  };
}

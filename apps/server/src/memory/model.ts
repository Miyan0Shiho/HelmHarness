import type { Provider } from '@helmharness/runtime';
import { MemoryError, type MemoryModel, type MemoryModelRequest } from './types.ts';

/**
 * Run one tool-free completion through the configured provider. The Runtime is
 * deliberately not involved: memory extraction must not create runs, history
 * or approvals in the user's sessions.
 */
export function providerMemoryModel(provider: Provider, model: string): MemoryModel {
  return {
    async complete(request: MemoryModelRequest): Promise<string> {
      let text: string | null = null;
      for await (const event of provider.stream({
        model, instructions: request.system, messages: [{ role: 'user', content: request.user }], tools: [],
      }, { signal: request.signal })) {
        if (event.type === 'turn') text = event.message.content;
      }
      if (request.signal.aborted) throw new MemoryError('ABORTED', 'Memory model call was cancelled.');
      if (text === null) throw new MemoryError('MODEL_NO_TURN', 'The provider ended without a final message.');
      return text;
    },
  };
}

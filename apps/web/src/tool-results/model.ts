import { z } from 'zod'

function decodedBytes(data: string): number {
  return data.length * 3 / 4 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
}

// Presentation boundary mirrors the Runtime's bounded raster-image contract.
const imageSchema = z.object({
  type: z.literal('image'),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  data: z.string().min(4).max(4 * Math.ceil(4 * 1024 * 1024 / 3))
    .refine(data => data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/u.test(data)),
  name: z.string().max(256).optional(),
  alt: z.string().max(256).optional(),
}).refine(image => decodedBytes(image.data) <= 4 * 1024 * 1024)
const imagesSchema = z.array(imageSchema).max(64).refine(images => images.reduce((bytes, image) =>
  bytes + decodedBytes(image.data), 0) <= 8 * 1024 * 1024)
const metadataSchema = z.object({ helmHarnessImages: imagesSchema })
export type ToolImage = z.infer<typeof imageSchema>

export function toolImages(meta: unknown): readonly ToolImage[] {
  const parsed = metadataSchema.safeParse(meta)
  return parsed.success ? parsed.data.helmHarnessImages : []
}

const assistantSchema = z.object({ role: z.literal('assistant'), toolCalls: z.array(z.object({ id: z.string(), name: z.string() })) })
const resultSchema = z.object({ role: z.literal('tool'), toolCallId: z.string(), contentBlocks: z.array(z.unknown()) })
const eventSchema = z.object({ type: z.literal('tool.finished'), toolName: z.string(), message: resultSchema })

/** One plugin-scoped registry; all mounted session headers share its key ownership. */
export function createImageToolRegistry(register: (toolName: string) => void): {
  snapshot(messages: readonly unknown[]): void
  event(event: unknown): void
} {
  const registered = new Set<string>()
  const add = (name: string, blocks: readonly unknown[]): void => {
    if (registered.has(name) || !blocks.some(block => imageSchema.safeParse(block).success)) return
    registered.add(name)
    register(name)
  }
  return {
    snapshot(messages) {
      const names = new Map<string, string>()
      for (const message of messages) {
        const assistant = assistantSchema.safeParse(message)
        if (assistant.success) for (const call of assistant.data.toolCalls) names.set(call.id, call.name)
        const result = resultSchema.safeParse(message)
        if (result.success) {
          const name = names.get(result.data.toolCallId)
          if (name !== undefined) add(name, result.data.contentBlocks)
        }
      }
    },
    event(value) {
      const event = eventSchema.safeParse(value)
      if (event.success) add(event.data.toolName, event.data.message.contentBlocks)
    },
  }
}

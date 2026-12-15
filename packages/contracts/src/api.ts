import { z } from 'zod';

/**
 * Shared DeepSeek model catalog & pricing metadata (USD per 1M tokens) and
 * canonical REST wire schemas shared between Server and Web.
 */

export interface DeepSeekModelSpec {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly supportsVision: boolean;
  readonly supportsThinking: boolean;
  readonly supportsReasoningEffort: boolean;
  /** USD per 1,000,000 tokens (standard catalog estimates; overrideable in settings). */
  readonly pricingUsdPerMillion: {
    readonly inputMiss: number;
    readonly inputCacheHit: number;
    readonly output: number;
  };
}

export const DEEPSEEK_DEFAULT_BASE_URL = 'https://api.deepseek.com';

export const DEEPSEEK_MODELS: readonly DeepSeekModelSpec[] = [
  {
    id: 'deepseek-flash',
    label: 'DeepSeek Flash',
    description: '高速多模态与工具编排模型（支持图像、推理强度与高上下文）',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsVision: true,
    supportsThinking: true,
    supportsReasoningEffort: true,
    pricingUsdPerMillion: { inputMiss: 0.30, inputCacheHit: 0.03, output: 1.20 },
  },
  {
    id: 'deepseek-chat',
    label: 'DeepSeek Chat',
    description: 'DeepSeek-V3 对话与常规编码模型（快响应、低成本）',
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsVision: false,
    supportsThinking: false,
    supportsReasoningEffort: false,
    pricingUsdPerMillion: { inputMiss: 0.27, inputCacheHit: 0.07, output: 1.10 },
  },
  {
    id: 'deepseek-reasoner',
    label: 'DeepSeek Reasoner',
    description: 'DeepSeek-R1 深度推理模型（复杂架构、数学与疑难排错）',
    contextWindow: 128_000,
    maxOutputTokens: 65_536,
    supportsVision: false,
    supportsThinking: true,
    supportsReasoningEffort: true,
    pricingUsdPerMillion: { inputMiss: 0.55, inputCacheHit: 0.14, output: 2.19 },
  },
] as const;

export function findDeepSeekModelSpec(modelId: string): DeepSeekModelSpec | undefined {
  const normalized = modelId.trim().toLowerCase();
  const exact = DEEPSEEK_MODELS.find(m => m.id === normalized);
  if (exact) return exact;
  if (normalized.includes('flash')) return DEEPSEEK_MODELS[0];
  if (normalized.includes('reasoner') || normalized.includes('r1')) return DEEPSEEK_MODELS[2];
  if (normalized.includes('chat') || normalized.includes('v3')) return DEEPSEEK_MODELS[1];
  return undefined;
}

export function isDeepSeekVisionModel(modelId: string): boolean {
  const spec = findDeepSeekModelSpec(modelId);
  return spec?.supportsVision ?? false;
}

/** Structured validation error payload shared across HTTP routes and Web client. */
export const ApiValidationIssueSchema = z.object({
  path: z.string(),
  message: z.string(),
}).strict();
export type ApiValidationIssue = z.infer<typeof ApiValidationIssueSchema>;

export const ApiErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    issues: z.array(ApiValidationIssueSchema).optional(),
    detail: z.unknown().optional(),
    conflicts: z.array(z.unknown()).optional(),
  }),
});
export type ApiErrorEnvelope = z.infer<typeof ApiErrorEnvelopeSchema>;

/** Authoritative MCP trust request body (eliminates fingerprint vs expectedFingerprint drift). */
export const McpTrustRequestSchema = z.object({
  trusted: z.boolean(),
  expectedFingerprint: z.string().min(1).max(256),
}).strict();
export type McpTrustRequest = z.infer<typeof McpTrustRequestSchema>;

import { z } from 'zod';
import { EVIDENCE_LIMITS, type EvidenceMutation } from './evidence.ts';

/** The server additionally verifies the path policy and actual file on grant. */
export const EvidenceMutationSchema = z.object({
  action: z.enum(['grant', 'revoke']),
  path: z.string().min(1).max(EVIDENCE_LIMITS.path),
  expectedVersion: z.string().regex(/^[a-f0-9]{64}$/),
  expectedRevision: z.string().min(1).max(128),
}).strict() satisfies z.ZodType<EvidenceMutation>;

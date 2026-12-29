import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ReviewTargetSchema } from './workflows/index.ts';

const Profile = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('work') }).strict(),
  z.object({ kind: z.literal('review'), target: ReviewTargetSchema, headCommit: z.string(), baseCommit: z.string().nullable(), files: z.array(z.string()) }).strict(),
]);
export type WorkflowProfile = z.infer<typeof Profile>;

/** Immutable session purpose, outside workspace control. Review capability never depends on prompt text. */
export class WorkflowProfiles {
  private readonly root: string;
  constructor(root: string) { this.root = root; mkdirSync(root, { recursive: true, mode: 0o700 }); }
  private path(id: string): string { return join(this.root, createHash('sha256').update(id).digest('hex') + '.json'); }
  get(id: string): WorkflowProfile {
    try { return Profile.parse(JSON.parse(readFileSync(this.path(id), 'utf8'))); }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { kind: 'work' };
      throw new Error('Session workflow metadata cannot be read; refusing to change its capabilities.');
    }
  }
  create(id: string, profile: WorkflowProfile): void {
    const path = this.path(id);
    const temporary = path + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temporary, JSON.stringify(Profile.parse(profile)), { mode: 0o600, flag: 'wx' });
      renameSync(temporary, path);
    } finally { rmSync(temporary, { force: true }); }
  }
  delete(id: string): void {
    rmSync(this.path(id), { force: true });
  }
}

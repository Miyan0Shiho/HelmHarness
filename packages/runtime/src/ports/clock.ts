import { randomUUID } from 'node:crypto';

export interface Clock {
  now(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};

export interface IdFactory {
  runId(): string;
  eventId(): string;
  approvalId(): string;
  compactionId(): string;
  checkpointId(): string;
}

export const systemIds: IdFactory = {
  runId: () => `run_${randomUUID()}`,
  eventId: () => `evt_${randomUUID()}`,
  approvalId: () => `apr_${randomUUID()}`,
  compactionId: () => `cmp_${randomUUID()}`,
  checkpointId: () => `ckp_${randomUUID()}`,
};

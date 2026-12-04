import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { FridayError } from '@friday/protocol';
import { z } from 'zod';
import { stateDir, writePrivateFile } from './discovery.js';

export const WorkerPreference = z
  .object({
    model: z.string().min(1).max(100).nullable(),
    effort: z.enum(['low', 'medium', 'high']).nullable(),
  })
  .strict();
export type WorkerPreference = z.infer<typeof WorkerPreference>;

function filename(role: string): string {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(role)) throw new FridayError('invalid_request', 'Invalid worker role');
  return `worker-${role}.json`;
}

export function workerPreference(role: string, env: NodeJS.ProcessEnv = process.env): WorkerPreference | null {
  try {
    return WorkerPreference.parse(JSON.parse(readFileSync(path.join(stateDir(env), filename(role)), 'utf8')));
  } catch {
    return null;
  }
}

export function setWorkerPreference(
  role: string,
  preference: WorkerPreference,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = filename(role);
  if (preference.model === null && preference.effort === null) {
    rmSync(path.join(stateDir(env), file), { force: true });
  } else {
    writePrivateFile(stateDir(env), file, JSON.stringify(WorkerPreference.parse(preference)));
  }
}

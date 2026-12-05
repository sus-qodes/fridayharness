import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { FridayError } from '@friday/protocol';
import { z } from 'zod';
import { stateDir, writePrivateFile } from './discovery.js';

/**
 * What happens when a kind of work's primary reaches its quota (2026-12-05): `auto`, the next
 * suitable route Friday finds; `wait`, nothing until the primary is back; `route`, the one route the
 * person named. `auto` is the absence of a choice and is never written to the file.
 */
export const WorkerFallbackChoice = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('auto') }).strict(),
  z.object({ mode: z.literal('wait') }).strict(),
  z
    .object({
      mode: z.literal('route'),
      model: z.string().min(1).max(100),
      connection: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
    })
    .strict(),
]);
export type WorkerFallbackChoice = z.infer<typeof WorkerFallbackChoice>;

export const WorkerPreference = z
  .object({
    model: z.string().min(1).max(100).nullable(),
    effort: z.enum(['low', 'medium', 'high']).nullable(),
    /** Absent, or null as a preview gives it back (`personal.fallback`): `auto`. */
    fallback: WorkerFallbackChoice.nullish(),
  })
  .strict();
export type WorkerPreference = z.infer<typeof WorkerPreference>;

/** A saved file as it is read back: a key this Friday does not know is left out, and the rest is kept. */
const SavedPreference = z.object(WorkerPreference.shape);

/**
 * The fallback as `friday hosts worker --fallback` and the desktop's `save_pc_worker` spell it:
 * `auto`, `wait`, or `route:<model>@<connection>`. Null for anything else. A model id may hold a
 * slash or a colon (`openai/gpt-6.1-sol`), so the connection is what follows the last `@`.
 */
export function parseWorkerFallback(value: string): WorkerFallbackChoice | null {
  const at = value.lastIndexOf('@');
  const choice =
    value === 'auto' || value === 'wait'
      ? { mode: value }
      : value.startsWith('route:') && at > 0
        ? { mode: 'route', model: value.slice('route:'.length, at), connection: value.slice(at + 1) }
        : null;
  const parsed = WorkerFallbackChoice.safeParse(choice);
  return parsed.success ? parsed.data : null;
}

/** The same choice in the spelling `parseWorkerFallback` reads; no choice is `auto`. */
export function formatWorkerFallback(choice: WorkerFallbackChoice | null | undefined): string {
  return choice?.mode === 'route' ? `route:${choice.model}@${choice.connection}` : (choice?.mode ?? 'auto');
}

function filename(role: string): string {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(role)) throw new FridayError('invalid_request', 'Invalid worker role');
  return `worker-${role}.json`;
}

export function workerPreference(role: string, env: NodeJS.ProcessEnv = process.env): WorkerPreference | null {
  try {
    return SavedPreference.parse(JSON.parse(readFileSync(path.join(stateDir(env), filename(role)), 'utf8')));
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
  const { fallback, ...primary } = WorkerPreference.parse(preference);
  // A file with only a fallback choice stays: "Wait for primary" is a choice with no model beside it.
  const chosen = fallback && fallback.mode !== 'auto' ? fallback : null;
  if (primary.model === null && primary.effort === null && !chosen) {
    rmSync(path.join(stateDir(env), file), { force: true });
  } else {
    writePrivateFile(stateDir(env), file, JSON.stringify(chosen ? { ...primary, fallback: chosen } : primary));
  }
}

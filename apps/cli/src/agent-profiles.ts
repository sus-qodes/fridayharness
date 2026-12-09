import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { type AgentHostName, type AgentOptions, type AgentProfile, FridayError } from '@friday/protocol';
import { writePrivateFile } from '@friday/sdk';

/**
 * Agents started from the interface, remembered per project (plan M9 FD-24): host, key, role,
 * options and whether each starts with Friday. Kept in the project's private folder (user-only),
 * since an agent works on the user's own accounts and money.
 */

const FILE = 'agents.json';
const MAX_PROFILES = 32;
/**
 * The file's version. 1 (no number): every Claude Code agent carried `max_budget_usd: 1`, the
 * default of the time, chosen by nobody. Read from such a file, that 1 is left out, so the agent
 * gets today's default when it starts; from 2 on, a cap in the file is one a person set.
 */
const VERSION = 2;
/** The cap an agent gets when a person set none and its host is charged per use (or Friday cannot tell). */
export const DEFAULT_CAP_USD = 5;

/**
 * The cap Claude Code runs an attempt with: the person's own (a number, or null for none), else
 * none for a subscription's sign-in and `DEFAULT_CAP_USD` otherwise.
 */
export function effectiveCap(options: AgentOptions, signIn: string | undefined): number | null {
  if (options.max_budget_usd !== undefined) return options.max_budget_usd;
  return signIn === 'subscription' ? null : DEFAULT_CAP_USD;
}

export const AGENT_KEY = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ROLE = /^[a-z][a-z0-9_-]{0,31}$/;
const WORD = /^[a-z][a-z0-9-]{1,15}$/;
/** A model id as a registry or a local server names one (`qwen2.5:7b`): no leading `-`, so it never becomes an option. */
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
/** The hosts a remembered agent may name. */
const PROFILE_HOSTS: readonly AgentHostName[] = ['claude-code', 'codex', 'cursor', 'gemini', 'antigravity'];

/**
 * Options per host, validated against enums or strict patterns with no leading `-`, so nothing a
 * request sends can become another command-line option of the host (review SEC-12).
 */
export function validateOptions(host: AgentHostName, raw: unknown): AgentOptions {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out: AgentOptions = {};
  const bad = (name: string): never => {
    throw new FridayError('invalid_request', `option ${name} is not valid for ${host}`);
  };
  // Antigravity (spawn mode, 2026-12-02): a model of its own list, its effort, and a time limit per try.
  if (host === 'antigravity') {
    for (const k of ['max_budget_usd', 'sandbox', 'windows_sandbox', 'service_tier', 'cost_class', 'models'])
      if (o[k] !== undefined) bad(k);
    if (o.effort !== undefined) {
      if (typeof o.effort !== 'string' || !WORD.test(o.effort)) bad('effort');
      out.effort = o.effort as string;
    }
    if (o.model !== undefined && o.model !== null && o.model !== '') {
      if (typeof o.model !== 'string' || !MODEL.test(o.model)) bad('model');
      out.model = o.model as string;
    }
    if (o.time_limit_minutes !== undefined && o.time_limit_minutes !== null) {
      const t = o.time_limit_minutes;
      if (typeof t !== 'number' || !Number.isInteger(t) || t < 1 || t > 600) bad('time_limit_minutes');
      out.time_limit_minutes = t as number;
    }
    return out;
  }
  if (o.model !== undefined) bad('model');
  // A time limit per try: Codex too (2026-12-03); Claude Code keeps its spending limit.
  if (o.time_limit_minutes !== undefined && o.time_limit_minutes !== null) {
    const t = o.time_limit_minutes;
    if (host !== 'codex' || typeof t !== 'number' || !Number.isInteger(t) || t < 1 || t > 600)
      bad('time_limit_minutes');
    out.time_limit_minutes = t as number;
  }
  // The Cursor CLI and Gemini CLI take none of these: their models come from routing too.
  if (host === 'cursor' || host === 'gemini') {
    for (const k of ['effort', 'max_budget_usd', 'sandbox', 'windows_sandbox', 'service_tier', 'cost_class', 'models'])
      if (o[k] !== undefined) bad(k);
    return out;
  }
  if (o.effort !== undefined) {
    if (typeof o.effort !== 'string' || !WORD.test(o.effort)) bad('effort');
    out.effort = o.effort as string;
  }
  if (o.cost_class !== undefined) {
    if (o.cost_class !== 'free' && o.cost_class !== 'cheap' && o.cost_class !== 'standard') bad('cost_class');
    out.cost_class = o.cost_class as AgentOptions['cost_class'];
  }
  if (o.models !== undefined) {
    const ms = o.models;
    if (
      !Array.isArray(ms) ||
      ms.length === 0 ||
      ms.length > 8 ||
      !ms.every((m) => typeof m === 'string' && MODEL.test(m))
    )
      bad('models');
    out.models = [...(ms as string[])];
  }
  if (host === 'claude-code') {
    // Left out: decided when the agent starts. null: no cap, by a person's choice.
    if (o.max_budget_usd === null) out.max_budget_usd = null;
    else if (o.max_budget_usd !== undefined) {
      const budget = o.max_budget_usd;
      if (typeof budget !== 'number' || !Number.isFinite(budget) || budget < 0.01 || budget > 1000)
        bad('max_budget_usd');
      out.max_budget_usd = budget as number;
    }
    for (const k of ['sandbox', 'windows_sandbox', 'service_tier']) if (o[k] !== undefined) bad(k);
  } else {
    if (o.max_budget_usd !== undefined) bad('max_budget_usd');
    const sandbox = o.sandbox ?? 'workspace-write';
    if (sandbox !== 'read-only' && sandbox !== 'workspace-write' && sandbox !== 'danger-full-access') bad('sandbox');
    out.sandbox = sandbox as AgentOptions['sandbox'];
    if (o.windows_sandbox !== undefined) {
      if (o.windows_sandbox !== 'elevated' && o.windows_sandbox !== 'unelevated') bad('windows_sandbox');
      out.windows_sandbox = o.windows_sandbox as string;
    }
    if (o.service_tier !== undefined) {
      if (typeof o.service_tier !== 'string' || !WORD.test(o.service_tier)) bad('service_tier');
      out.service_tier = o.service_tier as string;
    }
  }
  return out;
}

/** The command-line flags of `friday harness run` for these options (`--name=value`, one argument each). */
export function optionFlags(host: AgentHostName, o: AgentOptions): string[] {
  const flags: string[] = [];
  if (o.effort) flags.push(`--effort=${o.effort}`);
  if (o.cost_class) flags.push(`--cost-class=${o.cost_class}`);
  if (o.models?.length) flags.push(`--models=${o.models.join(',')}`);
  // A number only: no cap (null), and a cap not decided yet, pass no flag.
  if (host === 'claude-code' && typeof o.max_budget_usd === 'number') {
    flags.push(`--max-budget-usd=${o.max_budget_usd}`);
  }
  if (host === 'antigravity') {
    if (o.model) flags.push(`--model=${o.model}`);
    if (o.time_limit_minutes) flags.push(`--time-limit=${o.time_limit_minutes}`);
  }
  if (host === 'codex') {
    if (o.time_limit_minutes) flags.push(`--time-limit=${o.time_limit_minutes}`);
    if (o.sandbox) flags.push(`--sandbox=${o.sandbox}`);
    if (o.windows_sandbox) flags.push(`--windows-sandbox=${o.windows_sandbox}`);
    if (o.service_tier) flags.push(`--service-tier=${o.service_tier}`);
  }
  return flags;
}

export class AgentProfiles {
  constructor(private readonly privateDir: string) {}

  list(): AgentProfile[] {
    const file = path.join(this.privateDir, FILE);
    if (!existsSync(file)) return [];
    try {
      const data = JSON.parse(readFileSync(file, 'utf8')) as { agents?: unknown; version?: unknown };
      if (!Array.isArray(data.agents)) return [];
      const old = typeof data.version !== 'number' || data.version < VERSION;
      const out: AgentProfile[] = [];
      for (const a of data.agents.slice(0, MAX_PROFILES)) {
        const p = a as Partial<AgentProfile>;
        const host = PROFILE_HOSTS.find((h) => h === p?.host);
        if (!p || !host) continue;
        if (typeof p.agent_key !== 'string' || !AGENT_KEY.test(p.agent_key)) continue;
        if (typeof p.role !== 'string' || !ROLE.test(p.role)) continue;
        try {
          const raw = { ...((p.options ?? {}) as Record<string, unknown>) };
          // The old default, never a person's choice: today's default applies in its place.
          if (old && host === 'claude-code' && raw.max_budget_usd === 1) delete raw.max_budget_usd;
          out.push({
            agent_key: p.agent_key,
            host,
            role: p.role,
            options: validateOptions(host, raw),
            autostart: p.autostart === true,
            updated_at: typeof p.updated_at === 'string' ? p.updated_at : new Date(0).toISOString(),
          });
        } catch {
          // A profile whose options no longer validate is skipped, never run.
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  get(agentKey: string): AgentProfile | undefined {
    return this.list().find((p) => p.agent_key === agentKey);
  }

  save(profile: AgentProfile): void {
    const rest = this.list().filter((p) => p.agent_key !== profile.agent_key);
    if (rest.length >= MAX_PROFILES)
      throw new FridayError('invalid_request', `At most ${MAX_PROFILES} agents are remembered.`);
    this.#write([...rest, profile]);
  }

  forget(agentKey: string): void {
    this.#write(this.list().filter((p) => p.agent_key !== agentKey));
  }

  #write(agents: AgentProfile[]): void {
    writePrivateFile(this.privateDir, FILE, `${JSON.stringify({ version: VERSION, agents }, null, 2)}\n`);
  }
}

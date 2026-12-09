/**
 * Small pieces the governance cards share: who asked, which task, risk badges, agent text shown in
 * full with visible escapes (plan FD-28), reduced motion.
 */
import type { ApprovalRow, SnapshotTask, UiSnapshot } from '@friday/protocol';
import { agentKeyTip, agentLabel, agentName } from '../model/agent-names.js';
import { capabilityWords, knownCapability } from '../model/capability-words.js';
import { hasHidden, visible } from '../model/text.js';
import type { AppContext } from '../shell/context.js';
import { h } from '../ui/dom.js';
import { cleanText, shortId, stripEscapes, truncate } from '../ui/format.js';

export type Risk = 'low' | 'medium' | 'high';

/** An approval's risk; an unknown risk is treated as high (never one click). */
export function riskOf(a: Pick<ApprovalRow, 'risk'>): Risk {
  return a.risk === 'low' || a.risk === 'medium' || a.risk === 'high' ? a.risk : 'high';
}

/** The agent key behind an actor id (an agent id or key); the id itself when unknown. */
export function agentKeyOf(board: UiSnapshot | null, id: string | null | undefined): string | null {
  if (!id) return null;
  const agents = board?.agents ?? [];
  const byId = agents.find((a) => a.agent_id === id);
  if (byId) return byId.agent_key;
  const byKey = agents.find((a) => a.agent_key === id);
  return byKey ? byKey.agent_key : id;
}

/**
 * An agent as a title or a row names it (docs/WORDING.md): its product, "Claude Code" ("Claude
 * Code 2" for a second one), when the board knows the session behind the key; the key as written
 * otherwise, or `fallback` without one. The shared name of `model/agent-names.ts`.
 */
export function agentNameOf(board: UiSnapshot | null, key: string | null | undefined, fallback: string): string {
  return agentLabel(board, key, fallback);
}

/**
 * Who asked for an approval, as its title names them: the product when the board knows the agent,
 * else the agent's key, else the kind of whoever asked.
 */
export function requesterName(
  board: UiSnapshot | null,
  a: Pick<ApprovalRow, 'requested_by_id' | 'requested_by_kind'>,
): string {
  const key = agentKeyOf(board, a.requested_by_id);
  return agentName(board, key) ?? key ?? a.requested_by_kind;
}

/**
 * The value of an approval's "Agent" row: who asked, by the name every screen gives them, with the
 * key Friday knows them by in the tooltip. Monospaced only when it is a key or a kind as written.
 */
export function requesterCell(
  board: UiSnapshot | null,
  a: Pick<ApprovalRow, 'requested_by_id' | 'requested_by_kind'>,
): HTMLElement {
  const key = agentKeyOf(board, a.requested_by_id);
  return h(
    'dd',
    { class: agentName(board, key) ? '' : 'mono', ...agentKeyTip(board, key) },
    visible(requesterName(board, a)),
  );
}

export function taskOf(board: UiSnapshot | null, taskId: string | null | undefined): SnapshotTask | null {
  if (!taskId) return null;
  return board?.tasks.find((t) => t.task_id === taskId) ?? null;
}

/**
 * A task as a person knows it: its summary, cleaned and shortened. The id stood before it
 * ("task_29jxbk8t · Add discount codes"); it is shown only for a task the board does not hold.
 */
export function taskLine(board: UiSnapshot | null, taskId: string | null | undefined): string {
  if (!taskId) return 'No task';
  const t = taskOf(board, taskId);
  return t ? truncate(cleanText(t.summary), 120) : `Task ${shortId(taskId)}`;
}

/**
 * An approval's title (docs/WORDING.md §3): who wants to do what, "Claude Code wants to run a
 * command". `agent` is the name from `agentNameOf`. A capability Friday has no words for is named
 * as written.
 */
export function approvalTitle(agent: string, capability: string): string {
  const who = visible(agent);
  const act = capabilityWords(capability);
  if (!knownCapability(capability)) return `${who} wants approval for ${act}`;
  return `${who} wants to ${act.charAt(0).toLowerCase()}${act.slice(1)}`;
}

/**
 * The label over an approval's target. The target of a shell, install or process request is the
 * command itself; any other target (a path, an address, a tool) is named as what it is: the target.
 */
export function targetLabel(a: Pick<ApprovalRow, 'capability'>): string {
  return COMMAND_TARGET.test(a.capability) ? 'Command' : 'Target';
}

/** The capabilities the policy reads as a command line: shell classes, installs, spawned processes. */
const COMMAND_TARGET = /^(?:shell\.|package\.install$|process\.spawn$)/;

/** Whether an approval's expiry has passed (the table keeps such rows `pending`; plan §2). */
export function isExpired(a: Pick<ApprovalRow, 'expired' | 'expires_at'>, now: number): boolean {
  if (a.expired) return true;
  if (!a.expires_at) return false;
  const t = Date.parse(a.expires_at);
  return Number.isFinite(t) && t <= now;
}

/** A 409 or `COS-2002`: someone already decided it (the CLI, the other surface). */
export function isAlreadyDecided(error: unknown): boolean {
  const e = error as { status?: unknown; code?: unknown } | null;
  return !!e && (e.status === 409 || e.code === 'COS-2002');
}

/**
 * Why a call failed, to stand in brackets after what failed: the message as the service wrote it,
 * then Friday's code for it ("Couldn’t load the diff (boom, COS-9000).").
 */
export function errorText(error: unknown): string {
  const e = error as { code?: unknown; message?: unknown } | null;
  const message = (typeof e?.message === 'string' ? e.message : String(error)).trim().replace(/[.\s]+$/, '');
  const code = typeof e?.code === 'string' ? e.code : '';
  return message && code ? `${message}, ${code}` : message || code || 'something went wrong';
}

const RISK_TONE: Record<Risk, string> = { low: 'badge-good', medium: 'badge-warn', high: 'badge-danger' };
const RISK_LABEL: Record<Risk, string> = { low: 'Low risk', medium: 'Medium risk', high: 'High risk' };

export function riskBadge(a: Pick<ApprovalRow, 'risk'>): HTMLElement {
  const risk = riskOf(a);
  const label = a.risk ? RISK_LABEL[risk] : 'Risk unknown';
  return h('span', { class: ['badge', RISK_TONE[risk], 'gv-risk', `gv-risk-${risk}`] }, label);
}

export const HIDDEN_WARNING = 'Contains hidden characters, shown as ⟨U+…⟩ marks.';

/** The same for the name of what an approval asks to do. */
export const HIDDEN_ACTION_WARNING = 'The action contains hidden characters, shown as ⟨U+…⟩ marks.';

/**
 * Agent-written text a human decides on (a target, a command, a purpose): shown in full, wrapped,
 * monospaced, with hidden characters as visible marks and a warning when there are any.
 */
export function agentText(label: string | null, text: string | null | undefined, cls?: string): HTMLElement {
  const value = text ?? '';
  return h(
    'div',
    { class: ['gv-field', cls] },
    label ? h('div', { class: 'gv-field-label' }, label) : null,
    value
      ? h('div', { class: 'agent-text gv-agent-text' }, visible(value))
      : h('div', { class: 'gv-none muted' }, 'None given'),
    hasHidden(value) ? h('div', { class: 'hidden-warning', role: 'note' }, HIDDEN_WARNING) : null,
  );
}

/**
 * Text a human decides on that is prose (a question, a plan's summary, a task's instructions):
 * terminal escapes removed, every other hidden character shown as a visible mark (FD-28).
 */
export function decisionText(text: string | null | undefined): string {
  return text ? visible(stripEscapes(text)) : '';
}

/** Prose an agent or Friday wrote (a question, a reason): cleaned of escapes, shown as text. */
export function prose(text: string | null | undefined, cls = 'gv-prose'): HTMLElement | null {
  if (!text) return null;
  return h('p', { class: cls }, cleanText(text));
}

/** True when animation should be replaced by still states (the setting, then the system). */
export function reducedMotion(ctx: Pick<AppContext, 'store'>): boolean {
  const pref = ctx.store.select('prefs').motion;
  if (pref === 'reduce') return true;
  if (pref === 'full') return false;
  try {
    return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** A label element for a field. */
export function fieldLabel(text: string, forId?: string): HTMLElement {
  return h('label', { class: 'field-label', ...(forId ? { for: forId } : {}) }, text);
}

let uid = 0;
/** A unique element id for labels and descriptions. */
export function nextId(prefix: string): string {
  uid += 1;
  return `gv-${prefix}-${uid}`;
}

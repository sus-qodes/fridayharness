/**
 * Agents by the name a person knows them by (docs/WORDING.md): the product, "Claude Code", never
 * the key Friday gives a session ("claude-1"). Pure: the canvas, the Notch, the notifications, the
 * Agents panel, the answer panel and the governance cards all read these, so one agent has one
 * name on every screen.
 */
import type { UiSnapshot } from '@friday/protocol';
import { cleanText, truncate } from '../ui/format.js';
import { hostName } from './host-blocks.js';
import { visible } from './text.js';

/** The products Friday starts or connects, as the Agents panel lists them. */
const PRODUCTS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

/**
 * The keys Friday itself gives the agents it starts: "claude-1", "codex-2", "antigravity-run-1"
 * (and "antigravity-1" for the Antigravity a person opens).
 */
const OWN_KEYS: readonly [RegExp, string][] = [
  [/^claude-(\d{1,3})$/, 'claude-code'],
  [/^codex-(\d{1,3})$/, 'codex'],
  [/^antigravity(?:-run)?-(\d{1,3})$/, 'antigravity'],
];

/**
 * An agent the board no longer knows a session of (it ended, Friday was restarted), named from a
 * key Friday gave it: "Claude Code" for "claude-1", "Claude Code 2" for "claude-2". Null for any
 * other key: a name a person typed says nothing about the product behind it. Without this a card
 * about finished work read "claude-1 finished it" once its agent had gone (2026-12-10).
 */
export function productOfKey(key: string | null | undefined): string | null {
  if (!key) return null;
  for (const [shape, host] of OWN_KEYS) {
    const n = Number(shape.exec(key)?.[1] ?? 0);
    if (n >= 1) return n === 1 ? (PRODUCTS[host] as string) : `${PRODUCTS[host]} ${n}`;
  }
  return null;
}

/** What of the board names its agents. */
type AgentBoard = Pick<UiSnapshot, 'agents' | 'harnesses'>;

/**
 * An agent by its product name ("Claude Code"), from the session the board knows under its key;
 * null when the board knows none. A key ("claude-1") is Friday's own name for it, never shown.
 * Two agents of one product get the same word here: a screen names an agent with `agentName`.
 */
export function agentProduct(board: AgentBoard | null | undefined, key: string | null | undefined): string | null {
  if (!board || !key) return null;
  const harnesses = board.harnesses ?? [];
  const agent = (board.agents ?? []).find((a) => a.agent_key === key);
  const harness =
    (agent?.harness_id ? harnesses.find((x) => x.harness_id === agent.harness_id) : undefined) ??
    harnesses.find((x) => x.requested_agent_key === key);
  return harness ? hostName(harness.vendor) : null;
}

/**
 * Each entry by its product, and "Claude Code 2" for a second one of the same product, counted in
 * the order of the list. The one place a number is given, so every list numbers the same way.
 */
function numbered(entries: readonly { id: string; product: string }[]): Map<string, string> {
  const count = new Map<string, number>();
  const names = new Map<string, string>();
  for (const entry of entries) {
    const n = (count.get(entry.product) ?? 0) + 1;
    count.set(entry.product, n);
    names.set(entry.id, n === 1 ? entry.product : `${entry.product} ${n}`);
  }
  return names;
}

/**
 * The rows by the name a person knows each agent by (docs/WORDING.md): its product, "Claude Code",
 * and "Claude Code 2" for a second one of the same product, in the order of the list. The agent
 * key ("claude-1") is Friday's own name for it: it stays in the name's tooltip.
 */
export function agentNames(rows: readonly { id: string; host: string }[]): Map<string, string> {
  return numbered(
    rows.map((row) => ({
      id: row.id,
      product: PRODUCTS[row.host] ?? (truncate(cleanText(row.host ?? ''), 40) || 'Agent'),
    })),
  );
}

/**
 * Every agent the board knows, by the name a person knows it by: its product, and "Claude Code 2"
 * for a second one of the same product. The sessions are joined and ordered as the Agents panel
 * lists them (by agent key, a session without a key by its own id), so an agent has the same name
 * and the same number on every screen, whichever of them the screen is about. Keyed by agent key;
 * a session that named no key is under `harness:<its id>`.
 */
export function boardAgentNames(board: AgentBoard | null | undefined): Map<string, string> {
  if (!board) return new Map();
  const agents = board.agents ?? [];
  const harnesses = board.harnesses ?? [];
  const vendors = new Map<string, string>();
  for (const x of harnesses) {
    const key = agents.find((a) => a.harness_id === x.harness_id)?.agent_key ?? x.requested_agent_key ?? '';
    const id = key || `harness:${x.harness_id}`;
    if (!vendors.has(id)) vendors.set(id, x.vendor);
  }
  // An agent's own session says what it is, whichever session asked for its key first.
  for (const a of agents) {
    const own = a.harness_id ? harnesses.find((x) => x.harness_id === a.harness_id) : undefined;
    if (own) vendors.set(a.agent_key, own.vendor);
  }
  return numbered(
    [...vendors].sort(([a], [b]) => a.localeCompare(b)).map(([id, vendor]) => ({ id, product: hostName(vendor) })),
  );
}

/**
 * An agent as every screen names it: "Claude Code", or "Claude Code 2" when it is the second of
 * its product on the board. One the board knows no session of is named from its key when Friday
 * gave it that key (`productOfKey`); null for any other.
 */
export function agentName(board: AgentBoard | null | undefined, key: string | null | undefined): string | null {
  if (!board || !key) return null;
  return boardAgentNames(board).get(key) ?? agentProduct(board, key) ?? productOfKey(key);
}

/**
 * The same, for text that always names someone: the key as written (hidden characters shown) when
 * the board does not know the agent, and `fallback` when there is no key at all.
 */
export function agentLabel(
  board: AgentBoard | null | undefined,
  key: string | null | undefined,
  fallback: string,
): string {
  return agentName(board, key) ?? (key ? visible(key) : fallback);
}

/**
 * The tooltip of an agent's name: the key Friday knows it by, for whoever looks for it in a log or
 * a command. Empty when the name on screen is the key itself, or there is none.
 */
export function agentKeyTitle(board: AgentBoard | null | undefined, key: string | null | undefined): string {
  return key && agentName(board, key) ? `Agent key: ${visible(key)}` : '';
}

/** The same as an element's properties: `{ title }` when there is a key to show, nothing otherwise. */
export function agentKeyTip(board: AgentBoard | null | undefined, key: string | null | undefined): { title?: string } {
  const title = agentKeyTitle(board, key);
  return title ? { title } : {};
}

/**
 * Who sent a message, as the Needs input list, the Notch, the notification and Messages name them:
 * an agent by its name (its key when the board does not know it), the planning model, Friday.
 */
export function senderName(
  board: AgentBoard | null | undefined,
  from: { kind: string; id: string; agent_key?: string | null | undefined },
): string {
  if (from.kind === 'agent') {
    const key = from.agent_key ?? from.id;
    return agentName(board, key) ?? key;
  }
  if (from.kind === 'master_brain') return 'Planning model';
  if (from.kind === 'system') return 'Friday';
  return from.kind;
}

/** The shape of the keys Friday gives, where one stands as a word of its own in a sentence. */
const OWN_KEY_IN_TEXT = /(?<![\w./\\-])(?:claude|codex|antigravity(?:-run)?)-\d{1,3}(?![\w-]|\.\w)/g;

/** A key the board knows, as a pattern for the same place in a sentence. */
function keyInText(key: string): RegExp {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w./\\\\-])${escaped}(?![\\w-]|\\.\\w)`, 'g');
}

/**
 * A sentence Friday's service wrote ("waits for “Settings” (codex-1 is working on it)"), with
 * the agents in it named as every screen names them. The service writes an agent by its key: the
 * command line reads the same sentence. Only a key standing as a word of its own is taken, never
 * part of a path or a file name ("docs/codex-1.md"), and only the keys Friday gives or the board
 * knows. Not for text an agent or a person wrote.
 */
export function withAgentNames(board: AgentBoard | null | undefined, text: string): string {
  if (!text) return text;
  const name = (key: string) => (board ? agentName(board, key) : productOfKey(key));
  let out = text.replace(OWN_KEY_IN_TEXT, (key) => name(key) ?? key);
  for (const agent of board?.agents ?? []) {
    const key = agent.agent_key;
    if (key.length < 3 || !out.includes(key)) continue;
    const known = name(key);
    if (!known) continue;
    out = out.replace(keyInText(key), known);
  }
  return out;
}

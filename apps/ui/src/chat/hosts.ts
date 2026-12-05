/**
 * The tools of this project in a few plain words each (2026-12-05, docs/CHAT_PLAN.md point 19):
 * "Claude: ready", "Codex: back at 3:00 pm", "Antigravity: starting". One item per tool that is
 * connected, being started, or kept out of work for now; never a count of what it read or wrote.
 *
 * Pure: from the board's agents and `host_blocks`, and the processes Friday started itself. What
 * keeps a tool out of work comes first, in the same words the Agents drawer uses for it
 * (`blockSentence`), as the item's fuller line.
 */
import type { AgentProcess, HostBlockView, UiSnapshot } from '@friday/protocol';
import { blockSentence, hostBlocks, hostName, quotaBlock } from '../model/host-blocks.js';
import { MODEL_HOSTS } from '../model/models.js';

export type HostTone = 'ready' | 'working' | 'starting' | 'resting' | 'blocked' | 'off';

export interface HostStatus {
  host: string;
  /** The tool by a short name ("Claude"). */
  name: string;
  /** Where it stands ("ready", "back at 3:00 pm"). */
  words: string;
  tone: HostTone;
  /** The longer line for whoever wants to know why; null when the words say it all. */
  detail: string | null;
}

/** Short names for the line; every other tool goes by the name its app has. */
const SHORT: Record<string, string> = { 'claude-code': 'Claude' };

export function toolName(host: string): string {
  return SHORT[host] ?? hostName(host);
}

/** An agent in one of these is not at a live session now. */
const AWAY: ReadonlySet<string> = new Set(['DISCONNECTED', 'UNHEALTHY', 'TERMINATED']);
/** An agent in one of these has work in hand. */
const AT_WORK: ReadonlySet<string> = new Set(['ASSIGNED', 'BUSY', 'WAITING']);

/** A time of day as this computer writes it, with "am" and "pm" in small letters ("3:00 pm"). */
function timeOfDay(t: Date): string {
  return t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s?[AP]M$/i, (m) => m.toLowerCase());
}

/**
 * When a tool that is left out comes back: "back at 3:00 pm", with the day when that is not today
 * ("back Tue at 3:00 pm"); "resting for now" when Friday knows no time.
 */
export function backWords(until: string | null, now: number): string {
  const t = until ? new Date(until) : null;
  if (!t || Number.isNaN(t.getTime())) return 'resting for now';
  if (t.toDateString() === new Date(now).toDateString()) return `back at ${timeOfDay(t)}`;
  return `back ${t.toLocaleDateString([], { weekday: 'short' })} at ${timeOfDay(t)}`;
}

/** A bench that keeps the whole tool out: one on every model, or a used-up quota. */
function wholeTool(b: HostBlockView): boolean {
  return b.kind === 'benched' && (b.model === null || quotaBlock(b));
}

/** Still in force at `now`: a bench whose time has passed is over, whatever an older board says. */
function inForce(b: HostBlockView, now: number): boolean {
  if (b.kind !== 'benched' || !b.until) return true;
  const t = Date.parse(b.until);
  return !Number.isFinite(t) || t > now;
}

function place(host: string): number {
  const i = MODEL_HOSTS.indexOf(host);
  return i < 0 ? MODEL_HOSTS.length : i;
}

/** A process Friday started that is on its way up or up: not one it is stopping, or that ended. */
const COMING_UP: ReadonlySet<string> = new Set(['starting', 'running']);

/**
 * Where each tool stands, the ones Friday starts itself first. `processes` are the agents Friday
 * started (`GET agent-processes`); null while they were not read, which only leaves out a tool
 * that is being started and has not connected yet.
 *
 * A tool turned off in this PC's setup (`hosts_off`) gets no work, so one that is connected says
 * that and never "ready"; with nobody connected it says nothing, like any tool that is not there.
 *
 * A process is `starting` for a few milliseconds only: the launcher calls it `running` as soon as
 * the program is up, long before its agent has connected. So a tool with a process that runs and
 * no agent at a live session is starting too, or nothing was said of it for the whole time Friday
 * starts a worker (2026-12-05). A shadow is left out: another session holds its agent.
 */
export function hostStatuses(
  board: UiSnapshot | null,
  processes: readonly (Pick<AgentProcess, 'host' | 'status'> & Partial<Pick<AgentProcess, 'shadow'>>)[] | null,
  now: number,
): HostStatus[] {
  if (!board) return [];
  const hostOf = new Map(board.harnesses.map((x) => [x.harness_id, x.vendor as string]));
  // Per tool: the states of its agents that are at a live session.
  const live = new Map<string, string[]>();
  for (const a of board.agents) {
    if (a.shadow || AWAY.has(a.status)) continue;
    const host = a.harness_id ? hostOf.get(a.harness_id) : undefined;
    if (!host) continue;
    live.set(host, [...(live.get(host) ?? []), a.status]);
  }
  // Only where no agent of the tool is live does this speak: see the last branch below.
  const starting = new Set(
    (processes ?? []).filter((p) => p && COMING_UP.has(p.status) && !p.shadow).map((p) => p.host as string),
  );
  const blocks = hostBlocks(board).filter((b) => inForce(b, now));
  const hosts = new Set<string>([...live.keys(), ...starting, ...blocks.map((b) => b.host)]);
  const off = new Set<string>(Array.isArray(board.hosts_off) ? board.hosts_off : []);
  const at = new Date(now);

  const out: HostStatus[] = [];
  for (const host of hosts) {
    const name = toolName(host);
    if (off.has(host)) {
      if (live.has(host) || starting.has(host)) {
        out.push({
          host,
          name,
          words: 'turned off',
          tone: 'off',
          detail: `${hostName(host)} is turned off in Friday's setup on this computer, so Friday gives it no work. Turn it on there to use it.`,
        });
      }
      continue;
    }
    const mine = blocks.filter((b) => b.host === host);
    const signIn = mine.find((b) => b.kind === 'sign_in');
    if (signIn) {
      out.push({ host, name, words: 'not signed in', tone: 'blocked', detail: blockSentence(signIn, at) });
      continue;
    }
    // The bench that ends last says when the tool is back.
    const bench = mine
      .filter(wholeTool)
      .sort((a, b) => (Date.parse(b.until ?? '') || Infinity) - (Date.parse(a.until ?? '') || Infinity))[0];
    if (bench) {
      out.push({
        host,
        name,
        words: backWords(bench.until, now),
        tone: 'resting',
        detail: blockSentence(bench, at),
      });
      continue;
    }
    const states = live.get(host) ?? [];
    if (states.includes('AVAILABLE')) out.push({ host, name, words: 'ready', tone: 'ready', detail: null });
    else if (states.some((s) => AT_WORK.has(s))) {
      out.push({ host, name, words: 'working', tone: 'working', detail: null });
    } else if (states.length > 0 || starting.has(host)) {
      out.push({ host, name, words: 'starting', tone: 'starting', detail: null });
    }
    // A tool with only a bench on one of its models and nobody connected has nothing to say here.
  }
  return out.sort((a, b) => place(a.host) - place(b.host) || a.name.localeCompare(b.name));
}

/** "Claude: ready". */
export function hostLine(s: Pick<HostStatus, 'name' | 'words'>): string {
  return `${s.name}: ${s.words}`;
}

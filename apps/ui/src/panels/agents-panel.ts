/**
 * The agents drawer (plan §7.7, review §4 "one click away"): Start agent; one list of agents, each
 * row saying whether Friday started it or it attached in VS Code, whether it is connected now, its
 * process state, enforcement and model, with Stop, Start again, Forget and Output as they apply
 * (processes and remembered profiles read again every 3 s while the drawer is open; the connected
 * sessions from the board); the "Claude Code in VS Code" card; the "Antigravity" card, which connects
 * a host Friday may not start itself; and the installed hosts, shown only while none is found (the
 * Start dialog's Host field shows them otherwise). The routing pins live in Settings → Routing: a
 * request for them opens Settings there.
 */

import type {
  AgentHost,
  AgentProcess,
  AgentProcessesView,
  AgentProfile,
  HarnessEntry,
  UiSnapshot,
} from '@friday/protocol';
import { enforcementWords } from '../model/status.js';
import { visible } from '../model/text.js';
import {
  type AppContext,
  type Component,
  closeDrawer,
  type DrawerRequest,
  openDrawer,
  openModal,
} from '../shell/context.js';
import { button, h, replace } from '../ui/dom.js';
import { humanize, timeAgo } from '../ui/format.js';
import { icon } from '../ui/svg.js';
import { ANTIGRAVITY_ATTACH_NOTE } from './antigravity-setup.js';
import { actWithError, badge, errorOf, note, panel, pathText, plain, Teardown } from './common.js';
import { hostBlocksNotice } from './host-blocks.js';
import { setupChecksView } from './setup-checks.js';
import { signInLine } from './start-agent.js';

export const PROCESS_POLL_MS = 3000;

/**
 * One agent, from whatever Friday knows of it: a process it started, a profile it remembers, and
 * the session connected now (from the board). A session that holds a Friday-started key joins that
 * row; a session attached in VS Code with its own key is a row of its own.
 */
export interface AgentRow {
  /** The agent key, or `harness:<id>` for a session that named none. */
  id: string;
  /** Empty when the session named no key. */
  agent_key: string;
  host: string;
  role: string;
  process: AgentProcess | null;
  profile: AgentProfile | null;
  harness: HarnessEntry | null;
  /** Who started it: Friday (a process, a profile or a spawned session) or the person, in VS Code. */
  origin: 'friday' | 'attached';
}

export function isLive(p: AgentProcess | null): boolean {
  return !!p && (p.status === 'starting' || p.status === 'running' || p.status === 'stopping');
}

/** A session Friday can talk to now. */
export function isConnected(x: HarnessEntry | null | undefined): boolean {
  const code = x?.antigravity_readiness?.code;
  return (
    !!x &&
    x.status !== 'DISCONNECTED' &&
    x.status !== 'TERMINATED' &&
    code !== 'tools_missing' &&
    code !== 'disconnected' &&
    code !== 'stale_session' &&
    code !== 'missing_receipt' &&
    code !== 'pending_registration'
  );
}

/** Joins processes, profiles and the board's sessions by agent key, sorted by key. */
export function agentRows(
  view: Partial<AgentProcessesView> | null | undefined,
  board?: Pick<UiSnapshot, 'agents' | 'harnesses'> | null,
): AgentRow[] {
  const rows = new Map<string, AgentRow>();
  const fresh = (id: string, agent_key: string, host: string, role: string): AgentRow => ({
    id,
    agent_key,
    host,
    role,
    process: null,
    profile: null,
    harness: null,
    origin: 'friday',
  });
  for (const p of view?.profiles ?? []) {
    const row = fresh(p.agent_key, p.agent_key, p.host, p.role);
    row.profile = p;
    rows.set(p.agent_key, row);
  }
  for (const p of view?.processes ?? []) {
    const row = rows.get(p.agent_key) ?? fresh(p.agent_key, p.agent_key, p.host, p.role);
    row.process = p;
    rows.set(p.agent_key, row);
  }
  const agents = board?.agents ?? [];
  for (const x of board?.harnesses ?? []) {
    const agent = agents.find((a) => a.harness_id === x.harness_id);
    const key = agent?.agent_key ?? x.requested_agent_key ?? '';
    const id = key || `harness:${x.harness_id}`;
    const row = rows.get(id) ?? fresh(id, key, x.vendor, agent?.role ?? '');
    // When two live sessions use one key, show the one that owns the agent.
    if (!row.harness || (isConnected(x) && (!isConnected(row.harness) || (row.harness.shadow && !x.shadow))))
      row.harness = x;
    rows.set(id, row);
  }
  for (const row of rows.values()) {
    row.origin = row.harness?.attach_mode === 'attach' && !isLive(row.process) ? 'attached' : 'friday';
  }
  return [...rows.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** The process state of a row Friday started. */
export function rowStatus(row: Pick<AgentRow, 'process'>): {
  label: string;
  tone: 'good' | 'info' | 'warn' | 'danger' | 'muted';
} {
  const p = row.process;
  if (!p) return { label: 'not running', tone: 'muted' };
  if (p.status === 'running') return { label: 'running', tone: 'good' };
  if (p.status === 'starting') return { label: 'starting', tone: 'info' };
  if (p.status === 'stopping') return { label: 'stopping', tone: 'warn' };
  return p.exit_code === 0 || p.exit_code === null
    ? { label: 'exited', tone: 'muted' }
    : { label: `exited (code ${p.exit_code})`, tone: 'danger' };
}

function optionsText(o: Record<string, unknown> | undefined): string {
  if (!o) return '';
  const parts: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    // The cap per attempt in words: an amount, or none by a person's choice or a subscription's sign-in.
    if (k === 'max_budget_usd') {
      if (v === null) parts.push('no spending limit per try');
      else if (typeof v === 'number') parts.push(`stops a try at $${v}`);
      continue;
    }
    if (v !== undefined && v !== null && v !== '') parts.push(`${k.replaceAll('_', ' ')} ${String(v)}`);
  }
  return parts.join(' · ');
}

const HOST_LABEL: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

export interface AttachedStatus {
  connected: boolean;
  hooksSeen: boolean;
  harness: HarnessEntry | null;
}

/** The status of a host that joins by attaching (its MCP server and hooks), from the connected harnesses. */
function attachedStatus(harnesses: readonly HarnessEntry[], vendor: string): AttachedStatus {
  const attached = harnesses.filter(
    (x) => x.vendor === vendor && x.attach_mode === 'attach' && x.status !== 'TERMINATED',
  );
  const harness =
    attached.find((x) => isConnected(x) && !x.shadow) ??
    attached.find(
      (x) =>
        x.antigravity_readiness &&
        x.antigravity_readiness.code !== 'ready' &&
        x.antigravity_readiness.code !== 'disconnected' &&
        !x.shadow,
    ) ??
    attached.find(isConnected) ??
    attached[0] ??
    null;
  const status = harness?.enforcement_status ?? null;
  return {
    connected: isConnected(harness),
    hooksSeen: status === 'enforcing' || status === 'degraded' || status === 'unverified',
    harness,
  };
}

/** The "Claude Code in VS Code" status from the connected harnesses (plan §7.7). */
export function claudeCodeStatus(harnesses: readonly HarnessEntry[]): AttachedStatus {
  return attachedStatus(harnesses, 'claude-code');
}

/** The "Antigravity" status: a session the person opened on this project themselves. */
export function antigravityStatus(harnesses: readonly HarnessEntry[]): AttachedStatus {
  return attachedStatus(harnesses, 'antigravity');
}

function antigravityTaskStatus(harness: HarnessEntry | null, paused: boolean) {
  const readiness = harness?.antigravity_readiness;
  if (!readiness) return null;
  if (readiness.code === 'ready') {
    if (paused) return { label: 'Friday is paused', tone: 'warn' as const, reason: '' };
    if (harness?.status === 'BUSY') return { label: 'Working', tone: 'info' as const, reason: '' };
    return { label: 'Ready to take work', tone: 'good' as const, reason: '' };
  }
  const label = {
    disconnected: 'Not connected',
    stale_session: 'Stale session',
    pending_registration: 'Pending registration',
    missing_receipt: 'Missing receipt',
    shadow: 'Agent name in use',
    tools_missing: 'Waiting for Friday tools',
    policy_blocked: 'Project rules block work',
  }[readiness.code];
  const tone =
    readiness.code === 'disconnected' || readiness.code === 'pending_registration'
      ? ('muted' as const)
      : ('warn' as const);
  return { label, tone, reason: readiness.reason };
}

/** Where a session the person started themselves runs, for the row's "attached in …". */
export function attachedPlace(host: string): string {
  return host === 'antigravity' ? 'Antigravity' : host === 'codex' ? 'Codex' : 'VS Code';
}

/** A Codex its person opened on this project and connected (2026-12-03). */
export function codexAttachedStatus(harnesses: readonly HarnessEntry[]): AttachedStatus {
  return attachedStatus(harnesses, 'codex');
}

interface RowView {
  el: HTMLElement;
  update(row: AgentRow): void;
}

export function agentsDrawer(ctx: AppContext, request: DrawerRequest): Component & { title: string } {
  const td = new Teardown();
  let polling = false;
  const rowViews = new Map<string, RowView>();
  /** The last answer of `GET agent-processes`; null until it arrives. */
  let view: AgentProcessesView | null = null;

  // The pins moved to Settings → Routing (review decision 2); an old door to them lands there.
  if (request.tab === 'pins' || request.tab === 'routing') openDrawer(ctx, { kind: 'settings', tab: 'routing' });

  // ---- installed hosts: shown only while no host is found (the Start dialog's Host field has them otherwise)
  const hostsBox = h('div', { class: 'pn-hosts' }, h('div', { class: 'muted' }, 'Checking which hosts are installed…'));
  const refreshHosts = button([icon('rework', 14), 'Check again'], () => void loadHosts(true), {
    class: 'btn btn-ghost',
  });
  const hostsSection = h(
    'section',
    { class: 'pn-section', id: 'pn-hosts', hidden: true },
    h(
      'div',
      { class: 'row' },
      h('h3', { class: 'section-title' }, 'Installed hosts'),
      h('span', { class: 'spacer' }),
      refreshHosts,
    ),
    note('Friday starts agents in a coding host installed on this machine; none was found.'),
    hostsBox,
  );

  function renderHosts(hosts: AgentHost[]) {
    codexHost = hosts.find((x) => x.host === 'codex') ?? null;
    renderCodex();
    hostsSection.hidden = hosts.some((x) => x.found);
    replace(
      hostsBox,
      hosts.length === 0 ? h('div', { class: 'muted' }, 'Friday reported no hosts.') : null,
      h(
        'ul',
        { class: 'pn-list' },
        hosts.map((x) =>
          h(
            'li',
            { class: 'pn-item pn-host' },
            h('span', { class: 'pn-host-name' }, HOST_LABEL[x.host] ?? plain(x.host, 40)),
            x.found
              ? badge(x.supported ? 'found' : 'unsupported', x.supported ? 'good' : 'warn')
              : badge('not found', 'muted'),
            x.version ? h('span', { class: 'muted' }, plain(x.version, 60)) : null,
            x.path ? pathText(x.path, 'pn-grow') : null,
            x.reason ? h('div', { class: 'muted pn-host-reason' }, plain(x.reason, 400)) : null,
          ),
        ),
      ),
    );
  }

  async function loadHosts(refresh = false) {
    refreshHosts.disabled = true;
    try {
      const r = await ctx.api.agentHosts(refresh);
      if (td.done) return;
      renderHosts(Array.isArray(r?.hosts) ? r.hosts : []);
    } catch (e) {
      if (td.done) return;
      // Unknown is not found: the row stays, with what went wrong.
      hostsSection.hidden = false;
      const err = errorOf(e);
      replace(
        hostsBox,
        h(
          'div',
          { class: 'field-error' },
          `Could not check the hosts: ${err.code ? `${err.code} ` : ''}${plain(err.message, 300)}`,
        ),
      );
    } finally {
      if (!td.done) refreshHosts.disabled = false;
    }
  }

  // ---- the one list
  const list = h('ul', { class: 'pn-list pn-agents' });
  const listState = h('div', { class: 'muted' }, 'Reading the agents…');

  function rowView(initial: AgentRow): RowView {
    let row = initial;
    const keyEl = h('span', { class: 'mono pn-agent-key' });
    const originEl = h('span', { class: 'muted pn-agent-origin' });
    const connEl = h('span', { class: 'badge' });
    const statusEl = h('span', { class: 'badge' });
    const enfEl = h('span', { class: 'badge' });
    const shadowEl = badge('shadow', 'warn');
    const meta = h('div', { class: 'pn-agent-meta muted' });
    const opts = h('div', { class: 'pn-agent-meta muted' });
    const basis = h('div', { class: 'muted pn-host-reason' });
    const error = h('div', { class: 'field-error', hidden: true, role: 'alert' });
    const log = h('pre', { class: 'pn-log' });
    const output = h('details', { class: 'pn-output' }, h('summary', null, 'Output'), log);
    const stop = button([icon('stop', 14), 'Stop'], () => void act('stop'), { class: 'btn' });
    const again = button([icon('play', 14), 'Start again'], () => void act('start'), { class: 'btn' });
    // A remembered agent's role, options and autostart are changed in place: closes this drawer
    // first, since a dialog over a drawer leaves the drawer without input.
    const editBtn = button(
      [icon('file', 14), 'Edit'],
      () => {
        closeDrawer(ctx);
        openModal(ctx, { kind: 'edit-agent', id: row.agent_key });
      },
      { class: 'btn btn-ghost', title: 'Change this agent’s role, options or whether it starts with Friday' },
    );
    const forget = button([icon('close', 14), 'Forget'], () => void act('forget'), { class: 'btn btn-ghost' });
    const el = h(
      'li',
      { class: 'pn-item pn-agent-row' },
      h(
        'div',
        { class: 'row' },
        keyEl,
        originEl,
        connEl,
        statusEl,
        enfEl,
        shadowEl,
        h('span', { class: 'spacer' }),
        stop,
        again,
        editBtn,
        forget,
      ),
      meta,
      opts,
      basis,
      error,
      output,
    );

    function showError(message: string | null) {
      error.hidden = !message;
      error.textContent = message ?? '';
    }

    async function act(what: 'stop' | 'start' | 'forget') {
      const k = row.agent_key;
      showError(null);
      if (what === 'forget') {
        const ok = await ctx.confirm({
          title: `Forget ${visible(k)}?`,
          body: [
            'Friday stops this agent if it runs and no longer starts it.',
            'Its tasks and their work stay as they are.',
          ],
          confirmLabel: 'Forget the agent',
          danger: true,
        });
        if (!ok) return;
      }
      // Stopping an agent in the middle of a task ended its attempt without a word (2026-11-17):
      // asked first, with what it is working on. An idle agent stops as before, with no question.
      if (what === 'stop') {
        const busy = ctx.store
          .select('board')
          ?.tasks.find((t) => t.agent_key === k && (t.status === 'RUNNING' || t.status === 'ASSIGNED'));
        if (busy) {
          const ok = await ctx.confirm({
            title: `Stop ${visible(k)} while it is working?`,
            body: [
              `It is working on “${plain(busy.summary, 160)}”.`,
              'This try ends. The work so far is kept, and the task waits for a decision in “Waiting for you”: give it to another agent, or start it again.',
            ],
            confirmLabel: 'Stop the agent',
            cancelLabel: 'Let it work',
            danger: true,
          });
          if (!ok) return;
        }
      }
      const label =
        what === 'stop' ? 'Stop the agent' : what === 'start' ? 'Start the agent again' : 'Forget the agent';
      const call =
        what === 'stop'
          ? () => ctx.api.stopAgent(k)
          : what === 'start'
            ? () => ctx.api.startAgent(k)
            : () => ctx.api.forgetAgent(k);
      const r = await actWithError<unknown>(
        ctx,
        label,
        call,
        // A 409 names who holds the key: shown as the daemon wrote it.
        (e) =>
          showError(
            e.status === 409 ? plain(e.message, 1000) : `${e.code ? `${e.code}: ` : ''}${plain(e.message, 1000)}`,
          ),
        what === 'stop'
          ? `Stopping ${visible(k)}`
          : what === 'start'
            ? `Starting ${visible(k)}`
            : `Forgot ${visible(k)}`,
      );
      if (td.done) return;
      if (r !== undefined) {
        ctx.refresh();
        void loadProcesses();
      }
    }

    function update(next: AgentRow) {
      row = next;
      const p = row.process;
      const x = row.harness;
      const fridayRow = !!p || !!row.profile;
      keyEl.textContent = visible(row.agent_key || '—');
      const taskStatus = antigravityTaskStatus(x, ctx.store.select('board')?.control.paused ?? false);
      originEl.textContent =
        row.origin === 'attached'
          ? `${taskStatus ? 'opened in' : 'connected from'} ${attachedPlace(row.host)}`
          : 'started by Friday';
      const connected = isConnected(x);
      connEl.className = `badge badge-${taskStatus?.tone ?? (connected ? 'good' : 'muted')}`;
      connEl.textContent = taskStatus?.label ?? (connected ? 'connected' : 'not connected');
      connEl.title = taskStatus?.reason ?? '';
      // The process state belongs to what Friday started; a session attached in VS Code has none.
      const st = rowStatus(row);
      statusEl.hidden = !fridayRow;
      statusEl.className = `badge badge-${st.tone}`;
      statusEl.textContent = st.label;
      // The pod's words (Enforced, Reported, Watched, Unverified), the level in the tooltip: one
      // vocabulary on the canvas and in this drawer.
      const enf = x ? enforcementWords(x.enforcement_level, x.enforcement_status, x.enforcement_basis) : null;
      enfEl.hidden = !enf;
      enfEl.className = `badge badge-${enf?.tone ?? 'muted'}`;
      enfEl.textContent = enf?.label ?? '';
      enfEl.title = enf?.title ?? '';
      shadowEl.hidden = !(p?.shadow || x?.shadow);
      const parts = [
        HOST_LABEL[row.host] ?? plain(row.host, 40),
        x?.name && x.name !== (HOST_LABEL[row.host] ?? row.host) ? plain(x.name, 60) : '',
        x?.version ? plain(x.version, 40) : '',
        row.role ? `role ${plain(row.role, 32)}` : '',
        x ? (x.observed_model ? `model ${plain(x.observed_model, 80)}` : 'model not reported') : '',
        x && connected && !taskStatus ? humanize(x.status).toLowerCase() : '',
        p?.started_at ? `started ${timeAgo(p.started_at, ctx.now())}` : '',
        p?.ended_at ? `ended ${timeAgo(p.ended_at, ctx.now())}` : '',
        fridayRow
          ? row.profile
            ? row.profile.autostart
              ? 'starts with Friday'
              : 'started by hand'
            : 'not remembered'
          : '',
        p?.shadow || x?.shadow
          ? row.host === 'antigravity'
            ? 'another app is connected under this name, so this one cannot take tasks: connect Antigravity again (below) to give it its own name'
            : 'another session is connected under this name, so this one cannot take tasks'
          : '',
      ].filter(Boolean);
      meta.textContent = plain(parts.join(' · '), 600);
      // The process id and the exit code are in the tooltip: a person reads the line above.
      meta.title = [p?.pid ? `process ${p.pid}` : '', p && p.exit_code !== null ? `exit code ${p.exit_code}` : '']
        .filter(Boolean)
        .join(' · ');
      opts.textContent = plain(
        optionsText((p?.options ?? row.profile?.options) as Record<string, unknown> | undefined),
        300,
      );
      opts.hidden = !opts.textContent;
      basis.textContent = x?.enforcement_basis ? plain(x.enforcement_basis, 300) : '';
      basis.hidden = !basis.textContent;
      const live = isLive(p);
      // Only an agent Friday remembers has something to change.
      editBtn.hidden = !row.profile;
      stop.hidden = !live;
      stop.disabled = p?.status === 'stopping';
      again.hidden = live || !row.profile;
      forget.hidden = !row.profile;
      const lines = p?.log_tail ?? [];
      output.hidden = lines.length === 0;
      const textOut = lines.map((l) => plain(l, 2000)).join('\n');
      if (log.textContent !== textOut) log.textContent = textOut;
    }

    update(row);
    return { el, update };
  }

  function renderRows() {
    const rows = agentRows(view, ctx.store.select('board'));
    if (rows.length > 0 || view) {
      listState.hidden = rows.length > 0;
      listState.textContent = rows.length
        ? ''
        : 'No agent yet. Start one above, or connect Claude Code in VS Code or Antigravity below.';
    }
    const seen = new Set<string>();
    for (const row of rows) {
      seen.add(row.id);
      const existing = rowViews.get(row.id);
      if (existing) existing.update(row);
      else rowViews.set(row.id, rowView(row));
    }
    for (const [k, v] of rowViews) {
      if (!seen.has(k)) {
        v.el.remove();
        rowViews.delete(k);
      }
    }
    // Keep the order without re-creating rows (focus stays where it is).
    rows.forEach((row, i) => {
      const v = rowViews.get(row.id) as RowView;
      if (list.children[i] !== v.el) list.insertBefore(v.el, list.children[i] ?? null);
    });
  }

  async function loadProcesses() {
    if (polling) return;
    polling = true;
    try {
      const r = await ctx.api.agentProcesses();
      if (td.done) return;
      view = {
        processes: Array.isArray(r?.processes) ? r.processes : [],
        profiles: Array.isArray(r?.profiles) ? r.profiles : [],
      };
      renderRows();
    } catch (e) {
      if (td.done) return;
      // The sessions from the board still show; the error says what Friday could not read.
      const err = errorOf(e);
      renderRows();
      listState.hidden = false;
      listState.textContent = `Could not read the agents Friday started: ${err.code ? `${err.code} ` : ''}${plain(err.message, 300)}`;
    } finally {
      polling = false;
    }
  }

  // ---- Claude Code in VS Code
  const claudeBox = h('div', { class: 'pn-claude' });
  function renderClaude() {
    const st = claudeCodeStatus(ctx.store.select('board')?.harnesses ?? []);
    const b = st.harness
      ? enforcementWords(st.harness.enforcement_level, st.harness.enforcement_status, st.harness.enforcement_basis)
      : null;
    replace(
      claudeBox,
      h(
        'dl',
        { class: 'pn-kv' },
        h('dt', null, 'Configured'),
        h('dd', null, st.harness ? 'yes: it connected' : 'not seen yet (Set up previews it)'),
        h('dt', { title: 'Its MCP server reached Friday' }, 'Connected to Friday'),
        h('dd', null, st.connected ? 'yes' : 'no'),
        h('dt', { title: 'Its hooks report each tool call to Friday' }, 'Friday sees what it does'),
        h(
          'dd',
          null,
          st.hooksSeen ? 'yes' : st.harness ? 'not yet: it shows with the first thing the agent does' : 'no',
        ),
        h('dt', null, 'What Friday can stop'),
        h('dd', null, b ? badge(b.label, b.tone, b.title) : '—'),
      ),
      h(
        'div',
        { class: 'pn-actions pn-actions-start' },
        button([icon('gear', 14), 'Set up'], () => openModal(ctx, { kind: 'claude-setup' }), {
          class: 'btn btn-primary',
        }),
      ),
    );
  }

  // ---- Antigravity: two ways (2026-12-02). Friday starts it itself for its tasks, like Claude Code
  // and Codex; or its person opens it and connects it, and this card shows that session.
  const antigravityBox = h('div', { class: 'pn-antigravity' });
  function renderAntigravity() {
    const board = ctx.store.select('board');
    const st = antigravityStatus(board?.harnesses ?? []);
    const setup = board?.antigravity_setup;
    const taskStatus =
      antigravityTaskStatus(st.harness, board?.control.paused ?? false) ??
      (!setup
        ? null
        : setup.receipt === 'missing'
          ? {
              label: 'Missing receipt',
              tone: 'warn' as const,
              reason:
                setup.reason ??
                'Friday setup receipt (install.json) is missing or broken. Click Connect or restart Friday to repair it.',
            }
          : setup.configured
            ? {
                label: 'Pending registration',
                tone: 'muted' as const,
                reason:
                  setup.receipt === 'other_copy' && setup.reason
                    ? setup.reason
                    : 'Antigravity is configured in this project. Open it in Antigravity to register a live session.',
              }
            : null);
    const b = st.harness
      ? enforcementWords(st.harness.enforcement_level, st.harness.enforcement_status, st.harness.enforcement_basis)
      : null;
    replace(
      antigravityBox,
      h(
        'dl',
        { class: 'pn-kv' },
        h('dt', null, 'Configured'),
        h(
          'dd',
          null,
          st.harness
            ? st.connected
              ? 'yes: it connected'
              : 'Friday saw this session'
            : setup?.configured
              ? 'yes: project files written'
              : 'not seen yet (Connect previews it)',
        ),
        h('dt', { title: 'Its MCP server reached Friday' }, 'Connected to Friday'),
        h('dd', null, st.connected ? 'yes' : 'no'),
        taskStatus ? h('dt', null, 'Taking tasks') : null,
        taskStatus
          ? h(
              'dd',
              null,
              badge(taskStatus.label, taskStatus.tone),
              taskStatus.reason ? note(plain(taskStatus.reason, 600)) : null,
            )
          : null,
        h('dt', { title: 'Its hooks report each tool call to Friday' }, 'Friday sees what it does'),
        h(
          'dd',
          null,
          st.hooksSeen ? 'yes' : st.harness ? 'not yet: it shows with the first thing the agent does' : 'no',
        ),
        h('dt', null, 'What Friday can stop'),
        h('dd', null, b ? badge(b.label, b.tone, b.title) : '—'),
      ),
      h(
        'div',
        { class: 'pn-actions pn-actions-start' },
        button(
          [icon('play', 14), 'Let Friday start it'],
          () => openModal(ctx, { kind: 'start-agent', id: 'antigravity' }),
          {
            class: 'btn btn-primary',
          },
        ),
        button([icon('gear', 14), 'Connect'], () => openModal(ctx, { kind: 'antigravity-setup' }), {
          class: 'btn',
        }),
      ),
    );
  }

  // ---- Codex (2026-12-03): Friday starts it for its tasks; this card says what was found and
  // checks it on request, as the other two cards do. Its check was terminal-only.
  let codexHost: AgentHost | null = null;
  let codexChecking = false;
  const codexBox = h('div', { class: 'pn-codex' });
  const codexResult = h('div', { class: 'pn-codex-check', aria: { live: 'polite' } });
  function renderCodex() {
    const x = codexHost;
    const said = x?.found ? signInLine(x, 'Codex') : null;
    // A Codex its person opened and connected: shown as Antigravity's session is.
    const board = ctx.store.select('board');
    const own = codexAttachedStatus(board?.harnesses ?? []);
    const ownTask = antigravityTaskStatus(own.harness, board?.control.paused ?? false);
    const ownLevel = own.harness
      ? enforcementWords(own.harness.enforcement_level, own.harness.enforcement_status, own.harness.enforcement_basis)
      : null;
    replace(
      codexBox,
      h(
        'dl',
        { class: 'pn-kv' },
        h('dt', null, 'Found'),
        h(
          'dd',
          null,
          !x
            ? 'checking…'
            : x.found
              ? `yes${x.version ? `, ${plain(x.version, 60)}` : ''}`
              : plain(x.reason ?? 'not found', 300),
        ),
        x?.path ? h('dt', null, 'Where') : null,
        x?.path ? h('dd', null, pathText(x.path, 'pn-grow')) : null,
        said ? h('dt', null, 'Signed in') : null,
        said ? h('dd', null, said) : null,
        own.harness ? h('dt', { title: 'A Codex you opened on this project' }, 'Your own Codex') : null,
        own.harness
          ? h(
              'dd',
              null,
              `${visible(own.harness.requested_agent_key ?? 'Codex')}: ${own.connected ? 'connected' : 'seen, not connected'}`,
            )
          : null,
        ownTask ? h('dt', null, 'Taking tasks') : null,
        ownTask
          ? h('dd', null, badge(ownTask.label, ownTask.tone), ownTask.reason ? note(plain(ownTask.reason, 600)) : null)
          : null,
        own.harness
          ? h('dt', { title: 'Its hooks report each tool call to Friday' }, 'Friday sees what it does')
          : null,
        own.harness
          ? h(
              'dd',
              null,
              own.hooksSeen
                ? 'yes'
                : 'not yet: approve Friday’s hooks in Codex (/hooks); Friday gives it no task until then',
            )
          : null,
        own.harness ? h('dt', null, 'What Friday can stop') : null,
        own.harness ? h('dd', null, ownLevel ? badge(ownLevel.label, ownLevel.tone, ownLevel.title) : '—') : null,
      ),
      h(
        'div',
        { class: 'pn-actions pn-actions-start' },
        button([icon('play', 14), 'Start Codex'], () => openModal(ctx, { kind: 'start-agent', id: 'codex' }), {
          class: 'btn btn-primary',
          disabled: !!x && !x.found,
        }),
        button([icon('gear', 14), 'Connect a Codex you open'], () => openModal(ctx, { kind: 'codex-connect' }), {
          class: 'btn',
        }),
        button([icon('rework', 14), codexChecking ? 'Checking…' : 'Check Codex'], () => void checkCodex(), {
          class: 'btn',
          disabled: codexChecking,
        }),
      ),
      codexResult,
    );
  }
  async function checkCodex() {
    if (codexChecking) return;
    codexChecking = true;
    renderCodex();
    const r = await actWithError(
      ctx,
      'Check Codex',
      () => ctx.api.codexCheck(),
      () => undefined,
    );
    codexChecking = false;
    if (td.done) return;
    if (r) {
      const said = r.sign_in
        ? signInLine(
            {
              ...(codexHost ?? {
                host: 'codex',
                found: true,
                version: null,
                supported: true,
                path: null,
                reason: null,
              }),
              sign_in: r.sign_in as AgentHost['sign_in'],
            },
            'Codex',
          )
        : null;
      replace(codexResult, setupChecksView(r.doctor, 'Codex', 'configuration'), said ? note(said) : null);
    }
    renderCodex();
  }

  // ---- the drawer
  const claudeSection = h(
    'section',
    { class: 'pn-section pn-card' },
    h('h3', { class: 'section-title' }, 'Claude Code in VS Code'),
    note(
      'Claude Code running in your editor works through Friday once it is connected: it takes its tasks from Friday, and Friday sees and checks what it does.',
    ),
    claudeBox,
  );
  const antigravitySection = h(
    'section',
    { class: 'pn-section pn-card' },
    h('h3', { class: 'section-title' }, 'Antigravity'),
    note(`Antigravity works through Friday once it is connected (experimental). ${ANTIGRAVITY_ATTACH_NOTE}`),
    antigravityBox,
  );

  const el = panel(
    'pn-agents-drawer',
    h(
      'div',
      { class: 'pn-actions pn-actions-start' },
      button([icon('plus', 14), 'Start agent'], () => openModal(ctx, { kind: 'start-agent' }), {
        class: 'btn btn-primary',
      }),
    ),
    // What keeps a host out of work now (not signed in, a limit), with the way back.
    hostBlocksNotice(ctx, td),
    hostsSection,
    h('section', { class: 'pn-section' }, h('h3', { class: 'section-title' }, 'Agents'), listState, list),
    claudeSection,
    h(
      'section',
      { class: 'pn-section pn-card' },
      h('h3', { class: 'section-title' }, 'Codex'),
      note(
        'Friday starts Codex for its tasks, signed in as Codex already is on this computer: that needs nothing in the project. Or you work in Codex yourself (the VS Code extension, the app, a terminal) and connect it, so Friday gives it tasks and checks what it does. Check Codex here when it does not start.',
      ),
      codexBox,
    ),
    antigravitySection,
  );

  renderRows();
  renderClaude();
  renderCodex();
  renderAntigravity();
  td.add(
    ctx.store.subscribe('board', () => {
      renderRows();
      renderClaude();
      renderCodex();
      renderAntigravity();
    }),
  );
  void loadHosts();
  void loadProcesses();
  const timer = setInterval(() => void loadProcesses(), PROCESS_POLL_MS);
  td.add(() => clearInterval(timer));

  const card = request.tab === 'claude' ? claudeSection : request.tab === 'antigravity' ? antigravitySection : null;
  if (card) {
    queueMicrotask(() => {
      if (!td.done && typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'start' });
    });
  }

  return {
    title: 'Agents',
    el,
    destroy() {
      td.run();
      for (const v of rowViews.values()) v.el.remove();
      rowViews.clear();
      el.remove();
    },
  };
}

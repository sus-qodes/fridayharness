import type { AgentProcess, AgentProfile, AntigravityReadiness } from '@friday/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enforcementWords } from '../model/status.js';
import { ApiError } from '../platform/transport.js';
import { openDrawer } from '../shell/context.js';
import { makeContext } from '../test/context.js';
import { makeAgent, makeHarness, makeSnapshot, makeTask } from '../test/fixtures.js';
import {
  agentNames,
  agentRows,
  agentsDrawer,
  antigravityStatus,
  attachedPlace,
  claudeCodeStatus,
  isConnected,
  PROCESS_POLL_MS,
  rowStatus,
} from './agents-panel.js';
import { BIDI, buttonBy, HOSTILE, LONG } from './test-support.js';

function proc(over: Partial<AgentProcess> = {}): AgentProcess {
  return {
    agent_key: 'claude-1',
    host: 'claude-code',
    role: 'developer',
    pid: 4242,
    status: 'running',
    started_at: '2026-10-17T09:59:00.000Z',
    ended_at: null,
    exit_code: null,
    options: { max_budget_usd: 1 },
    log_tail: [],
    shadow: false,
    ...over,
  };
}

function profile(over: Partial<AgentProfile> = {}): AgentProfile {
  return {
    agent_key: 'claude-1',
    host: 'claude-code',
    role: 'developer',
    options: {},
    autostart: true,
    updated_at: 'x',
    ...over,
  };
}

const FOUND = {
  hosts: [
    { host: 'claude-code', found: true, version: '2.1.301', supported: true, path: 'C:/bin/claude.exe', reason: null },
    { host: 'codex', found: false, version: null, supported: false, path: null, reason: 'not on PATH' },
  ],
};

const quiet = { 'GET /agent-hosts': FOUND };

function rows(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll('.pn-agent-row'));
}

/** The buttons of a row that are shown (not hidden). */
function shownButtons(row: HTMLElement): string[] {
  return Array.from(row.querySelectorAll('button'))
    .filter((b) => !b.hidden)
    .map((b) => b.textContent ?? '');
}

/** The badges of a row that are shown (a hidden one still has its text). */
function shownBadges(row: HTMLElement): string[] {
  return Array.from(row.querySelectorAll('.row > .badge'))
    .filter((b) => !(b as HTMLElement).hidden)
    .map((b) => b.textContent ?? '');
}

describe('agents helpers', () => {
  it('joins processes and profiles by key', () => {
    const rows = agentRows({
      processes: [proc({ agent_key: 'b' }), proc({ agent_key: 'c' })],
      profiles: [profile({ agent_key: 'a' }), profile({ agent_key: 'b' })],
    });
    expect(rows.map((r) => [r.agent_key, !!r.process, !!r.profile, r.origin])).toEqual([
      ['a', false, true, 'friday'],
      ['b', true, true, 'friday'],
      ['c', true, false, 'friday'],
    ]);
    expect(agentRows(null)).toEqual([]);
  });

  it('joins the board’s sessions into the same rows: a spawned one by its key, an attached one as its own row', () => {
    const spawned = makeHarness({ harness_id: 'hh01', requested_agent_key: 'claude-1' });
    const attached = makeHarness({
      harness_id: 'hh02',
      attach_mode: 'attach',
      requested_agent_key: 'claude-2',
      enforcement_status: 'enforcing',
    });
    const nameless = makeHarness({ harness_id: 'hh03', attach_mode: 'attach', requested_agent_key: null });
    const board = {
      agents: [makeAgent({ agent_key: 'claude-2', harness_id: 'hh02', role: 'reviewer' })],
      harnesses: [spawned, attached, nameless],
    };
    const r = agentRows({ processes: [proc()], profiles: [profile()] }, board);
    expect(r.map((x) => [x.id, x.agent_key, x.origin, !!x.process, x.harness?.harness_id ?? null, x.role])).toEqual([
      ['claude-1', 'claude-1', 'friday', true, 'hh01', 'developer'],
      ['claude-2', 'claude-2', 'attached', false, 'hh02', 'reviewer'],
      ['harness:hh03', '', 'attached', false, 'hh03', ''],
    ]);
    // Two sessions with one key: the connected one speaks for the row.
    const gone = makeHarness({ harness_id: 'old', status: 'DISCONNECTED' });
    const live = makeHarness({ harness_id: 'new', status: 'BUSY' });
    expect(agentRows(null, { agents: [], harnesses: [gone, live] })[0]?.harness?.harness_id).toBe('new');
    expect(agentRows(null, { agents: [], harnesses: [live, gone] })[0]?.harness?.harness_id).toBe('new');
    expect(isConnected(gone)).toBe(false);
    expect(isConnected(live)).toBe(true);
    expect(isConnected(makeHarness({ status: 'TERMINATED' }))).toBe(false);
  });

  it('labels the process state', () => {
    const row = (p: AgentProcess | null) => ({ process: p });
    expect(rowStatus(row(null))).toEqual({ label: 'Not running', tone: 'muted' });
    expect(rowStatus(row(proc()))).toEqual({ label: 'Running', tone: 'good' });
    expect(rowStatus(row(proc({ status: 'exited', exit_code: 0 })))).toEqual({ label: 'Exited', tone: 'muted' });
    expect(rowStatus(row(proc({ status: 'exited', exit_code: 3 })))).toEqual({
      label: 'Exited (code 3)',
      tone: 'danger',
    });
  });

  it('names each agent by its product, and numbers a second one of the same product', () => {
    const names = agentNames([
      { id: 'claude-1', host: 'claude-code' },
      { id: 'claude-2', host: 'claude-code' },
      { id: 'codex-1', host: 'codex' },
      { id: 'harness:hh03', host: 'antigravity' },
      { id: 'x', host: 'cursor' },
    ]);
    expect([...names]).toEqual([
      ['claude-1', 'Claude Code'],
      ['claude-2', 'Claude Code 2'],
      ['codex-1', 'Codex'],
      ['harness:hh03', 'Antigravity'],
      ['x', 'cursor'],
    ]);
  });

  it('reads the Claude Code in VS Code status from the harnesses', () => {
    expect(claudeCodeStatus([makeHarness()])).toMatchObject({ connected: false, harness: null });
    const attached = makeHarness({ attach_mode: 'attach', enforcement_status: 'enforcing' });
    expect(claudeCodeStatus([attached])).toMatchObject({ connected: true, hooksSeen: true });
    expect(
      claudeCodeStatus([
        makeHarness({ attach_mode: 'attach', enforcement_status: 'observed', enforcement_level: 'L0' }),
      ]),
    ).toMatchObject({
      connected: true,
      hooksSeen: false,
    });
  });

  it('reads the Antigravity status from its own attached sessions only', () => {
    const claude = makeHarness({ attach_mode: 'attach', enforcement_status: 'enforcing' });
    expect(antigravityStatus([claude])).toMatchObject({ connected: false, harness: null });
    const ag = makeHarness({ vendor: 'antigravity', attach_mode: 'attach', enforcement_status: 'unverified' });
    expect(antigravityStatus([claude, ag])).toMatchObject({ connected: true, hooksSeen: true, harness: ag });
    expect(claudeCodeStatus([ag])).toMatchObject({ connected: false, harness: null });
    // A session Friday started is not the one its person opened, which this card shows.
    expect(antigravityStatus([makeHarness({ vendor: 'antigravity' })]).harness).toBeNull();
    expect(attachedPlace('antigravity')).toBe('Antigravity');
    expect(attachedPlace('claude-code')).toBe('VS Code');
  });
});

describe('agents drawer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads the processes every 3 s while open and stops when closed', async () => {
    const ctx = makeContext({
      answers: { ...quiet, 'GET /agent-processes': { processes: [proc()], profiles: [profile()] } },
    });
    const d = agentsDrawer(ctx, { kind: 'agents' });
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.transport.to('GET', '/agent-processes')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(PROCESS_POLL_MS);
    expect(ctx.transport.to('GET', '/agent-processes')).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(PROCESS_POLL_MS);
    expect(ctx.transport.to('GET', '/agent-processes')).toHaveLength(3);
    d.destroy();
    await vi.advanceTimersByTimeAsync(PROCESS_POLL_MS * 3);
    expect(ctx.transport.to('GET', '/agent-processes')).toHaveLength(3);
  });

  it('keeps a row (and its focus) across refreshes and board changes', async () => {
    const ctx = makeContext({
      answers: { ...quiet, 'GET /agent-processes': { processes: [proc()], profiles: [profile()] } },
    });
    const d = agentsDrawer(ctx, { kind: 'agents' });
    document.body.append(d.el);
    await vi.advanceTimersByTimeAsync(0);
    const stop = buttonBy(d.el, 'Stop');
    stop.focus();
    await vi.advanceTimersByTimeAsync(PROCESS_POLL_MS);
    ctx.board(makeSnapshot({ harnesses: [makeHarness()] }));
    expect(buttonBy(d.el, 'Stop')).toBe(stop);
    expect(document.activeElement).toBe(stop);
    expect(rows(d.el)).toHaveLength(1);
    d.destroy();
  });

  it('stops, starts again and forgets (after a confirmation)', async () => {
    let view = { processes: [proc()], profiles: [profile()] };
    const ctx = makeContext({
      answers: {
        ...quiet,
        'GET /agent-processes': () => view,
        'POST /agent-processes/claude-1/stop': () => {
          view = {
            processes: [proc({ status: 'exited', exit_code: 0, ended_at: '2026-10-17T10:00:00.000Z' })],
            profiles: [profile()],
          };
          return { process: view.processes[0] };
        },
        'POST /agent-processes/claude-1/start': { process: proc() },
        'POST /agent-processes/claude-1/forget': { ok: true },
      },
    });
    const d = agentsDrawer(ctx, { kind: 'agents' });
    await vi.advanceTimersByTimeAsync(0);
    expect(buttonBy(d.el, 'Start again').hidden).toBe(true);
    buttonBy(d.el, 'Stop').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.transport.to('POST', '/agent-processes/claude-1/stop')).toHaveLength(1);
    expect(d.el.textContent).toContain('Exited');
    expect(buttonBy(d.el, 'Stop').hidden).toBe(true);
    buttonBy(d.el, 'Start again').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.transport.to('POST', '/agent-processes/claude-1/start')).toHaveLength(1);
    ctx.confirmAnswer = false;
    buttonBy(d.el, 'Remove').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.confirms[0]?.danger).toBe(true);
    expect(ctx.confirms[0]?.title).toBe('Remove Claude Code?');
    expect(ctx.confirms[0]?.confirmLabel).toBe('Remove agent');
    expect(ctx.transport.to('POST', '/agent-processes/claude-1/forget')).toHaveLength(0);
    ctx.confirmAnswer = true;
    buttonBy(d.el, 'Remove').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.transport.to('POST', '/agent-processes/claude-1/forget')).toHaveLength(1);
    d.destroy();
  });

  it('asks before stopping an agent in the middle of a task, and says what it is working on (2026-11-17)', async () => {
    const ctx = makeContext({
      snapshot: makeSnapshot({
        tasks: [makeTask({ status: 'RUNNING', agent_key: 'claude-1', summary: 'Add discount codes' })],
      }),
      answers: {
        ...quiet,
        'GET /agent-processes': { processes: [proc()], profiles: [profile()] },
        'POST /agent-processes/claude-1/stop': { process: proc({ status: 'stopping' }) },
      },
    });
    const d = agentsDrawer(ctx, { kind: 'agents' });
    await vi.advanceTimersByTimeAsync(0);
    ctx.confirmAnswer = false;
    buttonBy(d.el, 'Stop').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.confirms.at(-1)?.title).toBe('Stop Claude Code while it’s running?');
    expect([ctx.confirms.at(-1)?.body].flat().join(' ')).toContain('It’s working on “Add discount codes”.');
    expect(ctx.confirms.at(-1)?.cancelLabel).toBe('Keep running');
    expect(ctx.transport.to('POST', '/agent-processes/claude-1/stop')).toHaveLength(0);
    ctx.confirmAnswer = true;
    buttonBy(d.el, 'Stop').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.transport.to('POST', '/agent-processes/claude-1/stop')).toHaveLength(1);
    d.destroy();
  });

  it('shows a 409 as the daemon wrote it', async () => {
    const message = 'claude-1 is held by a live harness: Claude Code in VS Code (harness_hh01)';
    const ctx = makeContext({
      answers: {
        ...quiet,
        'GET /agent-processes': { processes: [], profiles: [profile()] },
        'POST /agent-processes/claude-1/start': () => {
          throw new ApiError(409, 'COS-2002', 'conflict', message);
        },
      },
    });
    const d = agentsDrawer(ctx, { kind: 'agents' });
    await vi.advanceTimersByTimeAsync(0);
    buttonBy(d.el, 'Start again').click();
    await vi.advanceTimersByTimeAsync(0);
    const err = d.el.querySelector('.pn-agent-row .field-error') as HTMLElement;
    expect(err.hidden).toBe(false);
    expect(err.textContent).toBe(message);
    d.destroy();
  });

  it('shows one list: an agent Friday started and one attached in VS Code, each with the controls that apply', async () => {
    const spawned = makeHarness({ harness_id: 'hh01', requested_agent_key: 'claude-1', status: 'BUSY' });
    const attached = makeHarness({
      harness_id: 'hh02',
      attach_mode: 'attach',
      requested_agent_key: 'claude-2',
      enforcement_status: 'enforcing',
      observed_model: 'claude-sonnet-5',
      enforcement_basis: 'Friday hooks from this session',
    });
    const ctx = makeContext({
      snapshot: makeSnapshot({
        agents: [makeAgent({ agent_key: 'claude-2', harness_id: 'hh02', role: 'reviewer' })],
        harnesses: [spawned, attached],
      }),
      answers: {
        ...quiet,
        'GET /agent-processes': {
          processes: [proc({ log_tail: ['hello'] })],
          profiles: [profile(), profile({ agent_key: 'codex-1', host: 'codex', autostart: false })],
        },
      },
    });
    const d = agentsDrawer(ctx, { kind: 'agents' });
    await vi.advanceTimersByTimeAsync(0);
    // One list, in key order; the old "Agents Friday started" and "Connected now" are gone.
    expect(d.el.textContent).not.toContain('Agents Friday started');
    expect(d.el.textContent).not.toContain('Connected now');
    expect(d.el.textContent).not.toContain('Routing pins');
    const [first, second, third] = rows(d.el) as [HTMLElement, HTMLElement, HTMLElement];
    expect(rows(d.el)).toHaveLength(3);
    // Friday started claude-1; its session is connected and busy; it runs; Stop and Output apply.
    // It goes by its product's name; the key is for whoever looks for it, in the tooltip.
    expect(first.querySelector('.pn-agent-key')?.textContent).toBe('Claude Code');
    expect(first.querySelector('.pn-agent-key')?.getAttribute('title')).toBe('Agent key: claude-1');
    expect(first.textContent).not.toContain('claude-1');
    expect(first.textContent).toContain('Started by Friday');
    // The pod's words, not the level codes: the same session reads the same one click apart.
    expect(shownBadges(first)).toEqual(['Connected', 'Running', 'Monitoring only']);
    expect(first.textContent).not.toContain('L1 reported');
    expect(first.querySelector('.badge-info')?.getAttribute('title')).toBe(enforcementWords('L1', 'reported').title);
    expect(first.textContent).toContain('busy');
    expect(first.textContent).toContain('model claude-haiku-5-5');
    // The process id is for whoever looks for it: the tooltip of the line, not the line.
    expect(first.textContent).not.toContain('4242');
    expect([...first.querySelectorAll<HTMLElement>('[title]')].some((e) => e.title.includes('Process 4242'))).toBe(
      true,
    );
    expect(first.textContent).toContain('starts with Friday');
    // The limit in words, and Edit beside the process controls for an agent Friday remembers.
    expect(first.textContent).toContain('Stops an attempt at $1');
    expect(first.textContent).not.toContain('max budget usd');
    expect(shownButtons(first)).toEqual(['Stop', 'Edit', 'Remove']);
    expect((first.querySelector('.pn-output') as HTMLElement).hidden).toBe(false);
    // The person attached claude-2 in VS Code: connected, enforcement and model shown, no process
    // state and none of Friday's process controls.
    expect(second.querySelector('.pn-agent-key')?.textContent).toBe('Claude Code 2');
    expect(second.querySelector('.pn-agent-key')?.getAttribute('title')).toBe('Agent key: claude-2');
    expect(second.textContent).toContain('Connected from VS Code');
    expect(shownBadges(second)).toEqual(['Connected', 'Permissions enforced']);
    expect(second.textContent).not.toContain('L1 enforcing');
    expect(second.textContent).toContain('role reviewer');
    expect(second.textContent).toContain('model claude-sonnet-5');
    expect(second.textContent).toContain('Friday hooks from this session');
    expect(second.textContent).not.toContain('not saved');
    expect(shownButtons(second)).toEqual([]);
    expect((second.querySelector('.pn-output') as HTMLElement).hidden).toBe(true);
    // A remembered agent that is not running and not connected: Start again and Remove.
    expect(third.querySelector('.pn-agent-key')?.textContent).toBe('Codex');
    expect(third.textContent).toContain('Started by Friday');
    expect(shownBadges(third)).toEqual(['Not connected', 'Not running']);
    expect(third.textContent).toContain('started manually');
    expect(shownButtons(third)).toEqual(['Start again', 'Edit', 'Remove']);
    // Start agent above the list, the Claude Code card below it.
    const order = Array.from(d.el.querySelectorAll('.section-title, .pn-actions .btn-primary')).map(
      (x) => x.textContent,
    );
    expect(order.indexOf('Start agent')).toBeLessThan(order.indexOf('Agents'));
    expect(order.indexOf('Agents')).toBeLessThan(order.indexOf('Claude Code in VS Code'));
    // The attached session leaves the board: its row goes, the others stay.
    ctx.board(makeSnapshot({ harnesses: [spawned] }));
    expect(rows(d.el).map((r) => r.querySelector('.pn-agent-key')?.textContent)).toEqual(['Claude Code', 'Codex']);
    d.destroy();
  });

  it('shows the installed hosts only when none is found, or when the check failed', async () => {
    const some = agentsDrawer(makeContext({ answers: { ...quiet, 'GET /agent-processes': {} } }), { kind: 'agents' });
    expect((some.el.querySelector('#pn-hosts') as HTMLElement).hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect((some.el.querySelector('#pn-hosts') as HTMLElement).hidden).toBe(true);
    some.destroy();

    const ctx = makeContext({
      answers: {
        'GET /agent-hosts': {
          hosts: [
            { host: 'claude-code', found: false, version: null, supported: false, path: null, reason: 'not on PATH' },
            { host: 'codex', found: false, version: null, supported: false, path: `C:/${BIDI}`, reason: HOSTILE },
          ],
        },
        'GET /agent-processes': {},
      },
    });
    const none = agentsDrawer(ctx, { kind: 'agents' });
    await vi.advanceTimersByTimeAsync(0);
    const hosts = none.el.querySelector('#pn-hosts') as HTMLElement;
    expect(hosts.hidden).toBe(false);
    expect(hosts.textContent).toContain('Installed agents');
    expect(hosts.textContent).toContain('not on PATH');
    expect(hosts.textContent).toContain(HOSTILE);
    expect(hosts.textContent).toContain('⟨U+202E⟩');
    expect(hosts.querySelector('img')).toBeNull();
    buttonBy(hosts, 'Refresh').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.transport.calls.filter((c) => c.path.includes('/agent-hosts?refresh=true'))).toHaveLength(1);
    none.destroy();

    const failing = agentsDrawer(
      makeContext({
        answers: {
          'GET /agent-hosts': () => {
            throw new Error('offline');
          },
          'GET /agent-processes': {},
        },
      }),
      { kind: 'agents' },
    );
    await vi.advanceTimersByTimeAsync(0);
    expect((failing.el.querySelector('#pn-hosts') as HTMLElement).hidden).toBe(false);
    expect(failing.el.textContent).toContain('Couldn’t check which agents are installed. Offline.');
    failing.destroy();
  });

  it('shows sessions and output with hostile text as text', async () => {
    const ctx = makeContext({
      snapshot: makeSnapshot({
        harnesses: [
          makeHarness({
            name: HOSTILE,
            observed_model: HOSTILE,
            requested_agent_key: BIDI,
            shadow: true,
            enforcement_basis: LONG,
          }),
        ],
      }),
      answers: {
        ...quiet,
        'GET /agent-processes': {
          processes: [proc({ log_tail: [`\u001b[31m${HOSTILE}\u001b[0m`, LONG] })],
          profiles: [],
        },
      },
    });
    const d = agentsDrawer(ctx, { kind: 'agents' });
    await vi.advanceTimersByTimeAsync(0);
    expect(d.el.querySelector('img')).toBeNull();
    const text = d.el.textContent ?? '';
    expect(text).toContain(HOSTILE);
    expect(text).not.toContain('\u202E');
    expect(text).not.toContain('\u001b');
    // The shadow session's row shows its badge; the process row, whose session is none, hides it.
    const [processRow, shadowRow] = rows(d.el) as [HTMLElement, HTMLElement];
    // Its key is in the tooltip of its name, with the hidden character as a visible mark.
    const keyTitle = shadowRow.querySelector('.pn-agent-key')?.getAttribute('title') ?? '';
    expect(keyTitle).toContain('⟨U+202E⟩');
    expect(keyTitle).not.toContain('\u202E');
    expect(shownBadges(shadowRow)).toContain('Duplicate name');
    expect(shownBadges(processRow)).not.toContain('Duplicate name');
    expect(shadowRow.textContent).toContain(
      'another session is connected under this name, so this one can’t take tasks',
    );
    // Log lines are shortened (cleanText + truncate), never cut mid-character.
    const log = d.el.querySelector('.pn-log')?.textContent ?? '';
    expect(log).toContain(`${'L'.repeat(1999)}…`);
    expect(log).not.toContain(LONG);
    d.destroy();
  });

  it('still shows the connected sessions when the processes could not be read', async () => {
    const ctx = makeContext({
      snapshot: makeSnapshot({ harnesses: [makeHarness({ attach_mode: 'attach' })] }),
      answers: {
        ...quiet,
        'GET /agent-processes': () => {
          throw new Error('offline');
        },
      },
    });
    const d = agentsDrawer(ctx, { kind: 'agents' });
    await vi.advanceTimersByTimeAsync(0);
    expect(rows(d.el)).toHaveLength(1);
    expect(d.el.textContent).toContain('Couldn’t load the agents Friday started. Offline.');
    d.destroy();
  });

  it('opens Start agent and the Claude Code setup', async () => {
    const ctx = makeContext({ answers: { ...quiet, 'GET /agent-processes': { processes: [], profiles: [] } } });
    const d = agentsDrawer(ctx, { kind: 'agents' });
    buttonBy(d.el, 'Start agent').click();
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'start-agent' });
    buttonBy(d.el, 'Set up').click();
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'claude-setup' });
    await vi.advanceTimersByTimeAsync(0);
    expect(d.el.textContent).toContain('No agents yet');
    ctx.board(makeSnapshot({ harnesses: [makeHarness({ attach_mode: 'attach', enforcement_status: 'enforcing' })] }));
    expect(d.el.querySelector('.pn-claude')?.textContent).toContain('Permissions enforced');
    expect(d.el.querySelector('.pn-claude')?.textContent).not.toContain('L1 enforcing');
    expect(d.el.querySelector('.pn-claude .badge')?.getAttribute('title')).toContain('(level L1, enforcing');
    expect(d.el.textContent).not.toContain('No agents yet');
    d.destroy();
  });

  it('opens a remembered agent for editing, and says its limit in words', async () => {
    const ctx = makeContext({
      answers: {
        ...quiet,
        'GET /agent-processes': {
          // What runs has its own options (decided at its start); the remembered ones are the profile's.
          processes: [proc({ options: { max_budget_usd: null } })],
          profiles: [profile()],
        },
      },
    });
    openDrawer(ctx, { kind: 'agents' });
    const d = agentsDrawer(ctx, { kind: 'agents' });
    await vi.advanceTimersByTimeAsync(0);
    const row = rows(d.el)[0] as HTMLElement;
    expect(row.textContent).toContain('No spending limit per attempt');
    expect(row.textContent).not.toContain('null');
    buttonBy(row, 'Edit').click();
    // The drawer closes first: a dialog over a drawer leaves the drawer without input.
    expect(ctx.store.select('ui').drawer).toBeNull();
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'edit-agent', id: 'claude-1' });
    d.destroy();
  });

  it('shows Codex on its own card, starts it, and checks it on request (2026-12-03)', async () => {
    const ctx = makeContext({
      answers: {
        'GET /agent-hosts': {
          hosts: [
            {
              host: 'codex',
              found: true,
              version: '0.173.0',
              supported: true,
              path: 'C:/Users/me/AppData/Local/Programs/OpenAI/Codex/bin/codex.exe',
              reason: null,
              sign_in: 'subscription',
            },
          ],
        },
        'GET /agent-processes': { processes: [], profiles: [] },
        'GET /agent-setup/codex': {
          doctor: {
            achieved: 'L2',
            checks: [
              { id: 'codex', status: 'ok', message: 'codex.exe (0.173.0)' },
              {
                id: 'codex.sandbox',
                status: 'warn',
                message: 'the elevated sandbox needs an administrator',
                fix: 'use Unelevated',
              },
            ],
          },
          sign_in: 'subscription',
        },
      },
    });
    const d = agentsDrawer(ctx, { kind: 'agents' });
    await vi.advanceTimersByTimeAsync(0);
    const card = d.el.querySelector('.pn-codex')?.closest('section') as HTMLElement;
    expect(card.textContent).toContain('Friday starts Codex for its tasks');
    expect(card.textContent).toContain('Yes, 0.173.0');
    expect(card.textContent).toContain('Signed in with a subscription');
    buttonBy(card, 'Check Codex').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.transport.to('GET', '/agent-setup/codex')).toHaveLength(1);
    expect(card.textContent).toContain('the elevated sandbox needs an administrator');
    buttonBy(card, 'Start Codex').click();
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'start-agent', id: 'codex' });
    // A Codex its person opens is connected from the same card (2026-12-03).
    buttonBy(card, 'Connect your Codex').click();
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'codex-connect' });
    d.destroy();
  });

  it('starts Antigravity or connects it from its own card', async () => {
    const ctx = makeContext({ answers: { ...quiet, 'GET /agent-processes': { processes: [], profiles: [] } } });
    const d = agentsDrawer(ctx, { kind: 'agents', tab: 'antigravity' });
    const card = d.el.querySelector('.pn-antigravity')?.closest('section');
    expect(card?.textContent).toContain('Friday can start Antigravity itself for its tasks (Start Antigravity)');
    expect(card?.textContent).toContain('you can open Antigravity yourself and type /friday for each task (Connect)');
    expect([...(card?.querySelectorAll('button') ?? [])].map((b) => b.textContent)).toEqual([
      'Start Antigravity',
      'Connect',
    ]);
    buttonBy(card as HTMLElement, 'Start Antigravity').click();
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'start-agent', id: 'antigravity' });
    buttonBy(card as HTMLElement, 'Connect').click();
    expect(ctx.store.select('ui').modal).toEqual({ kind: 'antigravity-setup' });
    await vi.advanceTimersByTimeAsync(0);
    const ag = makeHarness({ vendor: 'antigravity', attach_mode: 'attach', enforcement_status: 'unverified' });
    ctx.board(
      makeSnapshot({
        harnesses: [
          { ...ag, antigravity_readiness: { code: 'tools_missing', reason: 'Reload the Friday MCP server.' } },
        ],
      }),
    );
    expect(card?.textContent).toContain('Waiting for Friday tools');
    expect(card?.textContent).toContain('Reload the Friday MCP server.');
    expect(shownBadges(rows(d.el)[0] as HTMLElement)).toContain('Waiting for Friday tools');

    ctx.board(makeSnapshot({ harnesses: [{ ...ag, antigravity_readiness: { code: 'ready' } }] }));
    expect(d.el.querySelector('.pn-antigravity')?.textContent).toContain('Yes, it connected');
    expect(shownBadges(rows(d.el)[0] as HTMLElement)).toContain('Ready for tasks');
    // The Claude Code card is another host's: an Antigravity session does not show there.
    expect(d.el.querySelector('.pn-claude')?.textContent).toContain('Not seen yet');
    expect(rows(d.el)).toHaveLength(1);
    expect(rows(d.el)[0]?.textContent).toContain('Opened in Antigravity');
    // Friday did not start it, so the row offers no Stop, Start again or Forget.
    expect(shownButtons(rows(d.el)[0] as HTMLElement)).toEqual([]);
    d.destroy();
  });

  it('surfaces missing_receipt, pending_registration, tools_missing, stale_session, and policy_blocked distinctly', () => {
    const ctx = makeContext({ answers: { ...quiet, 'GET /agent-processes': { processes: [], profiles: [] } } });
    const d = agentsDrawer(ctx, { kind: 'agents', tab: 'antigravity' });
    const card = d.el.querySelector('.pn-antigravity')?.closest('section') as HTMLElement;

    ctx.board(
      makeSnapshot({
        antigravity_setup: { configured: true, receipt: 'missing', reason: 'install.json missing in state dir' },
      }),
    );
    expect(card.textContent).toContain('Setup record missing');
    expect(card.textContent).toContain('install.json missing in state dir');

    ctx.board(
      makeSnapshot({
        antigravity_setup: { configured: true, receipt: 'ok', reason: null },
      }),
    );
    expect(card.textContent).toContain('Pending registration');

    const ag = makeHarness({ vendor: 'antigravity', attach_mode: 'attach', enforcement_status: 'unverified' });
    const cases: Array<[AntigravityReadiness, string]> = [
      [{ code: 'missing_receipt', reason: 'No install.json found.' }, 'Setup record missing'],
      [{ code: 'pending_registration', reason: 'Completing registration.' }, 'Pending registration'],
      [{ code: 'tools_missing', reason: 'Reload the MCP server.' }, 'Waiting for Friday tools'],
      [{ code: 'stale_session', reason: 'Stopped sending heartbeats.' }, 'Stale session'],
      [{ code: 'policy_blocked', reason: 'L1 enforcement required.' }, 'Blocked by project permissions'],
    ];
    for (const [readiness, expectedLabel] of cases) {
      ctx.board(makeSnapshot({ harnesses: [{ ...ag, antigravity_readiness: readiness }] }));
      expect(card.textContent).toContain(expectedLabel);
      expect(shownBadges(rows(d.el)[0] as HTMLElement)).toContain(expectedLabel);
      expect(rows(d.el)[0]?.textContent).toContain('Opened in Antigravity');
    }
    d.destroy();
  });

  it('sends an old request for the pins to Settings → Routing, where they live now', () => {
    for (const tab of ['pins', 'routing']) {
      const ctx = makeContext({ answers: { ...quiet, 'GET /agent-processes': {} } });
      const d = agentsDrawer(ctx, { kind: 'agents', tab });
      expect(ctx.store.select('ui')).toMatchObject({ activeView: 'settings', settingsTab: 'routing', drawer: null });
      expect(d.el.textContent).not.toContain('Routing pins');
      expect(() => buttonBy(d.el, /^Pin$/)).toThrow();
      d.destroy();
    }
    const ctx = makeContext({ answers: { ...quiet, 'GET /agent-processes': {} } });
    const d = agentsDrawer(ctx, { kind: 'agents', tab: 'claude' });
    expect(ctx.store.select('ui').drawer).toBeNull();
    d.destroy();
  });
});

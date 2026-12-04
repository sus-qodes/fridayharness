import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TauriCore } from '../platform/tauri-transport.js';
import { desktopHome } from './home.js';

const checks = {
  friday_found: true,
  node_version: 'v24.1.0',
  node_supported: true,
  git_version: 'git version 2.51.0',
  storage_writable: true,
  storage_free_bytes: 10 * 1024 ** 3,
};
const recent = { root: 'D:/projects/shop', name: 'Shop', current: false, running: false, missing: false };
const codex = { id: 'codex', label: 'Codex', status: 'ready', detail: 'Can plan.' };
const claude = { id: 'claude-code', label: 'Claude Code', status: 'ready', detail: 'Can plan.' };
const gpt = {
  model: 'openai/gpt-6.1-sol',
  connections: [{ provider: 'codex', label: 'Codex', ready: true, reason: null }],
};

type Answer = unknown;
type Respond = (args?: Record<string, unknown>) => unknown;

function runHome(responses: Record<string, Answer | Respond>) {
  const calls: { cmd: string; args?: Record<string, unknown> }[] = [];
  const el = desktopHome({
    invoke: (async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, ...(args ? { args } : {}) });
      const answer = responses[cmd];
      return typeof answer === 'function' ? (answer as Respond)(args) : answer;
    }) as TauriCore['invoke'],
  } as TauriCore);
  document.body.append(el);
  const find = (label: string) => [...el.querySelectorAll('button')].find((b) => b.textContent === label);
  const click = (label: string) => find(label)?.click();
  /** Clicks once the button is there and enabled (a screen's Continue waits for its checks). */
  const press = async (label: string) => {
    await vi.waitFor(() => expect(find(label)?.disabled).toBe(false));
    find(label)?.click();
  };
  const saves = () => calls.filter((c) => c.cmd === 'save_pc_setup_preferences').map((c) => c.args?.prefs);
  return { el, calls, find, click, press, saves };
}

afterEach(() => document.body.replaceChildren());

describe('PC setup, one screen at a time', () => {
  it('walks the four screens with zero connections, then opens a recent project or a folder from Home', async () => {
    const { el, calls, click, press, saves } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [] },
      recent_projects: [recent],
    });
    await vi.waitFor(() => expect(el.textContent).toContain('10 GB free'));
    expect(el.textContent).toContain('Step 1 of 4');
    expect(el.querySelector('[aria-current="step"]')?.textContent).toBe('Check this PC');
    await press('Continue');
    await vi.waitFor(() => expect(el.textContent).toContain('No coding tool was found.'));
    expect(el.textContent).toContain('Step 2 of 4');
    await press('Continue');
    await vi.waitFor(() => expect(el.textContent).toContain('No model can be chosen yet'));
    await press('Set up later');
    await vi.waitFor(() => expect(el.textContent).toContain('No connected tool can take tasks yet.'));
    await press('Finish setup');
    await vi.waitFor(() => expect(el.textContent).toContain(recent.root));
    expect(saves()).toEqual([
      { complete: false, disabled_connections: [], step: 'connections' },
      { complete: false, disabled_connections: [], step: 'brain' },
      { complete: false, disabled_connections: [], step: 'workers' },
      { complete: true, disabled_connections: [], step: null },
    ]);
    // Setup asked for no brain and no worker on its own.
    expect(calls.some(({ cmd }) => cmd === 'save_pc_brain' || cmd === 'save_pc_worker')).toBe(false);
    el.querySelector<HTMLButtonElement>('.dt-home-recent')?.click();
    await vi.waitFor(() => expect(el.querySelector<HTMLButtonElement>('.dt-home-recent')?.disabled).toBe(false));
    click('Open Folder');
    expect(calls).toContainEqual({ cmd: 'open_recent_project', args: { root: recent.root } });
    expect(calls).toContainEqual({ cmd: 'choose_project_folder' });
  });

  it('resumes at the saved screen, and Back goes back without saving', async () => {
    const { el, press, saves } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'brain' },
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [codex], models: [gpt] },
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Step 3 of 4'));
    expect(el.querySelector('.dt-setup-title')?.textContent).toBe('Choose Friday’s brain');
    await press('Back');
    await vi.waitFor(() => expect(el.textContent).toContain('Step 2 of 4'));
    expect(el.querySelector('.dt-setup-title')?.textContent).toBe('Connect your tools');
    expect(saves()).toEqual([]);
  });

  it('starts over at the first screen when the saved screen is unknown', async () => {
    const { el } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'welcome' },
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [] },
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Step 1 of 4'));
  });

  it('keeps the screen and a retry when a save fails, Finish setup included', async () => {
    let failing = true;
    const { el, press, find } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'workers' },
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [] },
      save_pc_setup_preferences: () => {
        if (failing) throw new Error('Could not save PC setup preferences');
        return null;
      },
      recent_projects: [],
    });
    await press('Finish setup');
    await vi.waitFor(() => expect(el.querySelector('[role="alert"]')?.textContent).toContain('Could not save'));
    // Still setup: a failed save never looks finished.
    expect(el.textContent).toContain('Step 4 of 4');
    expect(el.textContent).not.toContain('Recent Projects');
    expect(find('Finish setup')?.disabled).toBe(false);
    failing = false;
    await press('Finish setup');
    await vi.waitFor(() => expect(el.textContent).toContain('Recent Projects'));
  });

  it('offers the runtime fix, continues without tools, and carries the fix to Home', async () => {
    const { el, calls, click, press } = runHome({
      pc_setup_preferences: { complete: true, disabled_connections: [] },
      pc_setup_checks: { ...checks, node_version: null, node_supported: false },
      recent_projects: [],
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Recent Projects'));
    expect(calls.every(({ cmd }) => cmd !== 'pc_setup_checks')).toBe(true);
    click('Review setup');
    await vi.waitFor(() => expect(el.textContent).toContain('Get Node.js'));
    // What needs fixing comes first.
    expect(el.querySelector('.dt-home-row strong')?.textContent).toBe('Node.js');
    click('Get Node.js');
    expect(calls).toContainEqual({ cmd: 'pc_setup_download', args: { tool: 'node' } });
    await press('Continue without tools');
    await vi.waitFor(() => expect(el.textContent).toContain('Friday cannot look for tools until'));
    expect(calls.every(({ cmd }) => cmd !== 'pc_setup_connections')).toBe(true);
    // A finished setup reviewed from Home saves no resume point.
    expect(calls.every(({ cmd }) => cmd !== 'save_pc_setup_preferences')).toBe(true);
    await press('Back');
    await press('Back to Home');
    await vi.waitFor(() => expect(el.textContent).toContain('Before you open a project'));
    expect(el.textContent).toContain('Get Node.js');
  });

  it('defaults ready tools to on, honors a saved disabled one, and looks again after a change', async () => {
    const { el, calls } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: ['codex'], step: 'connections' },
      pc_setup_checks: checks,
      pc_setup_connections: {
        connections: [
          codex,
          claude,
          { id: 'antigravity', label: 'Antigravity', status: 'project', detail: 'Open a project first.' },
        ],
      },
    });
    const checkbox = (name: string) => el.querySelector<HTMLInputElement>(`input[aria-label="Enable ${name}"]`);
    await vi.waitFor(() => expect(checkbox('Claude Code')?.checked).toBe(true));
    expect(checkbox('Codex')?.checked).toBe(false);
    expect(checkbox('Antigravity')).toBeNull();
    expect(el.textContent).toContain('connects from inside a project');
    expect(el.textContent).toContain('Antigravity’s editor joins a project from inside that project');
    checkbox('Claude Code')?.click();
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        cmd: 'save_pc_setup_preferences',
        args: { prefs: { complete: false, disabled_connections: ['codex', 'claude-code'], step: 'connections' } },
      }),
    );
    await vi.waitFor(() => expect(calls.filter(({ cmd }) => cmd === 'pc_setup_connections')).toHaveLength(2));
  });

  it('ignores a tool scan answer that a newer scan replaced', async () => {
    const answers: ((value: unknown) => void)[] = [];
    const { el } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'connections' },
      pc_setup_checks: checks,
      pc_setup_connections: () => new Promise((resolve) => answers.push(resolve)),
    });
    const checkbox = (name: string) => el.querySelector<HTMLInputElement>(`input[aria-label="Enable ${name}"]`);
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    answers[0]?.({ connections: [codex, claude] });
    await vi.waitFor(() => expect(checkbox('Codex')).not.toBeNull());
    checkbox('Codex')?.click();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    await vi.waitFor(() => expect(checkbox('Claude Code')?.disabled).toBe(false));
    checkbox('Claude Code')?.click();
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    answers[2]?.({ connections: [claude] });
    await vi.waitFor(() => expect(checkbox('Codex')).toBeNull());
    // The older scan answers last: what it found is not shown.
    answers[1]?.({ connections: [codex, claude] });
    await new Promise((r) => setTimeout(r, 20));
    expect(checkbox('Codex')).toBeNull();
  });

  it('saves the recommended brain with its connection and moves on', async () => {
    const { el, calls, press } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'brain' },
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [codex], models: [gpt] },
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Recommended: GPT-6.1 Sol through Codex.'));
    await press('Use recommended brain');
    await vi.waitFor(() => expect(el.textContent).toContain('Step 4 of 4'));
    expect(calls).toContainEqual({ cmd: 'save_pc_brain', args: { model: 'openai/gpt-6.1-sol', provider: 'codex' } });
    expect(calls).toContainEqual({
      cmd: 'save_pc_setup_preferences',
      args: { prefs: { complete: false, disabled_connections: [], step: 'workers' } },
    });
  });

  it('shows each kind of task with its recommendation and keeps a saved override', async () => {
    const route = {
      role: 'frontend',
      label: 'Frontend',
      model: 'openai/gpt-6.1-sol',
      connection: 'codex',
      effort: 'medium',
      reason: 'Highest frontend ranking among ready connections.',
      personal: null,
    };
    const { el, calls, press } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'workers' },
      pc_setup_checks: checks,
      pc_setup_connections: {
        connections: [codex],
        workers: [route],
        worker_models: [{ id: 'openai/gpt-6.1-sol', vendors: ['openai'] }],
      },
      save_pc_worker: { workers: [{ ...route, effort: 'high', personal: { model: null, effort: 'high' } }] },
      recent_projects: [],
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Highest frontend ranking'));
    expect(el.textContent).toContain('GPT-6.1 Sol · Codex · medium effort');
    expect(el.textContent).toContain('Automatic');
    const details = el.querySelector<HTMLDetailsElement>('.dt-setup-overrides');
    if (!details) throw new Error('no overrides');
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
    const effort = details.querySelectorAll<HTMLSelectElement>('select')[1];
    if (!effort) throw new Error('no effort control');
    effort.value = 'high';
    effort.dispatchEvent(new Event('change'));
    await press('Save preference');
    await vi.waitFor(() => expect(el.textContent).toContain('Your choice'));
    expect(calls).toContainEqual({ cmd: 'save_pc_worker', args: { role: 'frontend', model: null, effort: 'high' } });
    expect(el.querySelector<HTMLDetailsElement>('.dt-setup-overrides')?.open).toBe(true);
    await press('Finish setup');
    await vi.waitFor(() => expect(el.textContent).toContain('Recent Projects'));
  });

  it('has one main action on each screen', async () => {
    const { el } = runHome({ pc_setup_checks: checks, pc_setup_connections: { connections: [] } });
    await vi.waitFor(() => expect(el.textContent).toContain('10 GB free'));
    expect(el.querySelectorAll('.btn-primary')).toHaveLength(1);
  });
});

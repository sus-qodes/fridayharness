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

function runHome(responses: Record<string, unknown>) {
  const calls: { cmd: string; args?: Record<string, unknown> }[] = [];
  const el = desktopHome({
    invoke: (async (cmd, args) => {
      calls.push({ cmd, ...(args ? { args } : {}) });
      return responses[cmd];
    }) as TauriCore['invoke'],
  } as TauriCore);
  document.body.append(el);
  const click = (label: string) => [...el.querySelectorAll('button')].find((b) => b.textContent === label)?.click();
  return { el, calls, click };
}

afterEach(() => document.body.replaceChildren());

describe('the desktop Home before a project is open', () => {
  it('checks this PC, continues with zero connections, and opens a recent project or a folder', async () => {
    const { el, calls, click } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [] },
      recent_projects: [recent],
    });
    await vi.waitFor(() => expect(el.textContent).toContain('You can open a project and connect a tool later.'));
    expect(el.textContent).toContain('10 GB free');
    click('Continue to Home');
    await vi.waitFor(() => expect(el.textContent).toContain(recent.root));
    expect(calls).toContainEqual({
      cmd: 'save_pc_setup_preferences',
      args: { prefs: { complete: true, disabled_connections: [] } },
    });
    el.querySelector<HTMLButtonElement>('.dt-home-recent')?.click();
    await vi.waitFor(() => expect(el.querySelector<HTMLButtonElement>('.dt-home-recent')?.disabled).toBe(false));
    click('Open Folder');
    expect(calls).toContainEqual({ cmd: 'open_recent_project', args: { root: recent.root } });
    expect(calls).toContainEqual({ cmd: 'choose_project_folder' });
  });

  it('offers runtime recovery before using the CLI and allows setup to be reopened from Home', async () => {
    const { el, calls, click } = runHome({
      pc_setup_preferences: { complete: true, disabled_connections: [] },
      pc_setup_checks: { ...checks, node_version: null, node_supported: false },
      recent_projects: [],
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Recent Projects'));
    expect(calls.every(({ cmd }) => cmd !== 'pc_setup_checks')).toBe(true);
    click('PC setup');
    await vi.waitFor(() => expect(el.textContent).toContain('Get Node.js'));
    click('Get Node.js');
    expect(calls).toContainEqual({ cmd: 'pc_setup_download', args: { tool: 'node' } });
    expect(calls.every(({ cmd }) => cmd !== 'pc_setup_connections')).toBe(true);
  });

  it('defaults ready tools to enabled and honors a saved disabled connection', async () => {
    const { el, calls } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: ['codex'] },
      pc_setup_checks: checks,
      pc_setup_connections: {
        connections: [
          { id: 'codex', label: 'Codex', status: 'ready', detail: 'Can plan.' },
          { id: 'claude-code', label: 'Claude Code', status: 'ready', detail: 'Can plan.' },
          { id: 'antigravity', label: 'Antigravity', status: 'project', detail: 'Open a project first.' },
        ],
      },
    });
    const checkbox = (name: string) => el.querySelector<HTMLInputElement>(`input[aria-label="Enable ${name}"]`);
    await vi.waitFor(() => expect(checkbox('Claude Code')?.checked).toBe(true));
    expect(checkbox('Codex')?.checked).toBe(false);
    expect(checkbox('Antigravity')).toBeNull();
    checkbox('Claude Code')?.click();
    expect(calls).toContainEqual({
      cmd: 'save_pc_setup_preferences',
      args: { prefs: { complete: false, disabled_connections: ['codex', 'claude-code'] } },
    });
  });

  it('saves a ready registry brain and opens Home in one click', async () => {
    const { el, calls, click } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: {
        connections: [],
        models: [
          {
            model: 'openai/gpt-6.1-sol',
            connections: [{ provider: 'codex', label: 'Codex', ready: true, reason: null }],
          },
        ],
      },
      recent_projects: [],
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Use recommended setup'));
    click('Use recommended setup');
    await vi.waitFor(() => expect(el.textContent).toContain('Recent Projects'));
    expect(calls).toContainEqual({ cmd: 'save_pc_brain', args: { model: 'openai/gpt-6.1-sol', provider: 'codex' } });
    expect(calls).toContainEqual({
      cmd: 'save_pc_setup_preferences',
      args: { prefs: { complete: true, disabled_connections: [] } },
    });
  });
});

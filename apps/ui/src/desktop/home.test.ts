import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TauriCore } from '../platform/tauri-transport.js';
import { desktopHome } from './home.js';
import { NO_SPENDING } from './setup.js';

/** The stylesheet of Home and setup, without its comments. */
const stylesheet = (): string =>
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'styles', 'desktop-home.css'),
    'utf8',
  ).replace(/\/\*[\s\S]*?\*\//g, '');

const checks = {
  friday_found: true,
  node_version: 'v24.1.0',
  node_supported: true,
  git_version: 'git version 2.51.0',
  storage_writable: true,
  storage_free_bytes: 10 * 1024 ** 3,
};
const recent = { root: 'D:/projects/shop', name: 'Shop', current: false, running: false, missing: false };

/** A scan row with every field `friday hosts scan` sends; a tool Friday starts unless said otherwise. */
const row = (id: string, label: string, over: Record<string, unknown> = {}) => ({
  id,
  label,
  status: 'ready',
  detail: 'Can plan and run managed tasks.',
  tool: id,
  tool_label: label,
  kind: 'managed',
  capabilities: ['plan', 'managed_worker', 'attach_editor'],
  metered: false,
  provider: null,
  ...over,
});
const codex = row('codex', 'Codex', { provider: 'OpenAI' });
const claude = row('claude-code', 'Claude Code', { tool: 'claude', tool_label: 'Claude', provider: 'Anthropic' });
const key = row('api-anthropic', 'Anthropic API', {
  detail: 'Key found for planning. Project approval applies.',
  tool: 'claude',
  tool_label: 'Claude',
  kind: 'api',
  capabilities: ['plan'],
  metered: true,
  provider: 'Anthropic',
});
const antigravity = row('antigravity', 'Antigravity', {
  status: 'project',
  detail: 'Open a project to connect the Antigravity IDE.',
  kind: 'editor',
  capabilities: ['attach_editor'],
  provider: 'Google',
});

const gpt = {
  model: 'openai/gpt-6.1-sol',
  connections: [{ provider: 'codex', label: 'Codex', ready: true, reason: null, metered: false }],
};
/** Opus, ready through a key only: charged per call. */
const opus = {
  model: 'claude-opus-5-5',
  connections: [{ provider: 'anthropic', label: 'Anthropic API', ready: true, reason: null, metered: true }],
};
const sol = { model: 'openai/gpt-6.1-sol', provider: 'codex' };

const viaClaude = {
  kind: 'route',
  model: 'claude-sonnet-5-5',
  model_label: 'Claude Sonnet 5.5',
  connection: 'claude-code',
  connection_label: 'Claude Code',
  effort: 'medium',
  effort_host_controlled: false,
  reason: 'The next choice for this type of task that does not use the same quota.',
};
const claudeOption = {
  model: 'claude-sonnet-5-5',
  model_label: 'Claude Sonnet 5.5',
  connection: 'claude-code',
  connection_label: 'Claude Code',
};
/** One type of task as the scan previews it, with every field of the pair. */
const route = (over: Record<string, unknown> = {}) => ({
  role: 'frontend',
  label: 'Frontend',
  model: 'openai/gpt-6.1-sol',
  connection: 'codex',
  effort: 'medium',
  effort_host_controlled: false,
  reason: 'Highest frontend ranking among ready connections.',
  fallback: { kind: 'none', reason: 'Only Codex can run this type of task now.' },
  fallback_options: [],
  personal: null,
  ...over,
});
const workerModels = [
  { id: 'openai/gpt-6.1-sol', vendors: ['codex'] },
  { id: 'claude-sonnet-5-5', vendors: ['claude-code'] },
];

/** Two tools Friday starts, a key, an editor that needs a project: the usual PC. */
const scan = {
  connections: [claude, codex, key, antigravity],
  models: [opus, gpt],
  brain: null,
  recommended_brain: sol,
  workers: [
    route({ fallback: viaClaude, fallback_options: [claudeOption] }),
    route({ role: 'review', label: 'Review', reason: 'Highest review ranking among ready connections.' }),
  ],
  worker_models: workerModels,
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
  /** A button by what it is called: its accessible name when it has one, else its words. */
  const find = (label: string) =>
    [...el.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent) === label);
  const click = (label: string) => find(label)?.click();
  /** Clicks once the button is there and enabled (a screen's Continue waits for its checks). */
  const press = async (label: string) => {
    await vi.waitFor(() => expect(find(label)?.disabled).toBe(false));
    find(label)?.click();
  };
  const saves = () => calls.filter((c) => c.cmd === 'save_pc_setup_preferences').map((c) => c.args?.prefs);
  const called = (cmd: string) => calls.filter((c) => c.cmd === cmd);
  const title = () => el.querySelector('.dt-setup-title')?.textContent;
  const main = () => [...el.querySelectorAll<HTMLButtonElement>('.btn-primary')];
  const alertText = () => el.querySelector('[role="alert"]')?.textContent ?? '';
  return { el, calls, find, click, press, saves, called, title, main, alertText };
}

afterEach(() => document.body.replaceChildren());

describe('PC setup, accepted in one press', () => {
  it('opens on a summary of what the scan found, with one main button', async () => {
    const { el, find, main, title } = runHome({ pc_setup_checks: checks, pc_setup_connections: scan });
    await vi.waitFor(() => expect(find('Use recommended setup')?.disabled).toBe(false));
    expect(title()).toBe('Set up Friday on this PC');
    expect(el.textContent).toContain('10 GB free');
    // What Friday starts by itself, one entry per tool: never a key, never an editor its person opens.
    const started = [...el.querySelectorAll('.dt-sum-tools li')];
    expect(started.map((li) => [li.getAttribute('data-tool'), li.textContent])).toEqual([
      ['claude', 'Claude Code'],
      ['codex', 'Codex'],
    ]);
    // The companies behind every ready connection that is on, each once.
    expect(el.textContent).toContain('Anthropic and OpenAI, when work in a project goes through their connections.');
    expect(el.textContent).not.toContain('Google');
    // The brain the scan recommends, and that accepting saves it.
    const brain = el.querySelector('[aria-labelledby="dt-sum-brain"]');
    expect(brain?.textContent).toContain('GPT-6.1 Sol through Codex');
    expect(brain?.textContent).toContain('Recommended. Saved when you use the recommended setup.');
    // Each type of task with its pair.
    const pairs = [...el.querySelectorAll('.dt-sum-pairs li')].map((li) => li.textContent);
    expect(pairs).toEqual([
      'FrontendGPT-6.1 Sol · Codex · medium effortFallback model: Claude Sonnet 5.5 · Claude Code · medium effort',
      'ReviewGPT-6.1 Sol · Codex · medium effortFallback model: No fallback available',
    ]);
    expect(el.textContent).toContain(NO_SPENDING);
    expect(NO_SPENDING).toBe('Setup doesn’t authorize any spending. Friday asks in the project before any paid call.');
    expect(main().map((b) => b.textContent)).toEqual(['Use recommended setup']);
    // The four screens are one quiet button away.
    expect(find('Review each step')?.classList.contains('btn-primary')).toBe(false);
  });

  it('saves the recommended brain, then the finished setup, then opens Home', async () => {
    const { el, calls, press, saves, called } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: scan,
      recent_projects: [recent],
    });
    await press('Use recommended setup');
    await vi.waitFor(() => expect(el.textContent).toContain(recent.root));
    expect(called('save_pc_brain')).toEqual([{ cmd: 'save_pc_brain', args: sol }]);
    expect(saves()).toEqual([{ complete: true, disabled_connections: [], step: null }]);
    const order = calls.map((c) => c.cmd).filter((cmd) => /^save_|^recent_/.test(cmd));
    expect(order).toEqual(['save_pc_brain', 'save_pc_setup_preferences', 'recent_projects']);
    // Accepting names no worker: the pairs shown are Friday's own, and stay automatic.
    expect(called('save_pc_worker')).toEqual([]);
  });

  it('keeps a brain the person already saved', async () => {
    const { el, press, called } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: { ...scan, brain: { model: 'claude-opus-5-5', provider: 'anthropic' } },
      recent_projects: [],
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Claude Opus 5.5 through Anthropic API'));
    expect(el.textContent).toContain('Your saved choice.');
    await press('Use recommended setup');
    await vi.waitFor(() => expect(el.textContent).toContain('Recent projects'));
    expect(called('save_pc_brain')).toEqual([]);
  });

  it('finishes with zero connections, then opens a recent project or a folder from Home', async () => {
    const { el, calls, click, press, find, saves, main } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [] },
      recent_projects: [recent],
    });
    await vi.waitFor(() => expect(find('Continue without connections')?.disabled).toBe(false));
    expect(find('Use recommended setup')).toBeUndefined();
    expect(main()).toHaveLength(1);
    expect(el.textContent).toContain('None yet. Friday starts an agent automatically only after one is connected');
    expect(el.textContent).toContain('No company. Nothing leaves this PC through Friday');
    expect(el.textContent).toContain('Not selected yet.');
    expect(el.textContent).toContain('No connected agent can run tasks yet.');
    expect(el.textContent).toContain(NO_SPENDING);
    await press('Continue without connections');
    await vi.waitFor(() => expect(el.textContent).toContain(recent.root));
    expect(saves()).toEqual([{ complete: true, disabled_connections: [], step: null }]);
    // Setup asked for no brain and no worker on its own.
    expect(calls.some(({ cmd }) => cmd === 'save_pc_brain' || cmd === 'save_pc_worker')).toBe(false);
    el.querySelector<HTMLButtonElement>('.dt-home-recent')?.click();
    await vi.waitFor(() => expect(el.querySelector<HTMLButtonElement>('.dt-home-recent')?.disabled).toBe(false));
    click('Open folder…');
    expect(calls).toContainEqual({ cmd: 'open_recent_project', args: { root: recent.root } });
    expect(calls).toContainEqual({ cmd: 'choose_project_folder' });
  });

  it('says a found key is not used until it is chosen, and never saves it by itself', async () => {
    const { el, press, find, called, saves } = runHome({
      pc_setup_checks: checks,
      // Even a scan that named the key is not followed: a connection charged per use is the person's to choose.
      pc_setup_connections: {
        connections: [key],
        models: [opus],
        recommended_brain: { model: 'claude-opus-5-5', provider: 'anthropic' },
      },
      recent_projects: [],
    });
    await vi.waitFor(() => expect(find('Use recommended setup')?.disabled).toBe(false));
    const brain = el.querySelector('[aria-labelledby="dt-sum-brain"]');
    expect(brain?.textContent).toContain('Not selected.');
    expect(brain?.textContent).toContain(
      'Friday found Anthropic API, but won’t use the key until you choose it, because calls cost money.',
    );
    expect(brain?.textContent).not.toContain('Recommended');
    // A key starts nothing, and its company is still named.
    expect(el.querySelector('.dt-sum-tools')).toBeNull();
    expect(el.textContent).toContain('Anthropic, when work in a project goes through its connections.');
    await press('Use recommended setup');
    await vi.waitFor(() => expect(el.textContent).toContain('Recent projects'));
    expect(called('save_pc_brain')).toEqual([]);
    expect(saves()).toEqual([{ complete: true, disabled_connections: [], step: null }]);
  });

  it('leaves out a tool that was turned off, everywhere on the summary', async () => {
    const { el, find } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: ['claude-code', 'api-anthropic'] },
      pc_setup_checks: checks,
      pc_setup_connections: scan,
    });
    await vi.waitFor(() => expect(find('Use recommended setup')?.disabled).toBe(false));
    expect([...el.querySelectorAll('.dt-sum-tools li')].map((li) => li.textContent)).toEqual(['Codex']);
    expect(el.textContent).toContain('OpenAI, when work in a project goes through its connections.');
    expect(el.textContent).toContain('Friday found 1 ready connection.');
  });

  it('keeps the summary, an alert and a retry when the brain cannot be saved', async () => {
    let failing = true;
    const { el, press, find, saves, called, title, alertText } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: scan,
      save_pc_brain: () => {
        if (failing) throw new Error('Could not save the brain choice');
        return null;
      },
      recent_projects: [],
    });
    await press('Use recommended setup');
    await vi.waitFor(() => expect(alertText()).toContain('Could not save the brain choice'));
    // Still the summary, nothing marked finished, and the same button to try again.
    expect(title()).toBe('Set up Friday on this PC');
    expect(saves()).toEqual([]);
    expect(el.textContent).not.toContain('Recent projects');
    expect(find('Use recommended setup')?.disabled).toBe(false);
    // The alert sits with the actions, not somewhere up the page.
    expect(el.querySelector('.dt-setup-problem [role="alert"]')).not.toBeNull();
    expect(el.querySelector('.dt-setup-problem')?.nextElementSibling?.classList.contains('dt-setup-footer')).toBe(true);
    failing = false;
    await press('Use recommended setup');
    await vi.waitFor(() => expect(el.textContent).toContain('Recent projects'));
    expect(called('save_pc_brain')).toHaveLength(2);
    expect(saves()).toEqual([{ complete: true, disabled_connections: [], step: null }]);
  });

  it('never looks finished when the last save fails, and does not save the brain twice', async () => {
    let failing = true;
    const { el, press, find, called, title, alertText } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: scan,
      save_pc_setup_preferences: () => {
        if (failing) throw new Error('Could not save PC setup preferences');
        return null;
      },
      recent_projects: [],
    });
    await press('Use recommended setup');
    await vi.waitFor(() => expect(alertText()).toContain('Could not save PC setup preferences'));
    expect(title()).toBe('Set up Friday on this PC');
    expect(el.textContent).not.toContain('Recent projects');
    // The brain went through: the summary now shows it as saved.
    expect(el.textContent).toContain('Your saved choice.');
    expect(find('Use recommended setup')?.disabled).toBe(false);
    failing = false;
    await press('Use recommended setup');
    await vi.waitFor(() => expect(el.textContent).toContain('Recent projects'));
    expect(called('save_pc_brain')).toHaveLength(1);
  });

  it('offers the fix and a way on when Friday cannot look for tools', async () => {
    const { el, calls, click, press, find, saves } = runHome({
      pc_setup_checks: { ...checks, node_version: null, node_supported: false },
      recent_projects: [],
    });
    await vi.waitFor(() => expect(find('Continue without connections')?.disabled).toBe(false));
    expect(el.querySelector('.dt-home-row strong')?.textContent).toBe('Node.js');
    expect(el.textContent).toContain('Until this is fixed, Friday can’t find your agents');
    click('Install Node.js');
    expect(calls).toContainEqual({ cmd: 'pc_setup_download', args: { tool: 'node' } });
    expect(calls.every(({ cmd }) => cmd !== 'pc_setup_connections')).toBe(true);
    await press('Continue without connections');
    // Home keeps the same fix.
    await vi.waitFor(() => expect(el.textContent).toContain('Before you open a project'));
    expect(saves()).toEqual([{ complete: true, disabled_connections: [], step: null }]);
  });

  it('shows a failed scan beside a retry, and can still finish', async () => {
    let failing = true;
    const { el, press, find, alertText } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: () => {
        if (failing) throw new Error('The tool scan did not answer');
        return scan;
      },
    });
    await vi.waitFor(() => expect(alertText()).toContain('The tool scan did not answer'));
    expect(find('Continue without connections')?.disabled).toBe(false);
    expect(el.querySelector('.dt-sum-pairs')).toBeNull();
    failing = false;
    await press('Refresh');
    await vi.waitFor(() => expect(find('Use recommended setup')?.disabled).toBe(false));
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  it('announces progress in one polite line, under a named list of the steps', async () => {
    const answers: ((value: unknown) => void)[] = [];
    const { el, find } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: () => new Promise((resolve) => answers.push(resolve)),
    });
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    const live = el.querySelector('[role="status"]');
    expect(live?.getAttribute('aria-live')).toBe('polite');
    expect(live?.textContent).toBe('Looking for agents and existing sign-ins…');
    // While Friday looks: the same page, its one main button waiting.
    expect(find('Use recommended setup')?.disabled).toBe(true);
    expect(el.querySelector('.dt-setup-title')?.textContent).toBe('Set up Friday on this PC');
    const steps = el.querySelector('nav[aria-label="Setup steps"]');
    expect(steps?.querySelector('.dt-setup-count')?.textContent).toBe('Recommended setup in 4 steps');
    expect([...(steps?.querySelectorAll('li') ?? [])].map((li) => li.textContent)).toEqual([
      'Check this PC',
      'Connect your agents',
      'Choose a planning model',
      'Review models and agents',
    ]);
    // The summary is no step: none is marked as the open one.
    expect(steps?.querySelector('[aria-current]')).toBeNull();
    answers[0]?.(scan);
    await vi.waitFor(() => expect(live?.textContent).toBe('Friday found 3 ready connections.'));
    // The same element all along, still in the page: what it says is what is announced.
    expect(el.querySelector('[role="status"]')).toBe(live);
  });

  it('moves the keyboard to the heading on every move, the summary included', async () => {
    const { el, press, find } = runHome({ pc_setup_checks: checks, pc_setup_connections: scan });
    await vi.waitFor(() => expect(find('Use recommended setup')?.disabled).toBe(false));
    await press('Review each step');
    await vi.waitFor(() => expect(el.textContent).toContain('Step 1 of 4'));
    expect(document.activeElement?.textContent).toBe('Check this PC');
    expect(document.activeElement?.tagName).toBe('H1');
    await press('Back to summary');
    await vi.waitFor(() => expect(find('Use recommended setup')).toBeDefined());
    expect(document.activeElement).toBe(el.querySelector('.dt-setup-title'));
    expect(document.activeElement?.textContent).toBe('Set up Friday on this PC');
    // Every control is a native one: reachable and usable from the keyboard.
    for (const control of el.querySelectorAll('.dt-setup button')) expect(control.getAttribute('type')).toBe('button');
    expect(el.querySelector('.dt-setup [tabindex]:not(h1)')).toBeNull();
  });
});

describe('PC setup, when a later look fails or a save takes the keyboard away', () => {
  it('accepts nothing an earlier scan found once a newer scan has failed', async () => {
    let failing = false;
    const { el, press, find, saves, called, alertText } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: () => {
        if (failing) throw new Error('The tool scan did not answer');
        return scan;
      },
      recent_projects: [],
    });
    await vi.waitFor(() => expect(find('Use recommended setup')?.disabled).toBe(false));
    expect(el.textContent).toContain('GPT-6.1 Sol');
    // The next look fails: the brain the first one recommended is no longer on screen.
    failing = true;
    await press('Refresh');
    await vi.waitFor(() => expect(alertText()).toContain('The tool scan did not answer'));
    expect(el.querySelector('.dt-sum-pairs')).toBeNull();
    expect(find('Use recommended setup')).toBeUndefined();
    await press('Continue without connections');
    await vi.waitFor(() => expect(el.textContent).toContain('Recent projects'));
    // Setup finished, and the brain nobody was shown was not saved.
    expect(called('save_pc_brain')).toEqual([]);
    expect(saves()).toEqual([{ complete: true, disabled_connections: [], step: null }]);
  });

  it('gives the keyboard back to the button that started a save, when the save fails', async () => {
    const { find, press, alertText } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: scan,
      save_pc_brain: () => {
        throw new Error('Could not save the brain choice');
      },
    });
    await vi.waitFor(() => expect(find('Use recommended setup')?.disabled).toBe(false));
    find('Use recommended setup')?.focus();
    expect(document.activeElement).toBe(find('Use recommended setup'));
    await press('Use recommended setup');
    await vi.waitFor(() => expect(alertText()).toContain('Could not save the brain choice'));
    await vi.waitFor(() => expect(find('Use recommended setup')?.disabled).toBe(false));
    expect(document.activeElement).toBe(find('Use recommended setup'));
  });

  it('gives the keyboard back to Check again when the results arrive', async () => {
    let answer: (value: unknown) => void = () => undefined;
    let held = false;
    const { find, press, called } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: () =>
        held
          ? new Promise((resolve) => {
              answer = resolve;
            })
          : scan,
    });
    await vi.waitFor(() => expect(find('Use recommended setup')?.disabled).toBe(false));
    held = true;
    find('Refresh')?.focus();
    await press('Refresh');
    await vi.waitFor(() => expect(called('pc_setup_connections')).toHaveLength(2));
    // While it looks the button cannot be pressed, and the keyboard is nowhere.
    expect(find('Refresh')?.disabled).toBe(true);
    answer(scan);
    await vi.waitFor(() => expect(find('Refresh')?.disabled).toBe(false));
    expect(document.activeElement).toBe(find('Refresh'));
  });

  it('does not pull the keyboard back from where the person put it meanwhile', async () => {
    let answer: (value: unknown) => void = () => undefined;
    let held = false;
    const { find, press, called } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: () =>
        held
          ? new Promise((resolve) => {
              answer = resolve;
            })
          : scan,
    });
    await vi.waitFor(() => expect(find('Use recommended setup')?.disabled).toBe(false));
    held = true;
    find('Refresh')?.focus();
    await press('Refresh');
    await vi.waitFor(() => expect(called('pc_setup_connections')).toHaveLength(2));
    const elsewhere = document.createElement('button');
    document.body.append(elsewhere);
    elsewhere.focus();
    answer(scan);
    await vi.waitFor(() => expect(find('Refresh')?.disabled).toBe(false));
    expect(document.activeElement).toBe(elsewhere);
  });

  it('draws a failure to check this PC as an alert of the part, which the stylesheet keeps in the error colour', async () => {
    const { el, alertText } = runHome({
      pc_setup_checks: () => {
        throw new Error('Friday could not check this PC.');
      },
    });
    await vi.waitFor(() => expect(alertText()).toContain('Friday could not check this PC.'));
    const first = el.querySelector('.dt-sum-part > p');
    expect(first?.matches('p.dt-home-error[role="alert"]')).toBe(true);
    // The rule that draws a part's first line in ink leaves the alert out, so its red stands.
    const sheet = stylesheet();
    expect(sheet).toContain('.dt-setup-body .dt-sum-part > p:first-of-type:not(.dt-home-error)');
    expect(sheet).not.toMatch(/\.dt-sum-part > p:first-of-type\s*[,{]/);
    expect(sheet).toMatch(/\.dt-setup-body \.dt-home-error\s*\{[^}]*color:\s*var\(--red-text\)/);
  });
});

describe('the look of setup: two halves, and the picture gives way on a narrow window', () => {
  it('frames setup beside one picture that is decoration, and Home has none', async () => {
    const { el, press } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: scan,
      recent_projects: [],
    });
    await vi.waitFor(() => expect(el.dataset.view).toBe('setup'));
    const pictures = el.querySelectorAll('.dt-setup-art');
    expect(pictures).toHaveLength(1);
    expect(pictures[0]?.matches('aside.dt-setup-art[aria-hidden="true"]')).toBe(true);
    expect(pictures[0]?.querySelector('svg.dt-art')).not.toBeNull();
    // The picture stands after the text and actions, in the same frame.
    expect(pictures[0]?.previousElementSibling?.classList.contains('dt-setup-pane')).toBe(true);
    expect(pictures[0]?.querySelector('button, a, input, [tabindex]')).toBeNull();
    await press('Use recommended setup');
    await vi.waitFor(() => expect(el.dataset.view).toBe('home'));
    expect(el.querySelector('.dt-setup-art')).toBeNull();
  });

  it('hides the picture and gives the actions the whole width below 1024 pixels', () => {
    const narrow = /@media \(max-width: 1023px\)\s*\{([\s\S]*?\})\s*\}/.exec(stylesheet())?.[1] ?? '';
    expect(narrow).toMatch(/\.dt-setup-art\s*\{\s*display:\s*none;\s*\}/);
    expect(narrow).toMatch(
      /\.dt-home\[data-view="setup"\] \.dt-home-content\s*\{\s*grid-template-columns:\s*minmax\(0, 1fr\);\s*\}/,
    );
    // Wider than that the two halves stand side by side.
    expect(stylesheet()).toMatch(
      /\.dt-home\[data-view="setup"\] \.dt-home-content\s*\{[^}]*grid-template-columns:[^;}]*minmax\([^;}]*minmax\(/,
    );
  });
});

describe('PC setup, one screen at a time', () => {
  it('walks the four screens from the summary and finishes on the last', async () => {
    const { el, calls, press, saves } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [] },
      recent_projects: [recent],
    });
    await press('Review each step');
    await vi.waitFor(() => expect(el.textContent).toContain('10 GB free'));
    expect(el.textContent).toContain('Step 1 of 4');
    expect(el.querySelector('[aria-current="step"]')?.textContent).toBe('Check this PC');
    // Looking at a screen saves nothing: only moving on does.
    expect(saves()).toEqual([]);
    await press('Continue');
    await vi.waitFor(() => expect(el.textContent).toContain('No coding agents found.'));
    expect(el.textContent).toContain('Step 2 of 4');
    await press('Continue');
    await vi.waitFor(() => expect(el.textContent).toContain('No models are available yet.'));
    await press('Set up later');
    await vi.waitFor(() => expect(el.textContent).toContain('No connected agent can run tasks yet.'));
    await press('Finish setup');
    await vi.waitFor(() => expect(el.textContent).toContain(recent.root));
    expect(saves()).toEqual([
      { complete: false, disabled_connections: [], step: 'connections' },
      { complete: false, disabled_connections: [], step: 'brain' },
      { complete: false, disabled_connections: [], step: 'workers' },
      { complete: true, disabled_connections: [], step: null },
    ]);
    expect(calls.some(({ cmd }) => cmd === 'save_pc_brain' || cmd === 'save_pc_worker')).toBe(false);
  });

  it('resumes at the saved screen, and Back goes back without saving, as far as the summary', async () => {
    const { el, press, saves, title, find } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'brain' },
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [codex], models: [gpt] },
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Step 3 of 4'));
    expect(title()).toBe('Choose a planning model');
    await press('Back');
    await vi.waitFor(() => expect(el.textContent).toContain('Step 2 of 4'));
    expect(title()).toBe('Connect your agents');
    await press('Back');
    await vi.waitFor(() => expect(el.textContent).toContain('Step 1 of 4'));
    await press('Back to summary');
    await vi.waitFor(() => expect(title()).toBe('Set up Friday on this PC'));
    expect(find('Use recommended setup')).toBeDefined();
    expect(saves()).toEqual([]);
  });

  it.each([
    ['unknown', { complete: false, disabled_connections: [], step: 'welcome' }],
    ['the summary itself, which is never saved', { complete: false, disabled_connections: [], step: 'summary' }],
    ['missing', { complete: false, disabled_connections: [] }],
  ])('opens the summary when the saved screen is %s', async (_, stored) => {
    const { el, find, title } = runHome({
      pc_setup_preferences: stored,
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [] },
    });
    await vi.waitFor(() => expect(find('Continue without connections')?.disabled).toBe(false));
    expect(title()).toBe('Set up Friday on this PC');
    expect(el.textContent).not.toContain('Step 1 of 4');
  });

  it('opens the summary with the reason when the saved setup cannot be read', async () => {
    const { el, title, alertText } = runHome({
      pc_setup_preferences: () => {
        throw new Error('Could not read desktop.json');
      },
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [] },
    });
    await vi.waitFor(() => expect(alertText()).toContain('Could not read desktop.json'));
    expect(title()).toBe('Set up Friday on this PC');
    expect(el.dataset.view).toBe('setup');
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
    expect(el.textContent).not.toContain('Recent projects');
    expect(find('Finish setup')?.disabled).toBe(false);
    failing = false;
    await press('Finish setup');
    await vi.waitFor(() => expect(el.textContent).toContain('Recent projects'));
  });

  it('continues without tools from the first screen when the runtime is missing', async () => {
    const { el, calls, press } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'checks' },
      pc_setup_checks: { ...checks, node_version: null, node_supported: false },
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Install Node.js'));
    // What needs fixing comes first.
    expect(el.querySelector('.dt-home-row strong')?.textContent).toBe('Node.js');
    await press('Continue without agents');
    await vi.waitFor(() => expect(el.textContent).toContain('Friday can’t look for agents until'));
    expect(calls.every(({ cmd }) => cmd !== 'pc_setup_connections')).toBe(true);
  });

  it('groups the rows under their tool, with what each can do and the five states', async () => {
    const { el } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'connections' },
      pc_setup_checks: checks,
      pc_setup_connections: {
        connections: [
          claude,
          row('codex', 'Codex', { status: 'unverified', capabilities: ['plan', 'managed_worker'] }),
          row('cursor', 'Cursor', { status: 'setup', capabilities: ['managed_worker', 'attach_editor'] }),
          antigravity,
          row('deepseek', 'DeepSeek Harness', { status: 'detected', capabilities: [], tool_label: 'DeepSeek' }),
          row('gemini', 'Gemini CLI', { status: 'missing', tool_label: 'Gemini' }),
          key,
        ],
      },
    });
    await vi.waitFor(() => expect(el.querySelector('.dt-setup-tool')).not.toBeNull());
    const found = el.querySelector('.dt-setup-screen > .dt-setup-tools');
    const groups = [...(found?.querySelectorAll('.dt-setup-tool') ?? [])].map((group) => ({
      tool: group.querySelector('.dt-setup-tool-name')?.textContent,
      rows: [...group.querySelectorAll('.dt-home-row')].map((r) => r.querySelector('strong')?.textContent),
    }));
    // Claude Code and the Anthropic key are both Claude, though the scan lists the key last.
    expect(groups).toEqual([
      { tool: 'Claude', rows: ['Claude Code', 'Anthropic API'] },
      { tool: 'Codex', rows: ['Codex'] },
      { tool: 'Cursor', rows: ['Cursor'] },
      { tool: 'Antigravity', rows: ['Antigravity'] },
      { tool: 'DeepSeek', rows: ['DeepSeek Harness'] },
    ]);
    const of = (id: string) => el.querySelector(`[data-connection="${id}"]`);
    const caps = (id: string) => [...(of(id)?.querySelectorAll('.dt-setup-caps li') ?? [])].map((c) => c.textContent);
    expect(caps('claude-code')).toEqual(['Can plan', 'Friday can start it', 'Works in an editor you open']);
    expect(caps('api-anthropic')).toEqual(['Can plan']);
    expect(caps('antigravity')).toEqual(['Works in an editor you open']);
    expect(caps('deepseek')).toEqual([]);
    const state = (id: string) => of(id)?.querySelector('.dt-home-status')?.textContent;
    expect(['claude-code', 'codex', 'cursor', 'antigravity', 'deepseek'].map(state)).toEqual([
      'Ready',
      'Sign-in not confirmed',
      'Needs setup',
      'Needs a project',
      'Detected only',
    ]);
    // Only what costs money per call is marked, and the note says what that means.
    expect(of('api-anthropic')?.querySelector('.dt-setup-charged')?.textContent).toBe('Charged per use');
    expect(of('claude-code')?.querySelector('.dt-setup-charged')).toBeNull();
    expect(el.textContent).toContain('Friday uses it only after you choose it');
    // A tool that is not installed sits under the disclosure, grouped the same way.
    const missing = el.querySelector('.dt-home-missing');
    expect(missing?.querySelector('summary')?.textContent).toBe('Agents you can install');
    expect(missing?.querySelector('.dt-setup-tool-name')?.textContent).toBe('Gemini');
    expect(found?.querySelector('[data-connection="gemini"]')).toBeNull();
    // Only a ready row can be turned off.
    expect([...el.querySelectorAll('input[type="checkbox"]')].map((i) => i.getAttribute('aria-label'))).toEqual([
      'Enable Claude Code',
      'Enable Anthropic API',
    ]);
  });

  it('reads a scan row from an older Friday as its own tool that promises nothing', async () => {
    const { el } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'connections' },
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [{ id: 'codex', label: 'Codex', status: 'ready', detail: 'Can plan.' }] },
    });
    await vi.waitFor(() => expect(el.querySelector('.dt-setup-tool-name')?.textContent).toBe('Codex'));
    expect(el.querySelector('.dt-setup-caps')).toBeNull();
    expect(el.querySelector('input[aria-label="Enable Codex"]')).not.toBeNull();
  });

  it('defaults ready tools to on, honors a saved disabled one, and looks again after a change', async () => {
    const { el, calls } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: ['codex'], step: 'connections' },
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [codex, claude, antigravity] },
    });
    const checkbox = (name: string) => el.querySelector<HTMLInputElement>(`input[aria-label="Enable ${name}"]`);
    await vi.waitFor(() => expect(checkbox('Claude Code')?.checked).toBe(true));
    expect(checkbox('Codex')?.checked).toBe(false);
    expect(checkbox('Antigravity')).toBeNull();
    expect(el.textContent).toContain(
      'An agent marked “Needs a project” connects from inside a project after you open it.',
    );
    expect(el.textContent).toContain(
      'Antigravity’s editor connects from inside a project. Open the project first, then connect it there.',
    );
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
      pc_setup_connections: { connections: [codex], models: [gpt], recommended_brain: sol },
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Recommended: GPT-6.1 Sol through Codex.'));
    await press('Use recommended model');
    await vi.waitFor(() => expect(el.textContent).toContain('Step 4 of 4'));
    expect(calls).toContainEqual({ cmd: 'save_pc_brain', args: sol });
    expect(calls).toContainEqual({
      cmd: 'save_pc_setup_preferences',
      args: { prefs: { complete: false, disabled_connections: [], step: 'workers' } },
    });
  });

  it('recommends the pair the scan names, never one it works out itself', async () => {
    // Opus is first in the list and ready through a key only; the scan recommends Sol through Codex.
    const both = {
      model: 'claude-opus-5-5',
      connections: [
        { provider: 'anthropic', label: 'Anthropic API', ready: true, reason: null, metered: true },
        { provider: 'claude-code', label: 'Claude Code', ready: false, reason: 'Connection needs setup' },
      ],
    };
    const { el, calls, press } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'brain' },
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [codex], models: [both, gpt], recommended_brain: sol },
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Recommended: GPT-6.1 Sol through Codex.'));
    expect(el.textContent).not.toContain('through Anthropic API');
    await press('Use recommended model');
    await vi.waitFor(() => expect(el.textContent).toContain('Step 4 of 4'));
    expect(calls.filter((c) => c.cmd === 'save_pc_brain')).toEqual([{ cmd: 'save_pc_brain', args: sol }]);
  });

  it('recommends no brain when a key that is charged per call is all that is ready', async () => {
    const { el, calls, find } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'brain' },
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [key], models: [opus], recommended_brain: null },
    });
    await vi.waitFor(() => expect(find('Save and continue')).toBeDefined());
    // Finding a key gives no leave to spend: nothing is recommended, and no button saves it in one press.
    expect(el.textContent).not.toContain('Recommended:');
    expect(find('Use recommended model')).toBeUndefined();
    // The person can still choose it themselves.
    const [model, connection] = [...el.querySelectorAll<HTMLSelectElement>('.pn-brain-picker select')];
    expect([...(model?.options ?? [])].map((o) => o.value)).toContain('claude-opus-5-5');
    expect(connection).toBeDefined();
    expect(calls.some((c) => c.cmd === 'save_pc_brain')).toBe(false);
  });

  it('shows each type of task with its pair and keeps a saved override', async () => {
    const frontend = route({ fallback: viaClaude, fallback_options: [claudeOption] });
    const { el, calls, press } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'workers' },
      pc_setup_checks: checks,
      pc_setup_connections: {
        connections: [codex, claude],
        workers: [frontend, route({ role: 'review', label: 'Review' })],
        worker_models: workerModels,
      },
      save_pc_worker: {
        workers: [{ ...frontend, effort: 'high', personal: { model: null, effort: 'high', fallback: null } }],
      },
      recent_projects: [],
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Highest frontend ranking'));
    const of = (role: string) => el.querySelector(`.dt-home-row[data-role="${role}"]`);
    expect(of('frontend')?.querySelector('.dt-setup-route')?.textContent).toBe('GPT-6.1 Sol · Codex · medium effort');
    expect(of('frontend')?.querySelector('.dt-setup-fallback')?.textContent).toBe(
      'Fallback model: Claude Sonnet 5.5 · Claude Code · medium effort',
    );
    expect(of('frontend')?.querySelector('.dt-home-status')?.textContent).toBe('Auto');
    // One route only: said so, with the reason, and setup can still finish.
    expect(of('review')?.querySelector('.dt-setup-fallback')?.textContent).toBe(
      'Fallback model: No fallback available',
    );
    expect(of('review')?.textContent).toContain('Only Codex can run this type of task now.');
    const details = el.querySelector<HTMLDetailsElement>('.dt-setup-overrides');
    if (!details) throw new Error('no overrides');
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
    // Model, Effort, then Fallback model: the order the controls are in.
    const labels = [...details.querySelectorAll('.pn-worker-preference')][0]?.querySelectorAll('label');
    expect([...(labels ?? [])].map((l) => l.textContent)).toEqual(['Model', 'Effort', 'Fallback model']);
    const effort = details.querySelectorAll<HTMLSelectElement>('select')[1];
    if (!effort) throw new Error('no effort control');
    effort.value = 'high';
    effort.dispatchEvent(new Event('change'));
    await press('Save preference');
    await vi.waitFor(() => expect(el.textContent).toContain('Your choice'));
    expect(calls).toContainEqual({
      cmd: 'save_pc_worker',
      args: { role: 'frontend', model: null, effort: 'high', fallback: 'auto' },
    });
    expect(el.querySelector<HTMLDetailsElement>('.dt-setup-overrides')?.open).toBe(true);
    await press('Finish setup');
    await vi.waitFor(() => expect(el.textContent).toContain('Recent projects'));
  });

  it('sends the chosen fallback on quota in the spelling the shell takes: wait, a route, automatic', async () => {
    const frontend = route({ fallback: viaClaude, fallback_options: [claudeOption] });
    const { el, press, called } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'workers' },
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [codex, claude], workers: [frontend], worker_models: workerModels },
      // The scan answers with what it was told, as `friday hosts worker` does.
      save_pc_worker: (args?: Record<string, unknown>) => {
        const sent = String(args?.fallback);
        const personal =
          sent === 'wait'
            ? { model: null, effort: null, fallback: { mode: 'wait' } }
            : sent === 'auto'
              ? null
              : { model: null, effort: null, fallback: { mode: 'route', ...claudeOption } };
        return { workers: [{ ...frontend, fallback: sent === 'wait' ? { kind: 'wait' } : viaClaude, personal }] };
      },
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Highest frontend ranking'));
    const fallback = () => {
      const control = el.querySelectorAll<HTMLSelectElement>('.dt-setup-overrides select')[2];
      if (!control) throw new Error('no fallback control');
      return control;
    };
    expect([...fallback().options].map((o) => [o.value, o.textContent])).toEqual([
      ['auto', 'Auto'],
      ['wait', 'Wait for primary'],
      ['route:claude-sonnet-5-5@claude-code', 'Claude Sonnet 5.5 · Claude Code'],
    ]);
    expect(fallback().value).toBe('auto');
    const choose = async (value: string) => {
      const before = fallback();
      before.value = value;
      before.dispatchEvent(new Event('change'));
      await press('Save preference');
      await vi.waitFor(() => expect(called('save_pc_worker').at(-1)?.args?.fallback).toBe(value));
      // The controls are built again from the answer, and show what was saved.
      await vi.waitFor(() => expect(fallback()).not.toBe(before));
      expect(fallback().value).toBe(value);
    };
    await choose('wait');
    expect(el.querySelector('.dt-setup-fallback')?.textContent).toBe('Fallback model: Wait for primary');
    expect(el.querySelector('.dt-home-row[data-role] .dt-home-status')?.textContent).toBe('Your choice');
    await choose('route:claude-sonnet-5-5@claude-code');
    await choose('auto');
    expect(called('save_pc_worker').map((c) => c.args)).toEqual([
      { role: 'frontend', model: null, effort: null, fallback: 'wait' },
      { role: 'frontend', model: null, effort: null, fallback: 'route:claude-sonnet-5-5@claude-code' },
      { role: 'frontend', model: null, effort: null, fallback: 'auto' },
    ]);
  });

  it('keeps a saved fallback that can no longer run, shown as unavailable and sent as it was', async () => {
    const stale = route({
      fallback: {
        kind: 'none',
        reason: 'Claude Sonnet 5.5 through Claude Code cannot run this type of task now. Choose another fallback.',
      },
      personal: {
        model: null,
        effort: null,
        fallback: { mode: 'route', model: 'claude-sonnet-5-5', connection: 'claude-code' },
      },
    });
    const { el, calls, press } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'workers' },
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [codex], workers: [stale], worker_models: workerModels },
      save_pc_worker: { workers: [stale] },
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Highest frontend ranking'));
    expect(el.querySelector('.dt-setup-fallback')?.textContent).toBe('Fallback model: No fallback available');
    expect(el.textContent).toContain('cannot run this type of task now');
    const control = el.querySelectorAll<HTMLSelectElement>('.dt-setup-overrides select')[2];
    expect(control?.value).toBe('route:claude-sonnet-5-5@claude-code');
    expect(control?.selectedOptions[0]?.textContent).toBe('Claude Sonnet 5.5 · Claude Code · Unavailable');
    await press('Save preference');
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        cmd: 'save_pc_worker',
        args: { role: 'frontend', model: null, effort: null, fallback: 'route:claude-sonnet-5-5@claude-code' },
      }),
    );
  });

  it('says Set in editor where the tool sets the effort, for the primary and for the fallback', async () => {
    const cursor = route({
      model: 'cursor-default',
      connection: 'cursor',
      effort: null,
      effort_host_controlled: true,
      fallback: {
        ...viaClaude,
        model: 'gemini-4-argon',
        model_label: 'Gemini 4 Argon',
        connection: 'gemini',
        connection_label: 'Gemini CLI',
        effort: null,
        effort_host_controlled: true,
        metered: true,
      },
    });
    const { el } = runHome({
      pc_setup_preferences: { complete: false, disabled_connections: [], step: 'workers' },
      pc_setup_checks: checks,
      pc_setup_connections: { connections: [codex], workers: [cursor], worker_models: workerModels },
    });
    await vi.waitFor(() => expect(el.querySelector('.dt-setup-route')).not.toBeNull());
    expect(el.querySelector('.dt-setup-route')?.textContent).toBe('cursor-default · Cursor CLI · effort set in editor');
    expect(el.querySelector('.dt-setup-fallback')?.textContent).toBe(
      'Fallback model: Gemini 4 Argon · Gemini CLI · effort set in editor · Charged per use',
    );
    expect(el.querySelector('.dt-setup-overrides .field-hint')?.textContent).toContain('Set in editor');
  });

  it('has one main action on every view', async () => {
    const { el, press, main, find, title } = runHome({
      pc_setup_checks: checks,
      pc_setup_connections: scan,
      recent_projects: [recent],
    });
    // While it loads, when it has loaded, and on each of the four screens.
    expect(main().length).toBeLessThanOrEqual(1);
    await vi.waitFor(() => expect(find('Use recommended setup')?.disabled).toBe(false));
    expect(main()).toHaveLength(1);
    await press('Review each step');
    for (const [heading, next] of [
      ['Check this PC', 'Continue'],
      ['Connect your agents', 'Continue'],
      ['Choose a planning model', 'Set up later'],
      ['Review models and agents', 'Finish setup'],
    ] as const) {
      await vi.waitFor(() => expect(title()).toBe(heading));
      expect(main().map((b) => b.textContent)).toEqual([next]);
      // The actions come last in the view, after everything that scrolls.
      expect(el.querySelector('.dt-setup')?.lastElementChild?.contains(main()[0] ?? null)).toBe(true);
      await press(next);
    }
    await vi.waitFor(() => expect(el.textContent).toContain(recent.root));
    expect(main().map((b) => b.textContent)).toEqual(['Open folder…']);
  });
});

describe('a finished setup, reviewed from Home', () => {
  const finished = { complete: true, disabled_connections: [] };

  it('opens the summary with a way into each part, and saves nothing by looking', async () => {
    const { el, calls, click, press, find, main, title, saves } = runHome({
      pc_setup_preferences: finished,
      pc_setup_checks: checks,
      pc_setup_connections: { ...scan, brain: sol },
      recent_projects: [recent],
    });
    await vi.waitFor(() => expect(el.textContent).toContain(recent.root));
    // Home itself checks nothing until asked.
    expect(calls.every(({ cmd }) => cmd !== 'pc_setup_checks' && cmd !== 'pc_setup_connections')).toBe(true);
    click('Review setup');
    await vi.waitFor(() => expect(el.querySelector('.dt-sum-pairs')).not.toBeNull());
    expect(title()).toBe('Review setup');
    expect(document.activeElement).toBe(el.querySelector('.dt-setup-title'));
    expect(main().map((b) => b.textContent)).toEqual(['Back to Home']);
    expect(find('Use recommended setup')).toBeUndefined();
    expect(find('Review each step')).toBeUndefined();
    expect(el.textContent).toContain(NO_SPENDING);
    expect(el.textContent).toContain('GPT-6.1 Sol through Codex');
    expect(el.textContent).toContain('Your saved choice.');
    expect(el.querySelector('.dt-setup-count')?.textContent).toBe('Your setup in 4 parts');
    // Every part has its own way in, each with its own name.
    const ways = [...el.querySelectorAll('.dt-sum-change')].map((b) => [b.textContent, b.getAttribute('aria-label')]);
    expect(ways).toEqual([
      ['Details', 'Details of this PC’s checks'],
      ['Change', 'Change connections'],
      ['Change', 'Change planning model'],
      ['Change', 'Change models and agents'],
    ]);
    for (const [name, heading] of [
      ['Details of this PC’s checks', 'Check this PC'],
      ['Change connections', 'Connect your agents'],
      ['Change planning model', 'Choose a planning model'],
      ['Change models and agents', 'Review models and agents'],
    ] as const) {
      await press(name);
      await vi.waitFor(() => expect(title()).toBe(heading));
      expect(document.activeElement?.textContent).toBe(heading);
      // A screen of a finished setup has one way on: back where it was opened from.
      expect(main().map((b) => b.textContent)).toEqual(['Back to summary']);
      expect(find('Back')).toBeUndefined();
      await press('Back to summary');
      await vi.waitFor(() => expect(title()).toBe('Review setup'));
    }
    await press('Back to Home');
    await vi.waitFor(() => expect(el.textContent).toContain(recent.root));
    expect(document.activeElement?.textContent).toBe('Friday');
    expect(saves()).toEqual([]);
    expect(calls.every(({ cmd }) => !cmd.startsWith('save_'))).toBe(true);
  });

  it('saves a change where it is made, and stays on the screen', async () => {
    const { el, click, press, find, called, title } = runHome({
      pc_setup_preferences: finished,
      pc_setup_checks: checks,
      pc_setup_connections: scan,
      recent_projects: [],
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Recent projects'));
    click('Review setup');
    await vi.waitFor(() => expect(el.textContent).toContain('Recommended, not saved yet. Select Change to save it.'));
    await press('Change planning model');
    // Nothing to move on to here: the save button says only what it does.
    await vi.waitFor(() => expect(find('Save planning model')).toBeDefined());
    expect(find('Save and continue')).toBeUndefined();
    await press('Use recommended model');
    await vi.waitFor(() => expect(el.textContent).toContain('Current planning model: GPT-6.1 Sol through Codex.'));
    expect(title()).toBe('Choose a planning model');
    expect(el.querySelector('[role="status"]')?.textContent).toBe('Planning model saved.');
    expect(called('save_pc_brain')).toEqual([{ cmd: 'save_pc_brain', args: sol }]);
    // No resume point is saved for a setup that is already finished.
    expect(called('save_pc_setup_preferences')).toEqual([]);
    await press('Back to summary');
    await vi.waitFor(() => expect(el.textContent).toContain('Your saved choice.'));
  });

  it('rescans from Home on the tools screen, and comes straight back', async () => {
    const { el, click, press, find, main, called, title, saves } = runHome({
      pc_setup_preferences: finished,
      pc_setup_checks: checks,
      pc_setup_connections: scan,
      recent_projects: [recent],
    });
    await vi.waitFor(() => expect(el.textContent).toContain(recent.root));
    click('Rescan agents');
    await vi.waitFor(() => expect(el.querySelector('input[aria-label="Enable Codex"]')).not.toBeNull());
    expect(title()).toBe('Connect your agents');
    expect(called('pc_setup_connections')).toHaveLength(1);
    expect(main().map((b) => b.textContent)).toEqual(['Back to Home']);
    await press('Refresh');
    await vi.waitFor(() => expect(called('pc_setup_connections')).toHaveLength(2));
    // The summary is one step away, and its screens then come back to it.
    await press('View summary');
    await vi.waitFor(() => expect(title()).toBe('Review setup'));
    await press('Change connections');
    await vi.waitFor(() => expect(find('Back to summary')).toBeDefined());
    await press('Back to summary');
    await press('Back to Home');
    await vi.waitFor(() => expect(el.textContent).toContain(recent.root));
    expect(saves()).toEqual([]);
  });

  it('offers the runtime fix on the summary and carries it to Home', async () => {
    const { el, calls, click, press } = runHome({
      pc_setup_preferences: finished,
      pc_setup_checks: { ...checks, node_version: null, node_supported: false },
      recent_projects: [],
    });
    await vi.waitFor(() => expect(el.textContent).toContain('Recent projects'));
    expect(calls.every(({ cmd }) => cmd !== 'pc_setup_checks')).toBe(true);
    click('Review setup');
    await vi.waitFor(() => expect(el.textContent).toContain('Install Node.js'));
    // What needs fixing comes first.
    expect(el.querySelector('.dt-home-row strong')?.textContent).toBe('Node.js');
    click('Install Node.js');
    expect(calls).toContainEqual({ cmd: 'pc_setup_download', args: { tool: 'node' } });
    // Nothing was looked for, so there is no part to change yet.
    expect(calls.every(({ cmd }) => cmd !== 'pc_setup_connections')).toBe(true);
    expect(el.querySelector('[aria-label="Change connections"]')).toBeNull();
    // A finished setup reviewed from Home saves no resume point.
    expect(calls.every(({ cmd }) => cmd !== 'save_pc_setup_preferences')).toBe(true);
    await press('Back to Home');
    await vi.waitFor(() => expect(el.textContent).toContain('Before you open a project'));
    expect(el.textContent).toContain('Install Node.js');
  });
});

describe('Home', () => {
  it('puts Open Folder first, the recent projects in the main area, and setup in the sidebar', async () => {
    const gone = { root: 'E:/old/site', name: 'Old site', current: false, running: false, missing: true };
    const live = { root: 'D:/projects/api', name: 'API', current: false, running: true, missing: false };
    const { el, calls, main } = runHome({
      pc_setup_preferences: { complete: true, disabled_connections: [] },
      recent_projects: [recent, live, gone],
    });
    await vi.waitFor(() => expect(el.textContent).toContain(recent.root));
    expect(el.dataset.view).toBe('home');
    expect(el.querySelector('.dt-home-bar h1')?.textContent).toBe('Friday');
    expect(main().map((b) => b.textContent)).toEqual(['Open folder…']);
    // The first button of the main area is the main action.
    expect(el.querySelector('.dt-home-main button')).toBe(main()[0]);
    const side = el.querySelector('nav[aria-label="Home"]');
    expect([...(side?.querySelectorAll('[role="group"]') ?? [])].map((g) => g.getAttribute('aria-label'))).toEqual([
      'Projects',
      'Setup',
    ]);
    expect([...(side?.querySelectorAll('button') ?? [])].map((b) => b.textContent)).toEqual([
      'Recent projects',
      'Review setup',
      'Rescan agents',
    ]);
    expect(side?.querySelector('[aria-current="page"]')?.textContent).toBe('Recent projects');
    const rows = [...el.querySelectorAll<HTMLButtonElement>('.dt-home-main .dt-home-recent')];
    expect(rows.map((r) => [r.querySelector('strong')?.textContent, r.disabled])).toEqual([
      ['Shop', false],
      ['API', false],
      ['Old site', true],
    ]);
    expect(rows[1]?.textContent).toContain('Running');
    // A folder that is gone is shown, said to be unavailable, and cannot be opened.
    expect(rows[2]?.textContent).toContain('Folder not found');
    rows[2]?.click();
    // One click reopens a project.
    rows[0]?.click();
    await vi.waitFor(() => expect(calls).toContainEqual({ cmd: 'open_recent_project', args: { root: recent.root } }));
    expect(calls.filter((c) => c.cmd === 'open_recent_project')).toHaveLength(1);
    // The sidebar's entry leads to the list.
    const entry = () => el.querySelector<HTMLButtonElement>('nav[aria-label="Home"] button');
    await vi.waitFor(() => expect(entry()?.disabled).toBe(false));
    entry()?.click();
    expect(document.activeElement?.id).toBe('dt-home-recents');
  });

  it('says what opening a folder leads to until a first project was opened (2026-12-10)', async () => {
    const first = runHome({
      pc_setup_preferences: { complete: true, disabled_connections: [] },
      recent_projects: [],
    });
    await vi.waitFor(() => expect(first.el.textContent).toContain('No recent projects yet.'));
    const panel = first.el.querySelector('[aria-labelledby="dt-home-steps"]');
    expect(panel?.querySelector('h2')?.textContent).toBe('How Friday works');
    expect(Array.from(panel?.querySelectorAll('ol > li strong') ?? []).map((x) => x.textContent)).toEqual([
      'Open a folder',
      'Ask, Do or Plan in Chat',
      'Review and merge',
    ]);
    expect(panel?.textContent).toContain(
      'A folder without Git works for Ask. For Do and Plan, Friday offers to initialize a Git repository.',
    );
    // Before the list is loaded, and once a project was opened, Home keeps to the projects.
    const loading = runHome({
      pc_setup_preferences: { complete: true, disabled_connections: [] },
      recent_projects: () => new Promise(() => undefined),
    });
    await vi.waitFor(() => expect(loading.el.textContent).toContain('Loading recent projects…'));
    expect(loading.el.querySelector('[aria-labelledby="dt-home-steps"]')).toBeNull();
    const used = runHome({
      pc_setup_preferences: { complete: true, disabled_connections: [] },
      recent_projects: [{ name: 'shop', root: 'C:/code/shop', running: false, missing: false }],
    });
    await vi.waitFor(() => expect(used.el.textContent).toContain('C:/code/shop'));
    expect(used.el.querySelector('[aria-labelledby="dt-home-steps"]')).toBeNull();
  });

  it('shows why a folder did not open, beside the buttons', async () => {
    const { el, click, alertText } = runHome({
      pc_setup_preferences: { complete: true, disabled_connections: [] },
      recent_projects: [],
      choose_project_folder: () => {
        throw new Error('That folder cannot be opened');
      },
    });
    await vi.waitFor(() => expect(el.textContent).toContain('No recent projects yet. Folders you open appear here.'));
    click('Open folder…');
    await vi.waitFor(() => expect(alertText()).toContain('That folder cannot be opened'));
    expect(el.querySelector('.dt-home-main [role="alert"]')).not.toBeNull();
  });
});

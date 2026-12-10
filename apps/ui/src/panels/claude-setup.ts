/**
 * Claude Code in VS Code (plan §5.10, §7.7): preview every file `harness config claude-code`
 * would write (and whether git tracks it), apply it on confirm, say whether it is connected and
 * what needs attention (setup-checks.ts), then the steps in VS Code: open the folder, accept the folder-trust and MCP prompts, type
 * `/friday start`.
 */
import type { ClaudeSetupChange, ClaudeSetupPlan, ClaudeSetupResult } from '@friday/protocol';
import { visible } from '../model/text.js';
import type { AppContext, Component, ModalRequest } from '../shell/context.js';
import { button, h, replace } from '../ui/dom.js';
import { icon } from '../ui/svg.js';
import {
  actWithError,
  agentText,
  badge,
  copyLine,
  field,
  input,
  note,
  panel,
  pathText,
  plain,
  refusalText,
  section,
  Teardown,
} from './common.js';
import { doctorTone, setupChecksView } from './setup-checks.js';
import { AGENT_KEY_RE } from './start-agent.js';

export { doctorTone };

export const DEFAULT_SETUP_KEY = 'dev-1';

/** The confirmation's lines: tracked files are named, since they change for everyone who pulls. */
export function applyWarning(changes: readonly ClaudeSetupChange[], host = 'Claude Code'): string[] {
  const tracked = changes.filter((c) => c.tracked);
  const lines = [
    `Friday writes ${changes.length === 1 ? '1 file' : `${changes.length} files`} for ${host} in this project.`,
  ];
  if (tracked.length) {
    lines.push(`Git tracks ${tracked.length === 1 ? 'this one' : 'these'}, so the change shows in your next commit:`);
    for (const c of tracked) lines.push(`  ${visible(c.path)}`);
  } else lines.push('None of them is tracked by Git.');
  return lines;
}

/** What happens to a file ("create", "update"), as a label: its first letter raised. */
function actionWord(action: string): string {
  const word = plain(action, 30) || 'change';
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** One file of a setup plan: what happens to it, whether git tracks it, and its diff. */
export function changeView(c: ClaudeSetupChange): HTMLElement {
  return h(
    'li',
    { class: 'pn-item pn-change' },
    h(
      'div',
      { class: 'row' },
      badge(actionWord(c.action), 'info'),
      pathText(c.path, 'pn-grow'),
      c.tracked ? badge('Tracked by Git', 'warn') : badge('Not tracked', 'muted'),
    ),
    c.note ? h('div', { class: 'muted' }, plain(c.note, 600)) : null,
    c.diff ? agentText(c.diff, 'pre') : null,
  );
}

export function claudeSetupModal(
  ctx: AppContext,
  _request: ModalRequest,
  close: () => void,
): Component & { title: string; size: 'md' } {
  const td = new Teardown();
  let plan: ClaudeSetupPlan | null = null;
  let busy = false;

  const key = input({ class: 'input mono', value: DEFAULT_SETUP_KEY, maxLength: 64 });
  const keyField = field('Agent key', key, { hint: 'The agent this Claude Code session works as.' });
  const previewBtn = button([icon('eye', 14), 'Preview'], () => void preview(), { class: 'btn' });
  const applyBtn = button([icon('check', 14), 'Apply'], () => void apply(), {
    class: 'btn btn-primary',
    disabled: true,
  });
  const planBox = h('div', { class: 'pn-setup-plan', aria: { live: 'polite' } });
  const resultBox = h('div', { class: 'pn-setup-result', aria: { live: 'polite' } });
  const serverError = h('div', { class: 'field-error pn-server-error', hidden: true, role: 'alert' });

  key.addEventListener('input', () => {
    plan = null;
    replace(planBox);
    update();
  });

  function agentKey(): string {
    return key.value.trim();
  }

  function update() {
    const ok = AGENT_KEY_RE.test(agentKey());
    keyField.setError(
      ok || !agentKey() ? null : 'Use lowercase letters, digits and dashes, starting with a letter or digit.',
    );
    previewBtn.disabled = busy || !ok;
    applyBtn.disabled = busy || !ok || !plan;
  }

  function showServer(message: string | null) {
    serverError.hidden = !message;
    serverError.textContent = message ?? '';
  }

  function renderPlan(p: ClaudeSetupPlan) {
    const changes = Array.isArray(p.changes) ? p.changes : [];
    replace(
      planBox,
      p.claude_code
        ? h('div', { class: 'muted' }, `Claude Code ${plain(p.claude_code.version, 40)} found.`)
        : h(
            'div',
            { class: 'hidden-warning' },
            'Friday didn’t find Claude Code on this computer. Install it before the VS Code steps.',
          ),
      p.applied ? note('This setup is already applied. Applying again rewrites the same files.') : null,
      changes.length === 0
        ? h('div', { class: 'muted' }, 'Nothing to change.')
        : h('ul', { class: 'pn-list pn-changes-files' }, changes.map(changeView)),
    );
  }

  async function preview() {
    if (busy) return;
    busy = true;
    showServer(null);
    update();
    const k = agentKey();
    const r = await actWithError(
      ctx,
      'Couldn’t preview the setup',
      () => ctx.api.claudeSetupPlan(k),
      (e) => showServer(refusalText(e)),
    );
    busy = false;
    if (td.done) return;
    plan = r ?? null;
    if (plan) renderPlan(plan);
    update();
  }

  async function apply() {
    if (busy || !plan) return;
    const ok = await ctx.confirm({
      title: 'Apply the Claude Code setup?',
      body: applyWarning(Array.isArray(plan.changes) ? plan.changes : []),
      confirmLabel: 'Apply',
    });
    if (!ok || td.done) return;
    busy = true;
    showServer(null);
    update();
    const k = agentKey();
    const r = await actWithError(
      ctx,
      'Couldn’t apply the setup',
      () => ctx.api.claudeSetupApply(k),
      (e) => showServer(refusalText(e)),
      'Claude Code is set up',
    );
    busy = false;
    if (td.done) return;
    update();
    if (r) renderResult(r);
  }

  function renderResult(r: ClaudeSetupResult) {
    const root = ctx.store.select('board')?.project.root ?? '';
    replace(
      resultBox,
      section('Connection status', setupChecksView(r.doctor, 'Claude Code')),
      section(
        'Next, in VS Code',
        h(
          'ol',
          { class: 'pn-steps' },
          h(
            'li',
            null,
            'Open this project folder in VS Code',
            root ? [': ', pathText(root)] : '.',
            root
              ? button('Open in VS Code', () => ctx.platform.openInEditor(root), { class: 'btn btn-ghost pn-link' })
              : null,
          ),
          h('li', null, 'Accept the folder-trust prompt, then the prompt that asks to use the MCP server "friday".'),
          h('li', null, 'In the Claude Code panel, type:', copyLine(ctx, '/friday start', 'start command')),
        ),
        note(
          `Claude Code then works as ${visible(agentKey())}. It appears in the Agents list as “Connected from VS Code”.`,
        ),
        // Its own prompts stay its own (2026-11-17): a person who expected Friday's approvals alone
        // met a second question before every edit, and nothing here had said so.
        note(
          'Claude Code keeps its own permission prompts. It may still ask you before an edit or a command, in its panel, until you allow that there. Friday checks its actions either way.',
        ),
      ),
    );
    if (r.plan) renderPlan(r.plan);
  }

  const el = panel(
    'pn-claude-setup',
    note(
      'Friday writes Claude Code’s project settings so that a session you open in VS Code works through Friday. It takes its tasks from Friday, and Friday monitors and checks its actions. Preview first. Nothing changes until you apply.',
    ),
    keyField.el,
    h('div', { class: 'pn-actions pn-actions-start' }, previewBtn, applyBtn),
    serverError,
    planBox,
    resultBox,
    h(
      'div',
      { class: 'pn-actions' },
      button('Close', () => close(), { class: 'btn btn-ghost' }),
    ),
  );
  update();

  return {
    title: 'Set up Claude Code in VS Code',
    size: 'md',
    el,
    destroy() {
      td.run();
      el.remove();
    },
  };
}

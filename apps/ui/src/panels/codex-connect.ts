/**
 * Connect a Codex you open (2026-12-03): preview every file `harness config codex` would write (and
 * whether git tracks it), apply it on confirm, then the steps left in Codex: open the folder, trust
 * it, approve Friday's hooks (`/hooks`), allow Friday's tools, and say "take your Friday task".
 *
 * The Codex Friday starts for its tasks needs none of this: it runs in Friday's own copies of the
 * project, without the project's `.codex` files. This dialog is for a Codex its person works in,
 * in the VS Code extension, the Codex app or a terminal.
 */
import type { CodexConnectPlan, UiSnapshot } from '@friday/protocol';
import { visible } from '../model/text.js';
import type { AppContext, Component, ModalRequest } from '../shell/context.js';
import { button, h, replace } from '../ui/dom.js';
import { icon } from '../ui/svg.js';
import { applyWarning, changeView } from './claude-setup.js';
import { actWithError, copyLine, field, input, note, panel, refusalText, section, Teardown } from './common.js';
import { AGENT_KEY_RE } from './start-agent.js';

/** The name a Codex its person opens works under: never `codex-1`, which a Codex Friday starts uses. */
export const CODEX_CONNECT_KEY = 'codex-ide-1';

/** What the person says in Codex to take a task: Codex has no /friday command. */
export const CODEX_FIRST_PROMPT = 'take your Friday task';

/** What Friday cannot see in a Codex its person opens, said before anything is written. */
export const CODEX_LIMITS_NOTE =
  'Friday’s hooks deny what Friday’s permissions forbid and leave everything else to Codex’s own approvals. Codex can’t ask you from a hook, so anything that needs your approval is denied there and asked in Friday instead. It passes once you approve. Codex’s own web search runs no hook, so Friday can’t check it. If Friday’s hook itself fails (it crashes or takes too long), Codex goes ahead with the step.';

/** The names other agents already work under: a Codex under one of them could take no task. */
export function codexNamesTaken(board: UiSnapshot | null): Set<string> {
  const mine = new Set(
    (board?.harnesses ?? []).filter((x) => x.vendor === 'codex' && x.attach_mode === 'attach').map((x) => x.harness_id),
  );
  const taken = new Set<string>();
  for (const a of board?.agents ?? []) {
    if (a.status === 'TERMINATED') continue;
    if (a.harness_id && mine.has(a.harness_id)) continue;
    taken.add(a.agent_key);
  }
  return taken;
}

export function codexConnectModal(
  ctx: AppContext,
  _request: ModalRequest,
  close: () => void,
): Component & { title: string; size: 'md' } {
  const td = new Teardown();
  let plan: CodexConnectPlan | null = null;
  let busy = false;

  const key = input({ class: 'input mono', value: CODEX_CONNECT_KEY, maxLength: 64 });
  const keyField = field('Agent key', key, {
    hint: 'The name this Codex uses in Friday. A Codex that Friday starts has its own.',
  });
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

  const agentKey = () => key.value.trim();

  function update() {
    const shaped = AGENT_KEY_RE.test(agentKey());
    const taken = shaped && codexNamesTaken(ctx.store.select('board')).has(agentKey());
    const ok = shaped && !taken;
    keyField.setError(
      taken
        ? `${visible(agentKey())} is already used by another agent. Choose another name, or the two can’t both take tasks.`
        : shaped || !agentKey()
          ? null
          : 'Use lowercase letters, digits and dashes, starting with a letter or digit.',
    );
    previewBtn.disabled = busy || !ok;
    applyBtn.disabled = busy || !ok || !plan;
  }

  function showServer(message: string | null) {
    serverError.hidden = !message;
    serverError.textContent = message ?? '';
  }

  function renderPlan(p: CodexConnectPlan) {
    const changes = Array.isArray(p.changes) ? p.changes : [];
    replace(
      planBox,
      p.applied ? note('This setup is applied.') : null,
      changes.length === 0
        ? h('div', { class: 'muted' }, 'Nothing to change. Everything is already in place.')
        : h('ul', { class: 'pn-list pn-changes-files' }, changes.map(changeView)),
    );
  }

  const failed = (e: { code: string | null; message: string }) => showServer(refusalText(e));

  async function preview() {
    if (busy) return;
    busy = true;
    showServer(null);
    update();
    const k = agentKey();
    const r = await actWithError(ctx, 'Couldn’t preview the setup', () => ctx.api.codexConnectPlan(k), failed);
    busy = false;
    if (td.done) return;
    plan = r ?? null;
    if (plan) renderPlan(plan);
    update();
  }

  async function apply() {
    if (busy || !plan) return;
    const ok = await ctx.confirm({
      title: 'Apply the Codex setup?',
      body: applyWarning(Array.isArray(plan.changes) ? plan.changes : [], 'Codex'),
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
      () => ctx.api.codexConnectApply(k),
      failed,
      'Codex is set up',
    );
    busy = false;
    if (td.done) return;
    update();
    if (r) {
      renderPlan(r);
      renderSteps();
    }
  }

  function renderSteps() {
    const root = ctx.store.select('board')?.project.root ?? '';
    replace(
      resultBox,
      section(
        'Next, in Codex',
        h(
          'ol',
          { class: 'pn-steps' },
          h(
            'li',
            null,
            `Open this project’s own folder in Codex (the VS Code extension, the Codex app, or codex in a terminal started there), not a folder inside it${root ? ':' : '.'}`,
            root ? copyLine(ctx, root, 'folder path') : null,
          ),
          h(
            'li',
            null,
            'Trust the folder when Codex asks. Codex reads a project’s settings and hooks only in a trusted folder.',
          ),
          h(
            'li',
            null,
            'Approve Friday’s hooks. Type /hooks in Codex and trust the friday hooks. Codex asks again only if they change, and Friday keeps them the same across updates.',
          ),
          h(
            'li',
            null,
            'Allow the friday tools when Codex asks, then say this to take your Friday task (each time is one task):',
            copyLine(ctx, CODEX_FIRST_PROMPT, 'first prompt'),
          ),
        ),
        note(
          `Look for ${visible(agentKey())} on the Codex card. “Monitored by Friday” turns to Yes after its first action. Until then, Friday assigns it no tasks. If Codex is already open, start a new chat to load the setup.`,
        ),
      ),
    );
  }

  const el = panel(
    'pn-codex-connect',
    note(
      'Friday writes Codex’s project files (its hooks in .codex/hooks.json, Friday’s tools in .codex/config.toml, and Friday’s guidance in AGENTS.md) so a Codex you open on this folder works through Friday. Preview first. Nothing changes until you apply.',
    ),
    note(CODEX_LIMITS_NOTE),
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
    title: 'Connect your Codex',
    size: 'md',
    el,
    destroy() {
      td.run();
      el.remove();
    },
  };
}

/**
 * The verification panel (plan §7.5, FD-29): what the agent claims, what changed, where the two
 * disagree, and the ways to decide: run the project's checks (or, with none configured, Friday's
 * own scope and credential checks), or record a manual result that skips every check. It also
 * says how to add project checks.
 */
import type { RunView, TaskDiff, VerificationView } from '@friday/protocol';
import { CHECK_WORDS, statusLook, wordsFor } from '../model/status.js';
import type { AppContext, Component, ModalRequest } from '../shell/context.js';
import { openDrawer } from '../shell/context.js';
import { append, button, h, replace } from '../ui/dom.js';
import { duration, humanize, withCode } from '../ui/format.js';
import { icon } from '../ui/svg.js';
import { checkName, checkOutput, findingsList, ranOutOfTime, summaryIsCodes } from './check-details.js';
import {
  agentText,
  errorOf,
  field,
  linkButton,
  note,
  panel,
  pathText,
  plain,
  projectPath,
  section,
  Teardown,
  textarea,
} from './common.js';

/** The daemon's refusal when the folder a task worked in no longer exists (apps/daemon verify.ts). */
export const FOLDER_GONE = /worked in is gone/;

export interface ClaimCheck {
  name: string;
  kind: string;
  command: string | null;
  outcome: string;
  evidence: string | null;
}

/** What an agent said when it claimed the task done (the run's `claim`). */
export interface Claim {
  summary: string;
  changed_paths: string[];
  checks: ClaimCheck[];
  notes: string[];
  risks: string[];
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** Reads a run's claim, which the daemon stores as free JSON; anything malformed is dropped. */
export function readClaim(v: unknown): Claim | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  return {
    summary: text(o.summary) ?? '',
    changed_paths: strings(o.changed_paths),
    checks: (Array.isArray(o.checks) ? o.checks : [])
      .filter((c): c is Record<string, unknown> => !!c && typeof c === 'object')
      .map((c) => ({
        name: text(c.name) ?? 'check',
        kind: text(c.kind) ?? 'other',
        command: text(c.command),
        outcome: text(c.outcome) ?? 'unknown',
        evidence: text(c.evidence),
      })),
    notes: strings(o.notes),
    risks: strings(o.risks),
  };
}

function norm(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '');
}

/** Paths the claim lists that did not change, and changes the claim does not list. */
export function discrepancies(
  claimed: readonly string[],
  changed: readonly string[],
): { claimedUnchanged: string[]; changedUnclaimed: string[] } {
  const c = new Set(claimed.map(norm));
  const d = new Set(changed.map(norm));
  return {
    claimedUnchanged: [...c].filter((p) => !d.has(p)).sort(),
    changedUnclaimed: [...d].filter((p) => !c.has(p)).sort(),
  };
}

/** The changed paths a diff shows (a rename counts both names). */
export function changedPaths(diff: Pick<TaskDiff, 'files'>): string[] {
  return diff.files.flatMap((f) => (f.orig_path ? [f.path, f.orig_path] : [f.path]));
}

/** How "Run checks" is worded (plan FD-29). */
export function checksWording(checks: readonly { name: string; required: boolean }[]): {
  button: string;
  detail: string;
  configured: boolean;
} {
  if (checks.length === 0) {
    return {
      button: 'Run checks',
      detail:
        'Your project has no project checks yet. Friday runs its built-in checks: the agent changed only the files it was given and added no passwords or keys.',
      configured: false,
    };
  }
  const names = checks.map((c) => (c.required ? c.name : `${c.name} (advisory)`)).join(', ');
  return {
    button: 'Run checks',
    detail: `Runs your project checks (${names}), then Friday’s built-in checks: the agent changed only the files it was given and added no passwords or keys.`,
    configured: true,
  };
}

/** What a run of the checks ended as, for its toast: "Checks passed", "Checks failed". */
export function checksToast(status: string): string {
  // "Error" is a check that could not run.
  if (status === 'BLOCKED') return 'Checks couldn’t run';
  return `Checks ${wordsFor(CHECK_WORDS, status).toLowerCase()}`;
}

export const CHECKS_EXAMPLE = [
  'verification:',
  '  checks:',
  '    - name: tests',
  '      kind: test',
  '      command: npm',
  '      args: ["test"]',
].join('\n');

function verificationView(ctx: AppContext, v: VerificationView): HTMLElement {
  const look = v.status === 'PASSED' ? 'badge-good' : v.status === 'FAILED' ? 'badge-danger' : 'badge-info';
  return h(
    'div',
    { class: 'pn-verification' },
    h(
      'div',
      { class: 'row' },
      h('span', { class: `badge ${look}` }, wordsFor(CHECK_WORDS, v.status)),
      h('span', null, plain(v.summary, 300)),
    ),
    v.checks.length
      ? h(
          'ul',
          { class: 'pn-list' },
          v.checks.map((c) =>
            h(
              'li',
              { class: 'pn-item' },
              ranOutOfTime(c)
                ? h('span', { class: 'badge badge-warn' }, 'Timed out')
                : h(
                    'span',
                    {
                      class: `badge ${c.status === 'PASSED' ? 'badge-good' : c.status === 'FAILED' ? 'badge-danger' : 'badge-muted'}`,
                    },
                    wordsFor(CHECK_WORDS, c.status),
                  ),
              h('span', { class: c.origin === 'friday' ? '' : 'mono', title: plain(c.name, 120) }, checkName(c.name)),
              c.required ? null : h('span', { class: 'muted' }, 'Advisory'),
              h('span', { class: 'muted' }, duration(c.duration_ms)),
              c.summary && !summaryIsCodes(c) ? h('span', { class: 'muted pn-grow' }, plain(c.summary, 300)) : null,
              findingsList(c),
              checkOutput(ctx, c.artifact_ref),
            ),
          ),
        )
      : null,
  );
}

function pathList(title: string, paths: readonly string[], tone: 'warn' | 'info'): HTMLElement | null {
  if (paths.length === 0) return null;
  return h(
    'div',
    { class: `pn-discrepancy pn-discrepancy-${tone}`, role: 'note' },
    h('div', { class: 'pn-errors-title' }, title),
    h(
      'ul',
      { class: 'pn-list' },
      paths.slice(0, 50).map((p) => h('li', null, pathText(p))),
    ),
    paths.length > 50 ? h('div', { class: 'muted' }, `and ${paths.length - 50} more`) : null,
  );
}

export function verifyModal(
  ctx: AppContext,
  request: ModalRequest,
  close: () => void,
): Component & { title: string; size: 'md' } {
  const td = new Teardown();
  const taskId = request.id ?? '';
  const board = ctx.store.select('board');
  // The task as the board shows it now: its status moves on while the panel is open.
  let task = board?.tasks.find((t) => t.task_id === taskId) ?? null;
  const run: RunView | undefined = board?.runs[taskId];
  const claim = readClaim(run?.claim);
  let diff: TaskDiff | null = null;
  let diffError: string | null = null;
  let running = false;
  let deciding = false;

  const diffBox = h('div', { class: 'pn-diffstat' }, h('div', { class: 'muted' }, 'Loading changes…'));
  const discrepancyBox = h('div', { class: 'pn-discrepancies' });
  const resultBox = h('div', { class: 'pn-result', aria: { live: 'polite' } });

  // ---- the claim
  const claimSection = section(
    'Agent’s report',
    claim
      ? [
          h('p', { class: 'pn-claim-summary' }, plain(claim.summary, 2000) || 'No summary.'),
          claim.changed_paths.length
            ? h(
                'div',
                null,
                h('div', { class: 'field-label' }, 'Files it reports as changed'),
                h(
                  'ul',
                  { class: 'pn-list' },
                  claim.changed_paths.map((p) => h('li', null, pathText(p))),
                ),
              )
            : h('div', { class: 'muted' }, 'It reports no changed files.'),
          claim.checks.length
            ? h(
                'div',
                null,
                h('div', { class: 'field-label' }, 'Checks it reports running'),
                h(
                  'ul',
                  { class: 'pn-list' },
                  claim.checks.map((c) =>
                    h(
                      'li',
                      { class: 'pn-item pn-claim-check' },
                      h(
                        'span',
                        {
                          class: `badge ${c.outcome === 'passed' ? 'badge-good' : c.outcome === 'failed' ? 'badge-danger' : 'badge-muted'}`,
                        },
                        humanize(plain(c.outcome, 20)),
                      ),
                      h('span', null, plain(c.name, 200)),
                      c.command ? agentText(c.command, 'code') : null,
                      c.evidence ? h('div', { class: 'muted pn-grow' }, plain(c.evidence, 600)) : null,
                    ),
                  ),
                ),
                note('This is the agent’s own report. Only the checks Friday runs count.'),
              )
            : h('div', { class: 'muted' }, 'It reports no checks.'),
          claim.risks.length
            ? h(
                'div',
                null,
                h('div', { class: 'field-label' }, 'Risks it reports'),
                h(
                  'ul',
                  { class: 'pn-list' },
                  claim.risks.map((r) => h('li', null, plain(r, 1000))),
                ),
              )
            : null,
        ]
      : h('div', { class: 'muted' }, 'The agent hasn’t reported finishing this attempt yet.'),
  );

  // ---- the diff and the discrepancies
  const diffSection = section(
    'Changes',
    diffBox,
    linkButton('View diff', () => {
      // A drawer under this dialog takes no input: close first, and let the drawer come back here.
      close();
      openDrawer(ctx, {
        kind: 'diff',
        id: taskId,
        back: { modal: { kind: 'verify', id: taskId }, label: 'Back to review' },
      });
    }),
    discrepancyBox,
  );

  function renderDiff() {
    if (diffError) {
      replace(diffBox, h('div', { class: 'field-error' }, `Couldn’t load the diff. ${diffError}`));
    } else if (diff) {
      const files = diff.files;
      const added = files.reduce((n, f) => n + (f.added ?? 0), 0);
      const removed = files.reduce((n, f) => n + (f.removed ?? 0), 0);
      replace(
        diffBox,
        h(
          'div',
          { class: 'row' },
          h('span', null, `${files.length} ${files.length === 1 ? 'file' : 'files'}`),
          h('span', { class: 'pn-add' }, `+${added}`),
          h('span', { class: 'pn-del' }, `−${removed}`),
          h('span', { class: 'muted' }, `from the ${diff.source === 'none' ? 'paths Friday observed' : diff.source}`),
        ),
        h(
          'ul',
          { class: 'pn-list' },
          files
            .slice(0, 12)
            .map((f) =>
              h(
                'li',
                { class: 'pn-item' },
                h('span', { class: 'badge badge-muted' }, humanize(f.change)),
                pathText(f.path),
                f.binary ? h('span', { class: 'muted' }, 'binary') : null,
                f.protected ? h('span', { class: 'muted' }, 'protected') : null,
                f.added !== null ? h('span', { class: 'pn-add' }, `+${f.added}`) : null,
                f.removed !== null ? h('span', { class: 'pn-del' }, `−${f.removed}`) : null,
              ),
            ),
        ),
        files.length > 12 ? h('div', { class: 'muted' }, `and ${files.length - 12} more in the diff`) : null,
        diff.truncated ? note('The diff is longer than Friday reads at once.') : null,
      );
    }
    renderDiscrepancies();
  }

  function renderDiscrepancies() {
    if (!claim) {
      replace(discrepancyBox);
      return;
    }
    const changed = diff ? changedPaths(diff) : (run?.observed_paths ?? []);
    if (!diff && !run) {
      replace(discrepancyBox);
      return;
    }
    const d = discrepancies(claim.changed_paths, changed);
    if (d.claimedUnchanged.length === 0 && d.changedUnclaimed.length === 0) {
      replace(discrepancyBox, h('div', { class: 'muted' }, 'The agent’s report matches the changes.'));
      return;
    }
    replace(
      discrepancyBox,
      pathList('Reported as changed, but not changed', d.claimedUnchanged, 'warn'),
      pathList('Changed, but not reported', d.changedUnclaimed, 'info'),
    );
  }

  // ---- deciding
  const checks = board?.verification.checks ?? [];
  const wording = checksWording(checks);
  const runBtn = button([icon('play', 14), wording.button], () => void runChecks(), { class: 'btn btn-primary' });
  // Once a result is recorded the panel has done its work; closing shows the board under it.
  const doneBtn = button('Close', () => close(), { class: 'btn btn-primary', hidden: true });
  const runState = h('div', { class: 'muted', aria: { live: 'polite' } });
  const latest = board?.verifications[taskId];

  const noteBox = textarea({ rows: 2, maxLength: 2000, placeholder: 'Reason (saved with the result)' });
  const passBtn = button([icon('check', 14), 'Mark as passed'], () => void manual('passed'), { class: 'btn' });
  const failBtn = button([icon('cross', 14), 'Mark as failed'], () => void manual('failed'), {
    class: 'btn btn-danger',
  });

  const decideSection = section(
    'Checks',
    h('p', null, wording.detail),
    h('div', { class: 'pn-actions pn-actions-start' }, runBtn, doneBtn),
    runState,
    resultBox,
    h(
      'div',
      { class: 'pn-manual' },
      h('div', { class: 'field-label' }, 'Or set the result yourself'),
      note('Mark as passed and Mark as failed skip every check. Nothing runs.'),
      field('Note', noteBox).el,
      h('div', { class: 'pn-actions pn-actions-start' }, passBtn, failBtn),
    ),
  );

  const root = board?.project.root ?? '';
  const howSection = section(
    'Add project checks',
    h(
      'p',
      null,
      'Project checks are commands Friday runs in the task’s worktree. Add them in Settings > Checks, or under verification.checks in .friday/config.yaml, for example:',
    ),
    agentText(CHECKS_EXAMPLE, 'pre'),
    h(
      'div',
      { class: 'pn-actions pn-actions-start' },
      // Where the test, lint and build scripts Friday found in package.json are added with one
      // click (2026-12-10): this section named the page and gave no way to it.
      button('Open Settings > Checks', () => {
        close();
        openDrawer(ctx, { kind: 'settings', tab: 'checks' });
      }),
      button(
        [icon('file', 14), 'Open config.yaml in VS Code'],
        () => ctx.platform.openInEditor(projectPath(root, '.friday/config.yaml')),
        {
          class: 'btn',
          disabled: !root,
        },
      ),
    ),
    note('Friday reloads config.yaml when it changes. New checks apply the next time checks run.'),
  );

  function updateButtons() {
    const verifying = task?.status === 'VERIFYING';
    const decided = task?.status === 'COMPLETED' || task?.status === 'FAILED';
    runBtn.disabled = running || deciding || verifying || decided;
    passBtn.disabled = running || deciding || decided;
    failBtn.disabled = running || deciding || decided;
    doneBtn.hidden = !decided;
    runState.textContent = running
      ? 'Checks are running. This can take a while. You can close this window, and the result will show on the Canvas.'
      : verifying
        ? 'Checks are already running for this task.'
        : '';
  }

  function showResult(v: VerificationView | undefined | null) {
    replace(resultBox, v ? verificationView(ctx, v) : null);
  }

  /**
   * The task's folder was deleted: there is nothing to check, and the refusal named a terminal
   * command. The dialog says so and makes the folder again from the task's branch (2026-11-17).
   */
  function showFolderGone() {
    const again = button(
      'Recreate worktree',
      () => {
        again.disabled = true;
        void ctx
          .act(
            'Couldn’t recreate the worktree',
            () => ctx.api.createWorktree(taskId),
            'Worktree recreated. Run the checks again.',
          )
          .then((r) => {
            if (td.done) return;
            again.disabled = false;
            if (r) replace(resultBox);
          });
      },
      { class: 'btn btn-primary' },
    );
    replace(
      resultBox,
      h(
        'div',
        { class: 'pn-folder-gone', role: 'status' },
        note(
          'The task’s worktree is gone, so there’s nothing to check. What the agent committed is still on the task’s branch. Uncommitted changes are lost.',
        ),
        h('div', { class: 'pn-actions pn-actions-start' }, again),
      ),
    );
  }

  async function runChecks() {
    if (running) return;
    running = true;
    updateButtons();
    let gone = false;
    const r = await ctx.act(
      'Couldn’t run the checks',
      async () => {
        try {
          return await ctx.api.verify(taskId);
        } catch (e) {
          // Said in the dialog, with the way out, in place of a toast that names a command.
          if (!FOLDER_GONE.test(errorOf(e).message)) throw e;
          gone = true;
          return null;
        }
      },
      (x) => (x ? checksToast(x.verification?.status ?? 'PASSED') : ''),
    );
    running = false;
    if (td.done) return;
    updateButtons();
    if (gone) showFolderGone();
    else if (r) {
      showResult(r.verification);
      ctx.refresh();
    }
  }

  async function manual(result: 'passed' | 'failed') {
    if (deciding) return;
    if (result === 'passed') {
      const ok = await ctx.confirm({
        title: 'Mark as passed?',
        body: [
          'This records a pass without running any check.',
          'Friday’s built-in checks (only the files it was given changed, no passwords or keys added) are skipped too.',
        ],
        confirmLabel: 'Mark as passed',
      });
      if (!ok) return;
    }
    deciding = true;
    updateButtons();
    const noteText = noteBox.value.trim();
    const r = await ctx.act(
      result === 'passed' ? 'Couldn’t mark the task as passed' : 'Couldn’t mark the task as failed',
      () => ctx.api.verify(taskId, { result, ...(noteText ? { note: noteText } : {}) }),
      result === 'passed' ? 'Marked as passed (no checks ran)' : 'Marked as failed',
    );
    deciding = false;
    if (td.done) return;
    updateButtons();
    if (r) {
      showResult(r.verification);
      ctx.refresh();
      close();
    }
  }

  const statusPill = h('span', { class: 'pill pn-status' });
  function renderStatus() {
    const status = task ? statusLook(task.status) : null;
    statusPill.hidden = !status;
    statusPill.textContent = status?.label ?? '';
    if (status) statusPill.style.setProperty('--pn-status', status.color);
  }
  renderStatus();
  td.add(
    ctx.store.subscribe('board', (next) => {
      const now = next?.tasks.find((t) => t.task_id === taskId) ?? null;
      if (now?.status === task?.status) return;
      task = now;
      renderStatus();
      updateButtons();
    }),
  );

  const el = panel(
    'pn-verify',
    h(
      'div',
      { class: 'pn-head-line' },
      statusPill,
      h('span', { class: 'pn-task-summary' }, task ? plain(task.summary, 300) : 'This task isn’t on the Canvas.'),
    ),
    claimSection,
    diffSection,
    decideSection,
    howSection,
  );
  if (latest) append(resultBox, h('div', { class: 'field-label' }, 'Latest checks'), verificationView(ctx, latest));
  updateButtons();
  renderDiscrepancies();

  void (async () => {
    try {
      const d = await ctx.api.taskDiff(taskId, true);
      if (td.done) return;
      diff = d && Array.isArray(d.files) ? d : ({ ...(d ?? {}), files: [] } as TaskDiff);
    } catch (e) {
      if (td.done) return;
      const err = errorOf(e);
      diffError = withCode(plain(err.message, 300), err.code);
    }
    renderDiff();
  })();

  return {
    title: 'Review changes',
    size: 'md',
    el,
    destroy() {
      td.run();
      el.remove();
    },
  };
}

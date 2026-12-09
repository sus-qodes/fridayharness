/**
 * The recovery dialog (plan §7.5): `GET tasks/:tid/recovery` assesses the task's last attempt and
 * lists every recovery action with whether it is available, whether Friday recommends it and why;
 * performing one is `POST tasks/:tid/recover {action, reason}`. The assessment holds the request
 * while it inspects the worktree, so the dialog shows progress and never blocks the page.
 */
import type { RecoveryAssessment } from '@friday/protocol';
import type { RecoveryActionName } from '../api/client.js';
import { statusLook, WAITING_REASON } from '../model/status.js';
import { visible } from '../model/text.js';
import type { AppContext, Component, ModalRequest } from '../shell/context.js';
import { button, h, replace, setText } from '../ui/dom.js';
import { cleanText, humanize, plural } from '../ui/format.js';
import { ARMING_TEXT, armDecisions, type Clock } from './arming.js';
import { agentNameOf, errorText, nextId, taskLine } from './common.js';

/** Each recovery: its button, what it does, and what is said once it is done. */
export const RECOVERY_ACTIONS: Record<string, { label: string; explain: string; done: string }> = {
  reconnect: {
    label: 'Wait for session',
    explain: 'The agent’s session may still come back and resume.',
    done: 'Waiting for the session',
  },
  reassign: {
    label: 'Reassign',
    explain: 'Assign the task to another agent. It continues from the saved changes.',
    done: 'Task reassigned',
  },
  restart: {
    label: 'Restart',
    explain: 'Start a new attempt. The earlier changes are saved first.',
    done: 'Task restarted',
  },
  rebind: {
    label: 'Continue in new session',
    explain: 'The agent came back in a new session. The task continues there.',
    done: 'Task continues in the new session',
  },
  needs_human: {
    label: 'Move to Needs input',
    explain: 'The task waits, with a question for you in Needs input.',
    done: 'Task moved to Needs input',
  },
  cancel: {
    label: 'Cancel task',
    explain: 'The task doesn’t run again. Its changes stay saved.',
    done: 'Task canceled',
  },
};

const PERFORMABLE = new Set<string>(['reassign', 'restart', 'rebind', 'needs_human', 'cancel']);

export interface RecoverDialogOptions {
  clock?: Clock;
}

export function recoverDialog(
  ctx: AppContext,
  request: ModalRequest,
  close: () => void,
  opts: RecoverDialogOptions = {},
): Component & { title: string; size: 'md' } {
  const taskId = request.id ?? '';
  const hint = h('div', { class: 'gv-arming-hint', aria: { live: 'polite' } }, ARMING_TEXT);
  const status = h('div', { class: 'gv-status', role: 'status', aria: { live: 'polite' } });
  const content = h(
    'div',
    { class: 'gv-recover-body' },
    h('p', { class: 'muted' }, 'Assessing the task’s last attempt…'),
  );
  const reasonId = nextId('recover-reason');
  const reason = h('input', {
    class: 'input',
    id: reasonId,
    type: 'text',
    maxLength: 500,
    placeholder: 'Why (optional, saved with the recovery)',
  });
  const el = h(
    'div',
    { class: 'gv-modal gv-recover' },
    h('p', { class: 'gv-from' }, taskLine(ctx.store.select('board'), taskId)),
    content,
    h('div', { class: 'field' }, h('label', { class: 'field-label', for: reasonId }, 'Reason'), reason),
    hint,
    status,
  );
  const arming = armDecisions(el, { key: `recover:${taskId}`, hint, ...(opts.clock ? { clock: opts.clock } : {}) });
  let disposed = false;
  let busy = false;

  const perform = async (action: RecoveryActionName, b: HTMLButtonElement): Promise<void> => {
    if (busy) return;
    const look = RECOVERY_ACTIONS[action];
    if (action === 'cancel') {
      const ok = await ctx.confirm({
        title: 'Cancel this task?',
        body: [taskLine(ctx.store.select('board'), taskId), 'A canceled task doesn’t run again.'],
        confirmLabel: 'Cancel task',
        cancelLabel: 'Keep task',
        danger: true,
      });
      if (!ok) return;
    }
    busy = true;
    b.disabled = true;
    setText(status, `${look?.label ?? action}…`);
    const done = look?.done ?? `${humanize(action)} done`;
    const r = await ctx.act(
      `Couldn’t recover the task (${look?.label ?? humanize(action)})`,
      () => ctx.api.recover(taskId, action, reason.value.trim() || undefined),
      (x) => (x.preserved_ref ? `${done}. Earlier changes saved at ${x.preserved_ref}.` : done),
    );
    busy = false;
    b.disabled = false;
    if (disposed) return;
    if (r) {
      ctx.refresh();
      close();
    } else setText(status, '');
  };

  const render = (a: RecoveryAssessment): void => {
    const facts = h(
      'dl',
      { class: 'gv-meta' },
      h(
        'div',
        { class: 'gv-meta-row' },
        h('dt', null, 'Status'),
        // As the board says it, not as the daemon's constants.
        h(
          'dd',
          { title: `${a.task_status}${a.waiting_reason ? ` (${a.waiting_reason})` : ''}` },
          `${statusLook(a.task_status).label}${a.waiting_reason ? ` (${WAITING_REASON[a.waiting_reason] ?? humanize(a.waiting_reason)})` : ''}`,
        ),
      ),
      h('div', { class: 'gv-meta-row' }, h('dt', null, 'Attempts'), h('dd', null, String(a.attempts))),
      a.harness
        ? h(
            'div',
            { class: 'gv-meta-row' },
            h('dt', null, 'Session'),
            h(
              'dd',
              null,
              // The agent by the name every screen gives it; a session without an agent by its id.
              `${a.harness.agent_key ? agentNameOf(ctx.store.select('board'), a.harness.agent_key, 'Agent') : visible(a.harness.harness_id)} · ${humanize(a.harness.status).toLowerCase()}`,
              a.harness.process_alive === false ? ' · its process has ended' : '',
            ),
          )
        : null,
      a.worktree
        ? h(
            'div',
            { class: 'gv-meta-row' },
            h('dt', null, 'Worktree'),
            h(
              'dd',
              { class: 'mono' },
              visible(a.worktree.path),
              ` · ${plural(a.worktree.uncommitted.length, 'uncommitted file')}`,
              a.worktree.commits_since_base !== null ? ` · ${plural(a.worktree.commits_since_base, 'commit')}` : '',
            ),
          )
        : null,
      a.errors.last
        ? h('div', { class: 'gv-meta-row' }, h('dt', null, 'Last error'), h('dd', null, cleanText(a.errors.last)))
        : null,
    );
    const options = h(
      'ul',
      { class: 'gv-options' },
      ...a.options.map((o) => {
        const look = RECOVERY_ACTIONS[o.action] ?? { label: humanize(o.action), explain: '' };
        const can = o.available && PERFORMABLE.has(o.action);
        let perf: HTMLButtonElement | null = null;
        if (can) {
          perf = button(look.label, () => undefined, {
            class: ['btn', 'gv-decide', o.recommended ? 'btn-primary' : '', o.action === 'cancel' ? 'btn-danger' : ''],
          });
          const b = perf;
          perf.addEventListener(
            'click',
            arming.guard(() => void perform(o.action as RecoveryActionName, b)),
          );
          arming.register(perf);
        }
        return h(
          'li',
          { class: ['gv-option', !o.available && 'gv-option-off'], dataset: { action: o.action } },
          h(
            'div',
            { class: 'gv-option-head' },
            h('strong', null, look.label),
            o.recommended ? h('span', { class: 'badge badge-good' }, 'Recommended') : null,
            !o.available ? h('span', { class: 'badge badge-muted' }, 'Not available') : null,
          ),
          look.explain ? h('p', { class: 'field-hint' }, look.explain) : null,
          h('p', { class: 'gv-option-reason' }, cleanText(o.reason)),
          perf,
        );
      }),
    );
    replace(
      content,
      facts,
      a.missing_code ? h('p', { class: 'hidden-warning' }, cleanText(a.missing_code)) : null,
      folderGone(a),
      a.preserved.length
        ? h(
            'p',
            { class: 'field-hint' },
            'Earlier changes are saved at ',
            h('span', { class: 'mono' }, visible(a.preserved.join(', '))),
          )
        : null,
      h('h4', { class: 'section-title' }, 'Recovery options'),
      options,
    );
    arming.check();
  };

  /**
   * The task's folder was deleted (by hand, by a clean-up tool): its committed work is still on the
   * task's branch, and the folder is made again from it (2026-11-17). That was a terminal command,
   * and until it ran the task could be neither verified nor finished.
   */
  const folderGone = (a: RecoveryAssessment): HTMLElement | null => {
    if (!a.worktree || a.worktree.exists || a.worktree.elsewhere) return null;
    const again = button(
      'Recreate worktree',
      () => {
        again.disabled = true;
        void ctx
          .act(
            'Couldn’t recreate the worktree',
            () => ctx.api.createWorktree(taskId),
            'Worktree recreated from the task’s branch',
          )
          .then((r) => {
            if (disposed) return;
            again.disabled = false;
            if (r) load();
          });
      },
      { class: 'btn btn-primary' },
    );
    return h(
      'div',
      { class: 'gv-folder-gone', role: 'status' },
      h(
        'p',
        { class: 'hidden-warning' },
        'The task’s worktree is missing. What the agent committed is still on the task’s branch. Changes it hadn’t committed are lost.',
      ),
      h('div', { class: 'gv-actions' }, again),
    );
  };

  const load = (): void => {
    replace(content, h('p', { class: 'muted' }, 'Assessing the task’s last attempt…'));
    ctx.api.recovery(taskId).then(
      (r) => {
        if (!disposed) render(r.assessment);
      },
      (e: unknown) => {
        if (disposed) return;
        replace(
          content,
          h('p', { class: 'muted' }, `Couldn’t assess the task (${errorText(e)}).`),
          button('Retry', () => load(), { class: 'btn' }),
        );
      },
    );
  };
  if (taskId) load();
  else replace(content, h('p', { class: 'empty' }, 'No task was specified.'));

  return {
    el,
    title: 'Recover task',
    size: 'md',
    destroy(): void {
      disposed = true;
      arming.destroy();
      el.remove();
    },
  };
}

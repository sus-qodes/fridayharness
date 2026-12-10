/**
 * What a project can set up once so finished work takes fewer steps (2026-12-10), offered under the
 * result card where the person meets the extra step, not only in Settings:
 *
 * - **Run checks automatically.** Off in a new project, so every finished task waits for a click
 *   on Run checks. Turning it on is the same act as its switch in Settings > Checks: the setting is
 *   written, and this computer is asked to allow it (`turnOnAutoVerify`). Nothing is in force
 *   before that.
 * - **The project's tests as a check.** Friday reads the test script of package.json and offered it
 *   only in Settings > Checks. Added here by its name (the daemon builds the command from what it
 *   read itself), it is then tried on the project as it is, and the person is told what that found:
 *   a test that fails before any agent changed anything would fail every task, whatever the work.
 *
 * "Don’t show again" is kept per project on this computer. Settings > Checks has both, always.
 */
import type { CheckTrialView, SuggestedProjectCheck } from '../api/client.js';
import { commandLine, trialVerdict } from '../panels/project-checks.js';
import { autoVerification, turnOnAutoVerify } from '../panels/quick-setup.js';
import { type AppContext, openDrawer } from '../shell/context.js';
import { button, h, replace } from '../ui/dom.js';
import { cleanText, truncate } from '../ui/format.js';

export interface SetupOffer {
  readonly el: HTMLElement;
  /** Shows what there is to offer now; false when there is nothing (the element is hidden). */
  sync(): boolean;
  destroy(): void;
}

export interface SetupOfferOptions {
  /** Where "Don’t show again" is kept (tests; default this page's `localStorage`). */
  storage?: Storage | null;
  /** What there is to offer changed by itself (the project's scripts were read). */
  onChange?: () => void;
  /** How often a running trial is read, and for how long at most (tests). */
  trialPollMs?: number;
  trialMaxMs?: number;
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;

export function setupOfferKey(projectId: string): string {
  return `friday.chat.setup-offer.${projectId}`;
}

function storageOf(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

const TRIAL_POLL_MS = 1500;
/** A trial is followed this long; one that runs longer still shows its result in Settings > Checks. */
const TRIAL_MAX_MS = 20 * 60_000;

/**
 * Tries the project's checks on the project as it is and says what that found. It goes on after
 * the Chat is left: the result is a message, not part of a page.
 */
export async function tryChecksAndTell(
  ctx: AppContext,
  opts: { pollMs?: number; maxMs?: number } = {},
): Promise<CheckTrialView | null> {
  const pollMs = opts.pollMs ?? TRIAL_POLL_MS;
  const maxMs = opts.maxMs ?? TRIAL_MAX_MS;
  const usable = (t: unknown): CheckTrialView | null => {
    const v = t as Partial<CheckTrialView> | null;
    return v && typeof v.status === 'string' && Array.isArray(v.checks) ? (v as CheckTrialView) : null;
  };
  let trial: CheckTrialView | null;
  try {
    trial = usable(await ctx.api.startCheckTrial());
  } catch {
    // An older daemon has no trial: the check is added all the same.
    return null;
  }
  let waited = 0;
  while (trial?.status === 'running' && waited < maxMs) {
    await new Promise((r) => setTimeout(r, pollMs));
    waited += pollMs;
    try {
      trial = usable(await ctx.api.checkTrial());
    } catch {
      return null;
    }
  }
  const verdict = trial ? trialVerdict(trial) : null;
  if (!trial || !verdict) return trial;
  if (verdict.tone === 'good') {
    ctx.toast({ kind: 'success', text: 'The new check passes on your project', detail: verdict.text });
  } else {
    ctx.toast({
      kind: 'warn',
      text: 'The new check needs attention',
      detail: verdict.text,
      timeoutMs: 0,
      key: 'setup-offer-trial',
      action: { label: 'Open Settings > Checks', run: () => openDrawer(ctx, { kind: 'settings', tab: 'checks' }) },
    });
  }
  return trial;
}

export function setupOffer(ctx: AppContext, opts: SetupOfferOptions = {}): SetupOffer {
  const projectId = ctx.api.projectId;
  const storage = ID.test(projectId) ? storageOf(opts.storage) : null;
  const el = h('aside', { class: 'ch-setup', hidden: true, aria: { label: 'Set up once' } });
  let dismissed = false;
  try {
    dismissed = storage?.getItem(setupOfferKey(projectId)) === '1';
  } catch {
    dismissed = false;
  }
  /** The project's test script, once read: null when it has none. */
  let test: SuggestedProjectCheck | null | undefined;
  let reading = false;
  let busy: 'auto' | 'tests' | null = null;
  let destroyed = false;
  let sig = '';

  async function readTest() {
    reading = true;
    try {
      const view = await ctx.api.projectChecks();
      const found = Array.isArray(view?.suggested) ? view.suggested.find((s) => s.kind === 'test') : undefined;
      test = found && Array.isArray(found.args) ? found : null;
    } catch {
      test = null;
    }
    reading = false;
    if (destroyed) return;
    if (sync()) opts.onChange?.();
  }

  async function turnOn() {
    if (busy) return;
    busy = 'auto';
    sync();
    await turnOnAutoVerify(ctx);
    busy = null;
    if (destroyed) return;
    ctx.refresh();
    sync();
    opts.onChange?.();
  }

  async function addTest(s: SuggestedProjectCheck) {
    if (busy) return;
    busy = 'tests';
    sync();
    const added = await ctx.act(
      'Couldn’t add the project check',
      () => ctx.api.changeProjectChecks({ add: [s.name] }),
      'Project check added. Friday is trying it on your project as it is.',
    );
    busy = null;
    if (added) {
      test = null;
      ctx.refresh();
      void tryChecksAndTell(ctx, {
        ...(opts.trialPollMs === undefined ? {} : { pollMs: opts.trialPollMs }),
        ...(opts.trialMaxMs === undefined ? {} : { maxMs: opts.trialMaxMs }),
      });
    }
    if (destroyed) return;
    sync();
    opts.onChange?.();
  }

  function dismiss() {
    dismissed = true;
    try {
      storage?.setItem(setupOfferKey(projectId), '1');
    } catch {
      // Storage that is full or refused: it stays away for as long as this page is open.
    }
    sync();
    opts.onChange?.();
  }

  function sync(): boolean {
    const board = ctx.store.select('board');
    if (!board || dismissed) {
      el.hidden = true;
      return false;
    }
    const auto = autoVerification(board) !== 'on';
    const noChecks = board.verification.checks.length === 0;
    // While the project has checks nothing is offered, and what was read is let go: when the last
    // one is removed (in Settings), the scripts are read again and the offer comes back.
    if (!noChecks && !reading) test = undefined;
    if (noChecks && test === undefined && !reading) void readTest();
    const found = noChecks ? (test ?? null) : null;
    const next = JSON.stringify([auto, found, busy]);
    if (next !== sig) {
      sig = next;
      const rows: HTMLElement[] = [];
      if (auto) {
        rows.push(
          h(
            'div',
            { class: 'ch-setup-row', dataset: { offer: 'auto' } },
            h(
              'span',
              { class: 'ch-setup-text' },
              'Friday can run the checks as soon as an agent finishes. You allow it once on this computer.',
            ),
            button('Run checks automatically', () => void turnOn(), { class: 'btn', disabled: busy !== null }),
          ),
        );
      }
      if (found) {
        rows.push(
          h(
            'div',
            { class: 'ch-setup-row', dataset: { offer: 'tests' } },
            h(
              'span',
              { class: 'ch-setup-text' },
              'Friday found ',
              h('code', { class: 'mono' }, truncate(cleanText(commandLine(found)), 120)),
              ' in package.json. As a project check, it runs on every finished task.',
            ),
            button('Add as a project check', () => void addTest(found), { class: 'btn', disabled: busy !== null }),
          ),
        );
      }
      replace(
        el,
        rows.length ? h('div', { class: 'ch-setup-title' }, 'Fewer steps next time') : null,
        ...rows,
        rows.length ? button('Don’t show again', () => dismiss(), { class: 'btn btn-ghost ch-setup-dismiss' }) : null,
      );
    }
    el.hidden = !(auto || found);
    return !el.hidden;
  }

  return {
    el,
    sync,
    destroy() {
      destroyed = true;
      el.remove();
    },
  };
}

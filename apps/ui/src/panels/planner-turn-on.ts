/**
 * "Turn on planning" where a plan is asked for (2026-12-10). A person who had just set up their
 * computer chose Plan in the Chat and read "Planning is off. To turn it on, allow planning to spend
 * on this computer and allow planning for this project", with no button for either: the steps were
 * four clicks away, under a fold of Settings.
 *
 * This takes the steps that are still missing for the planner the person already chose, in the
 * order Settings takes them, and each one is still asked as Friday's rules require:
 *  - the project allows it: the shared setting, asked in the app and said to be shared;
 *  - the key, into Windows' own password prompt;
 *  - this computer allows it, in the app's own dialog, with the daily limit in it;
 *  - a restart (the shell asks), when the running planner read other settings when Friday started.
 * A step the person cancels ends it; what they confirmed before stays, and the next press goes on
 * from there.
 *
 * Nothing is offered where a person has something to choose first (no planner chosen on this
 * computer, a model to name), where the program was not found, or in a browser, which cannot allow
 * a computer to spend: Settings is where those are done.
 */
import type { PlannerOptionView, UiSnapshot } from '@friday/protocol';
import type { AppContext } from '../shell/context.js';
import { restartBlocked, wordList } from './common.js';
import { requestsFor, stepsLeft } from './planner-choices.js';
import { CLAUDE_CODE_BUDGET } from './quick-setup.js';

export type TurnOnStep = 'project' | 'key' | 'approve';

export interface PlanningTurnOn {
  /** The planner this person chose. */
  option: PlannerOptionView;
  /** What is still asked of the person, in order. */
  steps: TurnOnStep[];
  /** Friday restarts at the end: it runs another planner, or read this one's settings before they changed. */
  restart: boolean;
  /** The daily limit asked for on this computer: dollars where Friday knows a price, else requests. */
  limit: { usd: number } | { calls: number };
}

/** What stands between the planner this person chose and a plan; null when a button cannot take it away. */
export function planningTurnOn(board: UiSnapshot | null | undefined): PlanningTurnOn | null {
  const brain = board?.brain;
  if (!brain || brain.planner_available || !brain.planners) return null;
  // Nobody chose a planner on this computer: the first thing is to choose one, in Settings.
  const wanted = brain.choice?.here;
  if (!wanted || wanted === 'none') return null;
  const option = brain.planners.find((o) => o.id === wanted);
  if (!option || option.kind === 'none' || option.found === false) return null;
  const left = stepsLeft(option);
  if (left.includes('model')) return null;
  const steps = left.filter((s): s is TurnOnStep => s !== 'model');
  const changed = board?.config.changes?.restart_needed ?? [];
  const restart =
    brain.provider !== wanted ||
    steps.includes('project') ||
    changed.some((k) => k === `providers.${wanted}` || k.startsWith(`providers.${wanted}.`));
  // Nothing of this is missing: planning is off for another reason, which the page says.
  if (steps.length === 0 && !restart) return null;
  const calls = requestsFor(option.id);
  const limit = option.unpriced
    ? { calls: Math.min(calls, option.project_calls ?? calls) }
    : { usd: Math.min(CLAUDE_CODE_BUDGET, option.project_budget_usd ?? CLAUDE_CODE_BUDGET) };
  return { option, steps, restart, limit };
}

/** The daily limit in words: "$2 a day", "50 requests a day". */
export function limitWords(limit: PlanningTurnOn['limit']): string {
  return 'usd' in limit ? `$${limit.usd} a day` : `${limit.calls} requests a day`;
}

/** The button: a restart alone is called what it is. */
export function turnOnLabel(plan: PlanningTurnOn): string {
  return plan.steps.length === 0 ? 'Restart Friday' : 'Turn on planning';
}

/** What pressing the button asks of the person, said before they press it. */
export function turnOnWords(plan: PlanningTurnOn): string {
  const label = plan.option.label;
  if (plan.steps.length === 0) return `Friday needs a restart to plan with ${label}.`;
  const asks = plan.steps.map((s) =>
    s === 'project'
      ? 'allow it for this project'
      : s === 'key'
        ? 'store your API key'
        : `allow it on this computer (up to ${limitWords(plan.limit)})`,
  );
  return `To plan with ${label}, Friday asks you to ${wordList(asks)}${plan.restart ? ', then restarts' : ''}.`;
}

/**
 * Takes the missing steps. `on`: planning works now; `restarting`: Friday restarts and plans once
 * it is back; `stopped`: the person cancelled a step, or one failed (which was said).
 */
export async function turnOnPlanning(ctx: AppContext): Promise<'on' | 'restarting' | 'stopped'> {
  const native = ctx.platform.desktop ?? null;
  const plan = planningTurnOn(ctx.store.select('board'));
  if (!native || !plan) return 'stopped';
  const o = plan.option;
  try {
    for (const step of plan.steps) {
      if (step === 'project') {
        const ok = await ctx.confirm({
          title: `Allow planning with ${o.label} in this project?`,
          body: [
            `To plan, Friday sends the goal and a summary of the project to ${o.kind === 'program' ? `${o.label}’s service, through the ${o.label} installed here` : o.label}.`,
            'Whether a project allows that is the project’s own setting, in .friday/config.yaml, which your team shares. Turning it on changes that file. Each person still allows it on their own computer.',
          ],
          confirmLabel: 'Allow for this project',
        });
        if (!ok) return 'stopped';
        const set = await ctx.act(`Couldn’t allow planning with ${o.label}`, () =>
          ctx.api.editSettings({ [`providers.${o.id}.allow_remote`]: true }),
        );
        if (!set) return 'stopped';
      } else if (step === 'key') {
        // A cancelled prompt answers false: nothing changed, nothing to say.
        const stored = await ctx.act(`Couldn’t store the ${o.label} key`, () => native.storeKey(o.id));
        if (!stored) return 'stopped';
      } else {
        const limit = plan.limit;
        const allowed = await ctx.act(`Couldn’t allow planning with ${o.label}`, () =>
          'usd' in limit ? native.allowSpending(limit.usd, o.id) : native.allowSpending(0, o.id, limit.calls),
        );
        if (!allowed) return 'stopped';
      }
    }
    if (!plan.restart) {
      ctx.toast({ kind: 'success', text: `Planning is on, using ${o.label}.` });
      return 'on';
    }
    if (restartBlocked(ctx)) return 'stopped';
    const restarted = await ctx.act(
      'Couldn’t restart Friday',
      () => native.restart(),
      (done) => (done ? `Restarting Friday to plan with ${o.label}…` : ''),
    );
    return restarted ? 'restarting' : 'stopped';
  } finally {
    ctx.refresh();
  }
}

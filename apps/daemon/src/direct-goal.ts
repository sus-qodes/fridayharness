/**
 * A goal that needs no plan to read (2026-11-18): a question, or one task to do now.
 *
 * In the trial "Explain how menu price revisions work" went the way of every goal: a planner call
 * (ten cents and a minute), a plan with a rationale, instructions and six criteria to approve,
 * three minutes of waiting for that approval, then the build, the types, the lint and 565 tests on
 * a change of no file, and at the end a button "Ready to land" with nothing to land. A person asked
 * a question and wanted the answer.
 *
 * Two ways past the planner, each chosen by the person who types the request:
 *  - `ask`: one read-only task. The agent that takes it changes nothing and hands back the answer
 *    in full (`answer` of its result); Friday checks only that nothing changed, runs none of the
 *    project's checks, and has nothing to land. The answer is read in Friday.
 *  - `do`: one task with the request as it was typed, started at once. No model plans it and
 *    nobody approves a plan: the person wrote the task and pressed start. Its work is checked and
 *    landed like any other.
 *
 * Neither starts a plan a model wrote without a person's approval: that stays the setting it was
 * (`master_brain.auto_approve`), trusted per computer.
 */
import { type PlanDraftInput, parsePlanDraft, proposalFromDraft } from '@friday/planner';
import {
  type Actor,
  type AnswerView,
  FridayError,
  type GoalMode,
  type GoalView,
  type TaskView,
} from '@friday/protocol';
import type { FridayState } from '@friday/state';

export type DirectMode = Exclude<GoalMode, 'plan'>;

const clip = (text: string, max: number): string => {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`;
};

/**
 * What the agent that answers is told, before the question itself (rewritten 2026-12-05,
 * docs/CHAT_PLAN.md §1 and ground rule 5). The first brief told every agent to read the project and
 * to say what was missing "if the question cannot be answered from this project", so "how do I
 * write a good SQL index?" came back as an answer about the project. Friday cannot tell the two
 * kinds of question apart without a model, so the agent that answers is told to: a general
 * question gets a general answer, a question about the project is answered from the project.
 * Either way nothing is changed.
 */
export const ASK_BRIEF = [
  'A person asked the question below and waits for the answer. This is not a task to change anything.',
  '- First see what the question is about. A general question (how something works, a concept, a language, a tool, advice that does not depend on this code) gets a general answer from what you know: do not search or read the project for it, and do not turn the answer into one about this project.',
  '- A question about this project is answered from the project: read what you need and name the files and names that matter.',
  '- Either way this is read-only. Change no file, install nothing, commit nothing, and run nothing that changes the project.',
  '- Answer in plain language, for a person who may not know the code: say what is so first, then how it works.',
  '- Put the whole answer in the `answer` field of your final result (Markdown is fine). Keep `summary` to one sentence that says what the answer is.',
  '- If a question about the project cannot be answered from it, say what is missing in the answer. Do not end as blocked for that.',
].join('\n');

export interface DirectOptions {
  /**
   * The agent the person chose for it, by key: the task is reserved for that agent when it is made.
   * A person's choice only; with none Friday delegates it through routing. It may be the name of a
   * tool that has no agent yet ("codex"): the task is then kept under that name, so nobody else is
   * given it, until the conversation runner has a worker of the tool to keep it for.
   */
  assign_to?: string | null;
}

/** What a plan draft's task may say about itself (`description` of the planner's schema). */
const DRAFT_DESCRIPTION_MAX = 4000;

/**
 * The whole brief of a goal asked or done directly: for a question the fixed brief and then the
 * question, for one task the request as it was typed. Never cut: the brief of a question is about
 * a thousand characters and a message may be four thousand, so a cut at the draft's size took the
 * end of a long question, where a person who pastes a log puts what they ask.
 */
export function directBrief(request: string, mode: DirectMode): string {
  return mode === 'ask' ? `${ASK_BRIEF}\n\nThe question:\n${request.trim()}` : request.trim();
}

/**
 * The one-task plan of a goal that is asked or done directly. Its description is the brief within
 * what a draft may hold; `startDirectGoal` writes the whole brief once the draft has been read.
 */
export function directDraft(request: string, mode: DirectMode, opts: DirectOptions = {}): PlanDraftInput {
  const title = clip(request, 200).padEnd(3, '.');
  const assign = opts.assign_to ? { assign_to: opts.assign_to } : {};
  if (mode === 'ask') {
    return {
      objective: clip(`Answer: ${request}`, 500),
      summary: 'One agent answers the question. Nothing is changed.',
      tasks: [
        {
          key: 'answer',
          kind: 'research',
          summary: title,
          description: directBrief(request, mode).slice(0, DRAFT_DESCRIPTION_MAX),
          acceptance_criteria: [
            'The question is answered in full in the answer field of the result',
            'No file of the project is changed',
          ],
          scope: { write: [], read: ['**'] },
          depends_on: [],
          ...assign,
        },
      ],
    };
  }
  return {
    objective: clip(request, 500).padEnd(5, '.'),
    summary: 'One agent does this as one task, started at once.',
    tasks: [
      {
        key: 'do',
        kind: 'implementation',
        summary: title,
        description: directBrief(request, mode).slice(0, DRAFT_DESCRIPTION_MAX),
        acceptance_criteria: ['What was asked is done, and nothing else is changed', "The project's checks pass"],
        // Nobody planned which files it needs: the whole project, as a person working in it has.
        scope: { write: ['**'], read: ['**'] },
        depends_on: [],
        ...assign,
      },
    ],
  };
}

const TRIGGERS: Record<DirectMode, string> = {
  ask: 'a question, asked directly',
  do: 'one task, started directly',
};

export interface DirectStart extends DirectOptions {
  /**
   * What came before in the conversation the request belongs to (`buildConversationRecord`), added
   * to the task's description after the brief. Every host hands its agent the description in the
   * task's instruction, so the record reaches whoever takes it; the context packet's contract is
   * the brief alone (`splitConversationRecord`), since a contract with the record in it no longer
   * fitted the size a host asks its context in.
   */
  record?: string | null;
}

/**
 * Starts a goal asked or done directly: its one task is written from the request as it was typed,
 * proposed and approved as the person who typed it. No model plans anything.
 *
 * The goal, the proposal and the approval are three commands, not one. Called again for a goal
 * that stopped between them (the daemon went down, a request was repeated) it finishes what is
 * missing: a goal without a plan gets one, a first version still PROPOSED is approved, and a goal
 * that already runs is left as it is. Returns the goal's task, or null when the goal has none
 * (it ended meanwhile, or a person's revision of it waits for their decision).
 */
export function startDirectGoal(
  state: FridayState,
  projectId: string,
  human: Actor,
  goal: GoalView,
  opts: DirectStart = {},
): TaskView | null {
  if (goal.mode === 'plan')
    throw new FridayError('invalid_request', `goal ${goal.goal_id} is planned, not started directly`);
  const mode = goal.mode;
  const task = () => state.q.goalTasks(projectId, goal.goal_id)[0] ?? null;
  if (goal.status !== 'OPEN') return task();
  const note = mode === 'ask' ? 'asked directly' : 'started directly';
  const versions = goal.plan_id ? state.q.planVersions(goal.plan_id) : [];
  if (versions.length === 0) {
    const bound = (t: Parameters<FridayState['boundPlanTask']>[0]) => state.boundPlanTask(t);
    const r = parsePlanDraft(directDraft(goal.request, mode, opts), bound);
    if (!r.ok) {
      throw new FridayError('schema_mismatch', `the request could not be started: ${r.errors.join('; ')}`, {
        errors: r.errors,
      });
    }
    const proposal = proposalFromDraft(r.value, { trigger: TRIGGERS[mode] });
    const only = proposal.tasks[0];
    if (only) {
      // The person's words whole, then the record: neither passes through the draft's size.
      const brief = directBrief(goal.request, mode);
      only.description = opts.record ? `${brief}\n\n${opts.record}` : brief;
    }
    const v = state.proposePlan(projectId, human, goal.goal_id, proposal);
    state.approvePlan(projectId, human, v.plan_id, v.version, note);
    return task();
  }
  // Stopped between the proposal and its approval: the first version, written here, is approved.
  const first = versions.length === 1 ? versions[0] : undefined;
  if (first?.status === 'PROPOSED' && first.version === 1 && first.trigger === TRIGGERS[mode]) {
    state.approvePlan(projectId, human, first.plan_id, first.version, note);
  }
  return task();
}

/** The goals whose answer a person opened (`goal.answer_read`). */
function readAnswers(state: FridayState, projectId: string): Set<string> {
  const out = new Set<string>();
  for (const e of state.store.readSince(projectId, 0, { types: ['goal.answer_read'], limit: 5000 })) {
    const id = (e.payload as { goal_id?: unknown }).goal_id;
    if (typeof id === 'string') out.add(id);
  }
  return out;
}

/** Where the question of an `ask` goal stands; `full` reads the whole answer from its artifact. */
export function answerOf(
  state: FridayState,
  projectId: string,
  goal: GoalView,
  opts: { full?: boolean; read?: Set<string> } = {},
): AnswerView {
  const task = state.q.goalTasks(projectId, goal.goal_id)[0] ?? null;
  const read = (opts.read ?? readAnswers(state, projectId)).has(goal.goal_id);
  const base: AnswerView = {
    goal_id: goal.goal_id,
    question: goal.request,
    state: 'waiting',
    task_id: task?.task_id ?? null,
    agent_key: null,
    summary: null,
    preview: null,
    note: null,
    at: null,
    read,
  };
  if (goal.status === 'CANCELLED') return { ...base, state: 'cancelled' };
  if (!task) return base;
  const runs = state.q.runs(task.task_id);
  const run = runs.at(-1);
  const agent_key = run ? (state.q.findAgent(run.agent_id)?.agent_key ?? null) : null;
  // The newest attempt that handed in an answer: a later attempt without one does not unsay it.
  const claimed = [...runs].reverse().find((r) => (r.claim as { summary?: unknown } | null)?.summary);
  const claim = (claimed?.claim ?? null) as {
    summary?: string;
    answer_ref?: string | null;
    answer_preview?: string;
  } | null;
  if (task.status === 'COMPLETED' && claim) {
    let answer: string | null = null;
    if (opts.full) {
      try {
        answer = claim.answer_ref && state.artifacts ? state.artifacts.readText(claim.answer_ref) : null;
      } catch {
        answer = null;
      }
      // An agent that put its answer in the summary alone still answered.
      answer = answer ?? claim.answer_preview ?? claim.summary ?? null;
    }
    return {
      ...base,
      state: 'ready',
      agent_key: claimed ? (state.q.findAgent(claimed.agent_id)?.agent_key ?? agent_key) : agent_key,
      summary: claim.summary ?? null,
      preview: (claim.answer_preview ?? claim.summary ?? '').slice(0, 400) || null,
      ...(opts.full ? { answer } : {}),
      at: claimed?.ended_at ?? task.completed_at ?? null,
    };
  }
  if (task.status === 'FAILED' || task.status === 'ABANDONED') {
    return { ...base, state: 'failed', agent_key, at: task.updated_at };
  }
  if (task.status === 'CANCELLED') return { ...base, state: 'cancelled', agent_key };
  const working = ['ASSIGNED', 'RUNNING', 'WAITING', 'READY_FOR_VERIFICATION', 'VERIFYING', 'HARNESS_LOST'].includes(
    task.status,
  );
  return { ...base, state: working ? 'answering' : 'waiting', agent_key: working ? agent_key : null };
}

/** Every question on the board, by goal, without the answers' full text. */
export function answersOf(
  state: FridayState,
  projectId: string,
  goals: readonly GoalView[],
): Record<string, AnswerView> {
  const asked = goals.filter((g) => g.mode === 'ask');
  if (!asked.length) return {};
  const read = readAnswers(state, projectId);
  return Object.fromEntries(asked.map((g) => [g.goal_id, answerOf(state, projectId, g, { read })]));
}

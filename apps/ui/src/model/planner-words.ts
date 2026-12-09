/**
 * Why the planner could not plan, in a person's words (2026-11-17), from the kind of the question
 * and what the planner's provider said. The card showed the question as the daemon wrote it
 * ("Friday cannot plan goal goal_01… (…): <the provider's message>. How should it continue?") with
 * the same two buttons whatever had happened; a person who only had to sign in again, or to wait
 * for a usage limit, was offered "Write a revision".
 */
import { cleanText, truncate } from '../ui/format.js';
import { modelName } from './models.js';

/** The kinds of question that mean planning itself failed (packages/planner `EscalationReason`). */
export const PLANNER_FAILURES: readonly string[] = [
  'planner_unavailable',
  'invalid_plan',
  'budget_exceeded',
  'action_failed',
];

export type PlannerTrouble = 'sign_in' | 'limit' | 'not_set_up' | 'budget' | 'unreadable' | 'other';

const SIGN_IN =
  /(not|n[’']t) (signed|logged) in|sign[- ]?in|log ?in|oauth|authenticat|unauthori[sz]ed|\b401\b|invalid (api )?key|rejected the key|expired/i;
const LIMIT = /usage limit|rate limit|limit reached|hit your limit|too many requests|\b429\b|overloaded|resets?\b/i;
const NOT_SET_UP =
  /no (planner|planning model)|(not|n[’']t) configured|no (api )?key|no [\w ]{0,30}key is stored|key is (missing|not stored)|key isn[’']t stored|(not|n[’']t) (approved|allowed|installed)|allow_remote|(was not|wasn[’']t) found|no model/i;

/** What went wrong, from the question's kind and the provider's own words. */
export function plannerTrouble(kind: string | null, why: string | null | undefined): PlannerTrouble {
  const said = why ?? '';
  if (kind === 'budget_exceeded') return 'budget';
  if (kind === 'invalid_plan') return 'unreadable';
  // A limit names "resets"; a sign-in problem may say "expired": the limit is asked first.
  if (LIMIT.test(said)) return 'limit';
  if (SIGN_IN.test(said)) return 'sign_in';
  if (NOT_SET_UP.test(said)) return 'not_set_up';
  return 'other';
}

/** The sentence under "Friday could not plan this goal". */
export function plannerTroubleWords(trouble: PlannerTrouble, why: string | null | undefined): string {
  switch (trouble) {
    case 'sign_in':
      return 'The planning model isn’t signed in, or its API key was rejected. For Claude Code, Codex or Antigravity, open the app once and sign in. For an API key, save it again in Settings > Planning. Then retry.';
    case 'limit':
      return 'The planning model reached its usage limit. You can retry once the limit resets.';
    case 'not_set_up':
      return 'No planning model is set up on this computer. Set one up in Settings > Planning, or write the plan yourself.';
    case 'budget':
      // A planner without a known price is held to requests a day: said as that, not as spending.
      return /requests to the (planner|planning model)/.test(why ?? '')
        ? 'Today’s request limit for the planning model is reached. Raise it in Settings > Planning, wait until tomorrow, or write the plan yourself.'
        : 'Today’s spending limit for planning is reached. Raise it in Settings > Planning, wait until tomorrow, or write the plan yourself.';
    case 'unreadable':
      return 'The planning model answered, but not with a plan Friday could use. Retry, with a note on what you want if that helps, or write the plan yourself.';
    default: {
      const said = truncate(cleanText(why ?? '').trim(), 300);
      return said ? `The planning model couldn’t finish. ${said}` : 'The planning model couldn’t finish.';
    }
  }
}

/** Whether "Planner settings" is where this trouble is fixed. */
export function fixedInSettings(trouble: PlannerTrouble): boolean {
  return trouble === 'not_set_up' || trouble === 'budget' || trouble === 'sign_in';
}

/**
 * Who writes the plans, in a person's words (2026-11-17): the model by its name and how it is
 * reached. Settings showed the planner as the daemon names it ("anthropic · claude-opus-5-5
 * (remote)").
 */
export function plannerWords(brain: { provider: string; model: string }): string {
  const model = modelName(truncate(cleanText(brain.model), 80));
  switch (brain.provider) {
    case 'anthropic':
      return `${model}, with your Anthropic API key`;
    case 'claude-code':
      return `${model}, through your Claude Code sign-in`;
    case 'codex':
      // No model named: the one the person's account uses by default, which Codex does not say.
      return brain.model === 'auto' ? 'Codex, through your Codex sign-in' : `${model}, through your Codex sign-in`;
    case 'antigravity':
      // It reads a copy of the project, then plans (2026-12-03); its own model unless one was picked.
      return brain.model === 'auto'
        ? 'Antigravity, reading your project, through your Antigravity sign-in'
        : `${model}, in Antigravity, reading your project`;
    case 'openai':
      return `${model}, with your OpenAI API key`;
    case 'gemini':
      return `${model}, with your Google Gemini API key`;
    case 'deepseek':
      return `${model}, with your DeepSeek API key`;
    case 'openrouter':
      return `${model}, with your OpenRouter key`;
    case 'local':
      return `${model}, a model on this computer`;
    case 'none':
      return 'You (no planning provider selected)';
    case 'fake':
      return 'A test stand-in (no model)';
    default:
      return `${truncate(cleanText(brain.provider), 40)} · ${model}`;
  }
}

/** Where the planner's key stands, in words; the key itself is never shown. */
export function keyWords(key: string): string {
  switch (key) {
    case 'stored':
      return 'Stored on this computer';
    case 'environment':
      return 'From this computer’s environment';
    case 'missing':
      return 'Not stored yet';
    case 'not needed':
      return 'Not needed';
    default:
      return truncate(cleanText(key), 40);
  }
}

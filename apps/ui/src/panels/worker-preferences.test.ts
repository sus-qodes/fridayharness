/**
 * The pair of each kind of task (docs/ONBOARDING.md "When a worker reaches its quota"): the primary
 * and what continues on a quota are said together, and the person can leave the fallback on
 * Automatic, choose to wait for the primary, or name one route.
 */
import type { WorkerRoutingPreview } from '@friday/protocol';
import { describe, expect, it, vi } from 'vitest';
import { buttonBy, choose, controlBy, flush } from './test-support.js';
import {
  fallbackLine,
  fallbackReason,
  isPersonal,
  routeLine,
  workerPair,
  workerPreferences,
} from './worker-preferences.js';

/** The rows of a pair as [label, values...], the way a person reads them. */
function pairRows(root: ParentNode): string[][] {
  return [...root.querySelectorAll('.pn-worker-pair > div')].map((row) =>
    [...row.children].map((x) => x.textContent ?? ''),
  );
}

const claude = {
  model: 'claude-sonnet-5-5',
  model_label: 'Claude Sonnet 5.5',
  connection: 'claude-code',
  connection_label: 'Claude Code',
};
const key = {
  model: 'claude-opus-5-5',
  model_label: 'Claude Opus 5.5',
  connection: 'api-anthropic',
  connection_label: 'Anthropic API',
  metered: true,
};

function route(over: Partial<WorkerRoutingPreview> = {}): WorkerRoutingPreview {
  return {
    role: 'frontend',
    label: 'Frontend',
    model: 'openai/gpt-6.1-sol',
    connection: 'codex',
    effort: 'medium',
    effort_host_controlled: false,
    reason: 'Highest frontend ranking among ready connections.',
    fallback: {
      kind: 'route',
      ...claude,
      effort: 'high',
      effort_host_controlled: false,
      reason: 'The next choice for this kind of task that does not use the same quota.',
    },
    fallback_options: [claude, key],
    personal: null,
    ...over,
  };
}

const models = [
  { id: 'openai/gpt-6.1-sol', vendors: ['codex'] },
  { id: 'claude-sonnet-5-5', vendors: ['claude-code'] },
  { id: 'not-runnable-here', vendors: [] },
];

function mount(routes: WorkerRoutingPreview[]) {
  const save = vi.fn(async () => undefined);
  const el = workerPreferences(routes, models, save);
  document.body.replaceChildren(el);
  return { el, save };
}

describe('the pair, in words', () => {
  it('names the primary with its tool and effort', () => {
    expect(routeLine(route())).toBe('GPT-6.1 Sol · Codex · medium effort');
    expect(routeLine(route({ connection: null }))).toBe('GPT-6.1 Sol · any connected tool · medium effort');
    expect(routeLine(route({ model: null }))).toBe('No ready recommendation');
    expect(
      routeLine(route({ model: null, personal: { model: 'claude-opus-5-5', effort: null, fallback: null } })),
    ).toBe('Claude Opus 5.5 is unavailable');
  });

  it('says Set in editor where the tool sets the effort', () => {
    expect(routeLine(route({ connection: 'cursor', effort: null, effort_host_controlled: true }))).toBe(
      'GPT-6.1 Sol · Cursor CLI · effort: Set in editor',
    );
    const hosted = route({
      fallback: { kind: 'route', ...claude, effort: null, effort_host_controlled: true, reason: 'x' },
    });
    expect(fallbackLine(hosted)).toBe('Claude Sonnet 5.5 · Claude Code · effort: Set in editor');
  });

  it('names the fallback, the wait, or that there is none', () => {
    expect(fallbackLine(route())).toBe('Claude Sonnet 5.5 · Claude Code · high effort');
    expect(fallbackLine(route({ fallback: { kind: 'wait' } }))).toBe('Wait for primary');
    const none = route({ fallback: { kind: 'none', reason: 'Only Codex can run this kind of task now.' } });
    expect(fallbackLine(none)).toBe('No fallback available');
    expect(fallbackReason(none)).toBe('Only Codex can run this kind of task now.');
    expect(fallbackReason(route())).toBe('');
    // A preview from a Friday that names no pair promises nothing.
    expect(fallbackLine({ ...route(), fallback: undefined } as unknown as WorkerRoutingPreview)).toBe(
      'No fallback available',
    );
  });

  it('marks a fallback that is charged per use', () => {
    const charged = route({
      fallback: {
        kind: 'route',
        ...key,
        effort: 'medium',
        effort_host_controlled: false,
        reason: 'You chose this fallback.',
      },
    });
    expect(fallbackLine(charged)).toBe('Claude Opus 5.5 · Anthropic API · medium effort · Charged per use');
  });

  it('counts a chosen fallback as the person’s own choice, like a model or an effort', () => {
    expect(isPersonal(route())).toBe(false);
    expect(isPersonal(route({ personal: { model: null, effort: null, fallback: null } }))).toBe(false);
    expect(isPersonal(route({ personal: { model: null, effort: 'high', fallback: null } }))).toBe(true);
    expect(isPersonal(route({ personal: { model: null, effort: null, fallback: { mode: 'wait' } } }))).toBe(true);
  });
});

describe('the worker controls', () => {
  it('shows the pair above three controls, Fallback on quota after Effort', () => {
    const { el } = mount([route()]);
    expect([...el.querySelectorAll('label')].map((l) => l.textContent)).toEqual([
      'Model',
      'Effort',
      'Fallback on quota',
    ]);
    expect([...el.querySelectorAll('select')].map((s) => s.getAttribute('aria-describedby'))).toHaveLength(3);
    expect(el.querySelector('h4')?.textContent).toBe('Frontend');
    // The pair: what runs this kind of task, and what continues when that reaches its quota.
    expect(pairRows(el)).toEqual([
      ['Primary', 'GPT-6.1 Sol · Codex · medium effort'],
      ['Fallback on quota', 'Claude Sonnet 5.5 · Claude Code · high effort'],
    ]);
    expect(el.querySelector('.pn-charged')).toBeNull();
    // Only models some connected tool runs are offered.
    const model = controlBy<HTMLSelectElement>(el, 'Model');
    expect([...model.options].map((o) => o.textContent)).toEqual(['Automatic', 'GPT-6.1 Sol', 'Claude Sonnet 5.5']);
  });

  it('offers Automatic, Wait for primary, then each route that would run, a charged one marked', () => {
    const { el } = mount([route()]);
    const fallback = controlBy<HTMLSelectElement>(el, 'Fallback on quota');
    expect([...fallback.options].map((o) => [o.value, o.textContent])).toEqual([
      ['auto', 'Automatic'],
      ['wait', 'Wait for primary'],
      ['route:claude-sonnet-5-5@claude-code', 'Claude Sonnet 5.5 · Claude Code'],
      ['route:claude-opus-5-5@api-anthropic', 'Claude Opus 5.5 · Anthropic API · Charged per use'],
    ]);
    expect(fallback.value).toBe('auto');
  });

  it('saves each of the three kinds of value with the model and effort beside it', async () => {
    const { el, save } = mount([route()]);
    const fallback = controlBy<HTMLSelectElement>(el, 'Fallback on quota');
    const press = async () => {
      buttonBy(el, 'Save preference').click();
      await flush();
    };
    await press();
    choose(fallback, 'wait');
    await press();
    choose(controlBy<HTMLSelectElement>(el, 'Effort'), 'high');
    choose(fallback, 'route:claude-sonnet-5-5@claude-code');
    await press();
    choose(controlBy<HTMLSelectElement>(el, 'Model'), 'claude-sonnet-5-5');
    choose(fallback, 'auto');
    await press();
    expect(save.mock.calls).toEqual([
      // Automatic is no saved choice at all.
      ['frontend', { model: null, effort: null, fallback: null }],
      ['frontend', { model: null, effort: null, fallback: { mode: 'wait' } }],
      [
        'frontend',
        {
          model: null,
          effort: 'high',
          fallback: { mode: 'route', model: 'claude-sonnet-5-5', connection: 'claude-code' },
        },
      ],
      ['frontend', { model: 'claude-sonnet-5-5', effort: 'high', fallback: null }],
    ]);
  });

  it('opens on what is saved, so saving a model alone keeps the fallback', async () => {
    const waiting = route({
      fallback: { kind: 'wait' },
      personal: { model: null, effort: 'low', fallback: { mode: 'wait' } },
    });
    const { el, save } = mount([waiting]);
    expect(controlBy<HTMLSelectElement>(el, 'Fallback on quota').value).toBe('wait');
    expect(controlBy<HTMLSelectElement>(el, 'Effort').value).toBe('low');
    expect(pairRows(el)[1]).toEqual(['Fallback on quota', 'Wait for primary']);
    choose(controlBy<HTMLSelectElement>(el, 'Model'), 'claude-sonnet-5-5');
    buttonBy(el, 'Save preference').click();
    await flush();
    expect(save).toHaveBeenCalledWith('frontend', {
      model: 'claude-sonnet-5-5',
      effort: 'low',
      fallback: { mode: 'wait' },
    });
  });

  it('keeps a saved route that can no longer run, shown as unavailable and never swapped', async () => {
    const gone = { mode: 'route' as const, model: 'gemini-4-argon', connection: 'gemini' };
    const stale = route({
      fallback: {
        kind: 'none',
        reason: 'Gemini 4 Argon through Gemini CLI cannot run this kind of task now. Choose another fallback.',
      },
      fallback_options: [claude],
      personal: { model: null, effort: null, fallback: gone },
    });
    const { el, save } = mount([stale]);
    const fallback = controlBy<HTMLSelectElement>(el, 'Fallback on quota');
    expect(fallback.value).toBe('route:gemini-4-argon@gemini');
    expect([...fallback.options].map((o) => o.textContent)).toEqual([
      'Automatic',
      'Wait for primary',
      'Claude Sonnet 5.5 · Claude Code',
      'Gemini 4 Argon · Gemini CLI · Unavailable',
    ]);
    // The line says there is none, and why, in the resolver's words.
    expect(pairRows(el)[1]).toEqual([
      'Fallback on quota',
      'No fallback available',
      'Gemini 4 Argon through Gemini CLI cannot run this kind of task now. Choose another fallback.',
    ]);
    expect(el.querySelector<HTMLElement>('.pn-worker-fallback')?.dataset.kind).toBe('none');
    buttonBy(el, 'Save preference').click();
    await flush();
    expect(save).toHaveBeenCalledWith('frontend', { model: null, effort: null, fallback: gone });
  });

  it('says Set in editor at the effort control of a tool that sets it itself', () => {
    const { el } = mount([
      route({ connection: 'cursor', effort: null, effort_host_controlled: true }),
      route({ role: 'review', label: 'Review' }),
    ]);
    const [hosted, own] = [...el.querySelectorAll('.pn-worker-preference')];
    const hint = (section: Element | undefined) =>
      [...(section?.querySelectorAll('.field-hint') ?? [])].map((x) => x.textContent ?? '');
    expect(hint(hosted).some((text) => text.startsWith('Set in editor'))).toBe(true);
    expect(hint(own).some((text) => text.includes('Set in editor'))).toBe(false);
    // The preference can still be set: it applies wherever Friday does set the effort.
    const effort = hosted?.querySelectorAll('select')[1];
    expect(effort?.disabled).toBe(false);
  });

  it('holds the button while a save is under way', async () => {
    let done: () => void = () => undefined;
    const save = vi.fn(() => new Promise<void>((resolve) => (done = resolve)));
    const el = workerPreferences([route()], models, save);
    const apply = buttonBy(el, 'Save preference');
    apply.click();
    expect(apply.disabled).toBe(true);
    done();
    await flush();
    expect(apply.disabled).toBe(false);
    expect(save).toHaveBeenCalledOnce();
  });
});

describe('the pair as the Worker routing card shows it (2026-12-05)', () => {
  it('shows Charged per use as a chip of its own beside a charged fallback', () => {
    const charged = route({
      fallback: { kind: 'route', ...key, effort: 'medium', effort_host_controlled: false, reason: 'You chose it.' },
    });
    const el = workerPair(charged);
    const chip = el.querySelector('.pn-worker-fallback .pn-charged');
    expect(chip?.textContent).toBe('Charged per use');
    // The words beside the chip do not repeat it.
    expect(el.querySelector('.pn-worker-fallback dd')?.textContent).toBe(
      'Claude Opus 5.5 · Anthropic API · medium effort Charged per use',
    );
    expect(workerPair(route()).querySelector('.pn-charged')).toBeNull();
  });

  it('says Set in editor on either side of the pair where the tool sets the effort', () => {
    const hosted = route({
      connection: 'cursor',
      effort: null,
      effort_host_controlled: true,
      fallback: { kind: 'route', ...claude, effort: null, effort_host_controlled: true, reason: 'x' },
    });
    expect(pairRows(workerPair(hosted))).toEqual([
      ['Primary', 'GPT-6.1 Sol · Cursor CLI · effort: Set in editor'],
      ['Fallback on quota', 'Claude Sonnet 5.5 · Claude Code · effort: Set in editor'],
    ]);
  });

  it('promises nothing for a preview that names no pair', () => {
    const bare = { ...route(), fallback: undefined } as unknown as WorkerRoutingPreview;
    expect(pairRows(workerPair(bare))[1]).toEqual(['Fallback on quota', 'No fallback available']);
  });

  it('shows a refused save beside the button, in the refusal’s words, and clears it on the next try', async () => {
    let refuse = true;
    const save = vi.fn(async () => {
      if (refuse) throw new Error('Claude Sonnet 5.5 through Claude Code cannot run this kind of task now.');
    });
    const el = workerPreferences([route(), route({ role: 'review', label: 'Review' })], models, save);
    document.body.replaceChildren(el);
    const [first, second] = [...el.querySelectorAll<HTMLElement>('.pn-worker-preference')];
    const alert = first?.querySelector<HTMLElement>('[role="alert"].pn-worker-error');
    expect(alert?.hidden).toBe(true);
    choose(
      controlBy<HTMLSelectElement>(first as HTMLElement, 'Fallback on quota'),
      'route:claude-sonnet-5-5@claude-code',
    );
    buttonBy(first as HTMLElement, 'Save preference').click();
    await flush();
    expect(alert?.hidden).toBe(false);
    expect(alert?.textContent).toBe('Claude Sonnet 5.5 through Claude Code cannot run this kind of task now.');
    // Beside the control that was refused, not at another kind of task; the choice stays as made.
    expect(second?.querySelector<HTMLElement>('.pn-worker-error')?.hidden).toBe(true);
    expect(controlBy<HTMLSelectElement>(first as HTMLElement, 'Fallback on quota').value).toBe(
      'route:claude-sonnet-5-5@claude-code',
    );
    expect(buttonBy(first as HTMLElement, 'Save preference').disabled).toBe(false);
    refuse = false;
    buttonBy(first as HTMLElement, 'Save preference').click();
    await flush();
    expect(alert?.hidden).toBe(true);
    expect(alert?.textContent).toBe('');
  });
});

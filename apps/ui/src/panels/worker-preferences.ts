import type { WorkerFallbackChoice, WorkerRoutingPreview } from '@friday/protocol';
import { hostLabel, modelName } from '../model/models.js';
import { errorDetail } from '../shell/act.js';
import { button, h, setText } from '../ui/dom.js';
import { field, select } from './common.js';

type Preference = NonNullable<WorkerRoutingPreview['personal']>;
type WorkerModel = { id: string; vendors?: readonly string[] | null };

/** Said where the tool, not Friday, sets a value (docs/ONBOARDING.md "Set in editor"). */
export const SET_IN_EDITOR = 'Set in editor';
/** Said beside a route whose work is charged per use (a tool signed in with a key). */
export const CHARGED_PER_USE = 'Charged per use';

function effortWords(effort: string | null, hostControlled: boolean): string {
  if (effort) return `${effort} effort`;
  return hostControlled ? `effort: ${SET_IN_EDITOR}` : 'effort set by the tool';
}

/** "Claude Sonnet 5.5 · Claude Code · medium effort": what a kind of task runs with, by name. */
export function routeLine(route: WorkerRoutingPreview): string {
  if (!route.model) {
    return route.personal?.model ? `${modelName(route.personal.model)} is unavailable` : 'No ready recommendation';
  }
  const connection = route.connection ? hostLabel(route.connection) : 'any connected tool';
  return `${modelName(route.model)} · ${connection} · ${effortWords(route.effort, route.effort_host_controlled)}`;
}

/**
 * What takes over when the primary reaches its quota, by name: a route, "Wait for primary", or
 * "No fallback available". A preview from a Friday that names no pair reads as none.
 */
export function fallbackLine(route: WorkerRoutingPreview): string {
  const line = fallbackWords(route);
  return fallbackCharged(route) ? `${line} · ${CHARGED_PER_USE}` : line;
}

/** The fallback by name, without the "Charged per use" mark (a page shows that as a chip). */
function fallbackWords(route: WorkerRoutingPreview): string {
  const fallback = route.fallback;
  if (fallback?.kind === 'wait') return 'Wait for primary';
  if (fallback?.kind !== 'route') return 'No fallback available';
  return `${fallback.model_label} · ${fallback.connection_label} · ${effortWords(fallback.effort, fallback.effort_host_controlled)}`;
}

/** Whether work on the fallback is charged per use (a tool signed in with a key). */
function fallbackCharged(route: WorkerRoutingPreview): boolean {
  return route.fallback?.kind === 'route' && route.fallback.metered === true;
}

/** Why there is no fallback, in the resolver's own words; empty when there is one or the person chose to wait. */
export function fallbackReason(route: WorkerRoutingPreview): string {
  return route.fallback?.kind === 'none' ? route.fallback.reason : '';
}

/** Whether any part of the route is the person's own choice, not Friday's recommendation. */
export function isPersonal(route: WorkerRoutingPreview): boolean {
  return !!(route.personal?.model || route.personal?.effort || route.personal?.fallback);
}

/** The select's value for a named route; the same spelling the CLI takes. */
function routeKey(choice: { model: string; connection: string }): string {
  return `route:${choice.model}@${choice.connection}`;
}

/**
 * The pair of a kind of task, as a short list: what runs it, and what continues when that reaches
 * its quota. "Charged per use" is a chip of its own, "No fallback available" comes with its reason.
 */
export function workerPair(route: WorkerRoutingPreview): HTMLElement {
  const why = fallbackReason(route);
  return h(
    'dl',
    { class: 'pn-worker-pair' },
    h('div', { class: 'pn-worker-primary' }, h('dt', null, 'Primary'), h('dd', null, routeLine(route))),
    h(
      'div',
      { class: 'pn-worker-fallback', dataset: { kind: route.fallback?.kind ?? 'none' } },
      h('dt', null, 'Fallback on quota'),
      h(
        'dd',
        null,
        fallbackWords(route),
        fallbackCharged(route) ? [' ', h('span', { class: 'pn-charged' }, CHARGED_PER_USE)] : null,
      ),
      why ? h('dd', { class: 'pn-worker-why' }, why) : null,
    ),
  );
}

/**
 * Model, effort and "Fallback on quota" for each kind of task: the one control PC setup and
 * Settings both use. `save` gets all three, so saving one never resets another. A save that is
 * refused (its promise rejects) says why beside the button, in the refusal's own words.
 */
export function workerPreferences(
  routes: readonly WorkerRoutingPreview[],
  models: readonly WorkerModel[],
  save: (role: string, preference: Preference) => Promise<void>,
): HTMLElement {
  const available = models.filter((entry) => entry.vendors?.length);
  return h(
    'div',
    null,
    routes.map((route) => {
      let model = route.personal?.model ?? '';
      let effort: NonNullable<Preference['effort']> | '' = route.personal?.effort ?? '';
      const options = [
        { value: '', label: 'Automatic' },
        ...available.map((entry) => ({ value: entry.id, label: modelName(entry.id) })),
      ];
      if (model && !options.some((option) => option.value === model))
        options.push({ value: model, label: `${modelName(model)} · Unavailable` });
      const modelSelect = select(options, model, (value) => {
        model = value;
      });
      const effortSelect = select<NonNullable<Preference['effort']> | ''>(
        [
          { value: '', label: 'Automatic' },
          { value: 'low', label: 'Low' },
          { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' },
        ],
        effort,
        (value) => {
          effort = value;
        },
      );

      // The three kinds of value: Automatic, Wait for primary, or one named route.
      const saved = route.personal?.fallback ?? null;
      const choices = new Map<string, WorkerFallbackChoice | null>([
        ['auto', null],
        ['wait', { mode: 'wait' }],
      ]);
      const fallbackOptions = [
        { value: 'auto', label: 'Automatic' },
        { value: 'wait', label: 'Wait for primary' },
      ];
      for (const option of route.fallback_options ?? []) {
        const key = routeKey(option);
        choices.set(key, { mode: 'route', model: option.model, connection: option.connection });
        fallbackOptions.push({
          value: key,
          label: `${option.model_label} · ${option.connection_label}${option.metered ? ` · ${CHARGED_PER_USE}` : ''}`,
        });
      }
      // A saved route that can no longer run is kept and shown, never swapped for another.
      if (saved?.mode === 'route' && !choices.has(routeKey(saved))) {
        choices.set(routeKey(saved), saved);
        fallbackOptions.push({
          value: routeKey(saved),
          label: `${modelName(saved.model)} · ${hostLabel(saved.connection)} · Unavailable`,
        });
      }
      let fallback = saved?.mode === 'route' ? routeKey(saved) : saved?.mode === 'wait' ? 'wait' : 'auto';
      const fallbackSelect = select(fallbackOptions, fallback, (value) => {
        fallback = value;
      });

      const refused = h('p', { class: 'field-error pn-worker-error', role: 'alert', hidden: true });
      const apply = button('Save preference', () => {
        apply.disabled = true;
        refused.hidden = true;
        setText(refused, '');
        save(route.role, {
          model: model || null,
          effort: effort || null,
          fallback: choices.get(fallback) ?? null,
        })
          .catch((e: unknown) => {
            // Nothing was saved: the reason stays here until the next try.
            setText(refused, errorDetail(e));
            refused.hidden = false;
          })
          .finally(() => {
            apply.disabled = false;
          });
      });
      return h(
        'section',
        { class: 'pn-worker-preference', dataset: { role: route.role } },
        h('h4', null, route.label),
        workerPair(route),
        h('p', { class: 'muted' }, route.reason),
        h(
          'div',
          { class: 'pn-grid2' },
          field('Model', modelSelect).el,
          field(
            'Effort',
            effortSelect,
            route.effort_host_controlled
              ? { hint: `${SET_IN_EDITOR}: the tool this runs in chooses the effort itself.` }
              : {},
          ).el,
        ),
        field('Fallback on quota', fallbackSelect, {
          hint: 'What continues the task when the primary reaches its quota.',
        }).el,
        apply,
        refused,
      );
    }),
  );
}

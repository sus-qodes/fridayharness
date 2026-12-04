import type { WorkerRoutingPreview } from '@friday/protocol';
import { hostLabel, modelName } from '../model/models.js';
import { button, h } from '../ui/dom.js';
import { field, select } from './common.js';

type Preference = NonNullable<WorkerRoutingPreview['personal']>;
type WorkerModel = { id: string; vendors?: readonly string[] | null };

/** "Claude Sonnet 5.5 · Claude Code · medium effort": what a kind of task runs with, by name. */
export function routeLine(route: WorkerRoutingPreview): string {
  if (!route.model) {
    return route.personal?.model ? `${modelName(route.personal.model)} is unavailable` : 'No ready recommendation';
  }
  const connection = route.connection ? hostLabel(route.connection) : 'any connected tool';
  const effort = route.effort ? `${route.effort} effort` : 'effort set by the tool';
  return `${modelName(route.model)} · ${connection} · ${effort}`;
}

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
      const apply = button('Save preference', () => {
        apply.disabled = true;
        void save(route.role, { model: model || null, effort: effort || null }).finally(() => {
          apply.disabled = false;
        });
      });
      return h(
        'section',
        { class: 'pn-worker-preference' },
        h('h4', null, route.label),
        h('p', { class: 'muted' }, routeLine(route)),
        h('p', { class: 'muted' }, route.reason),
        h('div', { class: 'pn-grid2' }, field('Model', modelSelect).el, field('Effort', effortSelect).el),
        apply,
      );
    }),
  );
}

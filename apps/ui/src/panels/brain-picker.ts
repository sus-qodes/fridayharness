import type { BrainCatalogEntry, BrainChoice } from '@friday/protocol';
import { modelName } from '../model/models.js';
import { button, h, replace } from '../ui/dom.js';
import { field, select } from './common.js';
import { CHARGED_PER_USE } from './worker-preferences.js';

/**
 * Use the same model-first control on the PC and in project Settings. `saveLabel` names the save
 * button where saving also moves on (PC setup's "Save and continue").
 *
 * `recommended` is the pair "Use recommended model" saves, as Friday worked it out (the tool scan's
 * `recommended_brain`, the daemon's brain catalog): one rule, kept in one place (`recommendedBrain`
 * in the routing package). Nothing is worked out here, so a key that is charged per call is never
 * offered as the recommendation; with none, the button is not shown and the person chooses.
 *
 * A connection that is charged per use is never chosen for the person: it is marked in the list,
 * it is not preselected even when it is the only ready one, and no button saves it in one press.
 */
export function brainPicker(
  models: readonly BrainCatalogEntry[],
  current: BrainChoice | null,
  save: (choice: BrainChoice) => Promise<void>,
  {
    saveLabel = 'Save planning model',
    recommended = null,
  }: { saveLabel?: string; recommended?: BrainChoice | null } = {},
): HTMLElement {
  const el = h('div', { class: 'pn-brain-picker' });
  if (!models.length) {
    el.append(h('p', null, 'No models available. Check your connections to continue.'));
    return el;
  }
  let model = current?.model ?? '';
  let provider = current?.provider ?? '';
  let saving = false;
  const metered = (choice: BrainChoice) =>
    !!models.find((e) => e.model === choice.model)?.connections.find((c) => c.provider === choice.provider)?.metered;
  // Whoever passes the pair, a charged connection is not offered as the one-press choice.
  const suggested = recommended && !metered(recommended) ? recommended : null;
  const savedMissing = current && !models.some((entry) => entry.model === current.model);
  const modelSelect = select(
    [
      { value: '', label: 'Choose a model' },
      ...models.map((entry) => ({
        value: entry.model,
        label: `${modelName(entry.model)}${entry.connections.some((c) => c.ready) ? '' : ' · Needs connection'}`,
      })),
      ...(savedMissing ? [{ value: current.model, label: `${modelName(current.model)} · Unavailable` }] : []),
    ],
    model,
    (value) => {
      model = value;
      provider = '';
      drawConnection();
    },
  );
  const controls = h('div', { class: 'pn-actions' });
  const connection = h('div');
  const message = h('p', { class: 'muted', role: 'status' });

  function drawConnection() {
    const options = models.find((entry) => entry.model === model)?.connections ?? [];
    const ready = options.filter((option) => option.ready);
    if (!options.some((option) => option.provider === provider)) {
      const only = ready.length === 1 ? ready[0] : undefined;
      provider = only && !only.metered ? only.provider : '';
    }
    const pick = select(
      [
        { value: '', label: 'Choose a connection' },
        ...options.map((option) => ({
          value: option.provider,
          label: option.metered ? `${option.label} · ${CHARGED_PER_USE}` : option.label,
        })),
      ],
      provider,
      (value) => {
        provider = value;
        drawConnection();
      },
    );
    pick.disabled = saving || !options.length;
    const picked = options.find((item) => item.provider === provider);
    message.textContent = model
      ? (picked?.reason ??
        (picked?.metered
          ? 'Calls through this connection cost money. Friday asks inside the project before any paid call.'
          : options.length
            ? ''
            : 'This model has no supported planning connection here.'))
      : '';
    controls.replaceChildren(
      button(saveLabel, () => void submit({ model, provider }), { disabled: saving || !model || !provider }),
      ...(suggested
        ? [
            button(
              'Use recommended model',
              () => {
                model = suggested.model;
                provider = suggested.provider;
                modelSelect.value = model;
                void submit({ model, provider });
              },
              { disabled: saving },
            ),
          ]
        : []),
    );
    replace(connection, field('Connection', pick).el);
  }

  async function submit(choice: BrainChoice) {
    saving = true;
    modelSelect.disabled = true;
    drawConnection();
    try {
      await save(choice);
    } finally {
      saving = false;
      modelSelect.disabled = false;
      drawConnection();
    }
  }
  drawConnection();
  el.append(h('div', { class: 'pn-grid2' }, field('Planning model', modelSelect).el, connection), message, controls);
  return el;
}

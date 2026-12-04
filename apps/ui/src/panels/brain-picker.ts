import type { BrainCatalogEntry, BrainChoice } from '@friday/protocol';
import { modelName } from '../model/models.js';
import { button, h, replace } from '../ui/dom.js';
import { field, select } from './common.js';

/**
 * Use the same model-first control on the PC and in project Settings. `saveLabel` names the save
 * button where saving also moves on (PC setup's "Save and continue").
 */
export function brainPicker(
  models: readonly BrainCatalogEntry[],
  current: BrainChoice | null,
  save: (choice: BrainChoice) => Promise<void>,
  { saveLabel = 'Save brain choice' }: { saveLabel?: string } = {},
): HTMLElement {
  const el = h('div', { class: 'pn-brain-picker' });
  if (!models.length) {
    el.append(h('p', null, 'No models available. Check your connections to continue.'));
    return el;
  }
  let model = current?.model ?? '';
  let provider = current?.provider ?? '';
  let saving = false;
  const recommended = models.find((entry) => entry.connections.some((connection) => connection.ready));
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
      provider = ready.length === 1 ? (ready[0]?.provider ?? '') : '';
    }
    const pick = select(
      [
        { value: '', label: 'Choose a connection' },
        ...options.map((option) => ({
          value: option.provider,
          label: option.label,
        })),
      ],
      provider,
      (value) => {
        provider = value;
        drawConnection();
      },
    );
    pick.disabled = saving || !options.length;
    message.textContent = model
      ? (options.find((item) => item.provider === provider)?.reason ??
        (options.length ? '' : 'This model has no supported planning connection here.'))
      : '';
    controls.replaceChildren(
      button(saveLabel, () => void submit({ model, provider }), { disabled: saving || !model || !provider }),
      ...(recommended
        ? [
            button(
              'Use recommended brain',
              () => {
                model = recommended.model;
                provider = recommended.connections.find((item) => item.ready)?.provider ?? '';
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
  el.append(h('div', { class: 'pn-grid2' }, field('Brain model', modelSelect).el, connection), message, controls);
  return el;
}

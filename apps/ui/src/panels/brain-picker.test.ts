/**
 * Friday's brain is one pair, a model and the connection that reaches it (docs/ONBOARDING.md
 * "Friday's brain and worker models"). The picker works out no recommendation of its own, and a
 * connection that is charged per use is never chosen for the person.
 */
import type { BrainCatalogEntry, BrainChoice } from '@friday/protocol';
import { describe, expect, it, vi } from 'vitest';
import { brainPicker } from './brain-picker.js';
import { buttonBy, buttons, choose, controlBy, flush } from './test-support.js';

const gpt: BrainCatalogEntry = {
  model: 'openai/gpt-6.1-sol',
  connections: [{ provider: 'codex', label: 'Codex', ready: true, reason: null, metered: false }],
};
/** Ready through a key, and through Claude Code once that is set up. */
const opus: BrainCatalogEntry = {
  model: 'claude-opus-5-5',
  connections: [
    { provider: 'anthropic', label: 'Anthropic API', ready: true, reason: null, metered: true },
    { provider: 'claude-code', label: 'Claude Code', ready: false, reason: 'Connection needs setup' },
  ],
};
const sol: BrainChoice = { model: 'openai/gpt-6.1-sol', provider: 'codex' };

function mount(
  models: BrainCatalogEntry[],
  current: BrainChoice | null,
  options: Parameters<typeof brainPicker>[3] = {},
) {
  const save = vi.fn(async () => undefined);
  const el = brainPicker(models, current, save, options);
  document.body.replaceChildren(el);
  const labels = () => buttons(el).map((b) => b.textContent);
  return { el, save, labels };
}

describe('the brain picker', () => {
  it('offers the recommendation it is given, and saves that pair in one press', async () => {
    const { el, save, labels } = mount([opus, gpt], null, { recommended: sol });
    expect(labels()).toEqual(['Save planning model', 'Use recommended model']);
    buttonBy(el, 'Use recommended model').click();
    await flush();
    expect(save.mock.calls).toEqual([[sol]]);
  });

  it('works out no recommendation of its own: with none given, there is no such button', () => {
    // Sol is ready and free of charge, and still nothing is offered unless Friday named it.
    expect(mount([gpt], null).labels()).toEqual(['Save planning model']);
    expect(mount([gpt], null, { recommended: null }).labels()).toEqual(['Save planning model']);
  });

  it('never offers a connection that is charged per use as the one-press choice', () => {
    const { labels } = mount([opus, gpt], null, { recommended: { model: 'claude-opus-5-5', provider: 'anthropic' } });
    expect(labels()).toEqual(['Save planning model']);
  });

  it('preselects the only ready connection, unless using it costs money', () => {
    const free = mount([opus, gpt], null);
    choose(controlBy<HTMLSelectElement>(free.el, 'Planning model'), 'openai/gpt-6.1-sol');
    expect(controlBy<HTMLSelectElement>(free.el, 'Connection').value).toBe('codex');
    expect(buttonBy(free.el, 'Save planning model').disabled).toBe(false);

    const charged = mount([opus, gpt], null);
    choose(controlBy<HTMLSelectElement>(charged.el, 'Planning model'), 'claude-opus-5-5');
    const connection = controlBy<HTMLSelectElement>(charged.el, 'Connection');
    // The key is the only ready way to Opus here, and it is still the person who picks it.
    expect(connection.value).toBe('');
    expect(buttonBy(charged.el, 'Save planning model').disabled).toBe(true);
    expect([...connection.options].map((o) => o.textContent)).toEqual([
      'Choose a connection',
      'Anthropic API · Charged per use',
      'Claude Code',
    ]);
  });

  it('lets the person choose a charged connection themselves, and says what that means', async () => {
    const { el, save } = mount([opus, gpt], null);
    choose(controlBy<HTMLSelectElement>(el, 'Planning model'), 'claude-opus-5-5');
    choose(controlBy<HTMLSelectElement>(el, 'Connection'), 'anthropic');
    expect(el.querySelector('[role="status"]')?.textContent).toBe(
      'Calls through this connection cost money. Friday asks inside the project before any paid call.',
    );
    buttonBy(el, 'Save planning model').click();
    await flush();
    expect(save.mock.calls).toEqual([[{ model: 'claude-opus-5-5', provider: 'anthropic' }]]);
  });

  it('says why a connection is not ready, and keeps a saved model the registry no longer lists', () => {
    const { el } = mount([opus, gpt], { model: 'claude-opus-5-5', provider: 'claude-code' });
    expect(controlBy<HTMLSelectElement>(el, 'Connection').value).toBe('claude-code');
    expect(el.querySelector('[role="status"]')?.textContent).toBe('Connection needs setup');

    const old = mount([gpt], { model: 'retired-model', provider: 'codex' });
    const model = controlBy<HTMLSelectElement>(old.el, 'Planning model');
    expect(model.value).toBe('retired-model');
    expect([...model.options].at(-1)?.textContent).toBe('retired-model · Unavailable');
  });

  it('names the save button as its screen needs, and says so when nothing can be chosen', () => {
    expect(mount([gpt], null, { saveLabel: 'Save and continue' }).labels()).toEqual(['Save and continue']);
    const none = mount([], null, { recommended: sol });
    expect(none.labels()).toEqual([]);
    expect(none.el.textContent).toContain('No models available.');
  });
});

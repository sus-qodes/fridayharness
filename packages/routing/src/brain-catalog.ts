import type { ModelRecord } from './registry.js';

interface BrainCatalogEntry {
  model: string;
  connections: { provider: string; label: string; ready: boolean; reason: string | null }[];
}

/** The name to send on this connection, using the registry's provider and harness mappings. */
export function brainModelFor(model: ModelRecord, connection: string): string | null {
  const { id, provider, vendors, local } = model;
  if (id === 'auto' || id === 'antigravity-default') return null;
  switch (connection) {
    case 'claude-code':
      return vendors.includes(connection) ? id : null;
    case 'anthropic':
      return provider === 'anthropic' && !id.includes('/') ? id : null;
    case 'codex':
      return vendors.includes(connection) ? id.replace(/^openai\//, '') : null;
    case 'openai':
      return provider === 'openai' ? id.replace(/^openai\//, '') : null;
    case 'gemini':
      return provider === 'google' && !vendors.includes('antigravity') ? id.replace(/^google\//, '') : null;
    case 'deepseek':
      return provider === 'deepseek' && !id.includes('/') ? id : null;
    case 'antigravity':
      return vendors.includes(connection) ? id : null;
    case 'local':
      return local ? id : null;
    case 'openrouter':
      return vendors.includes(connection) ? id : null;
    default:
      return null;
  }
}

export const BRAIN_CONNECTIONS = {
  'claude-code': 'Claude Code',
  anthropic: 'Anthropic API',
  codex: 'Codex',
  openai: 'OpenAI API',
  gemini: 'Gemini API',
  deepseek: 'DeepSeek API',
  openrouter: 'OpenRouter',
  antigravity: 'Antigravity CLI',
  local: 'Local model server',
};

export function brainCatalog(
  models: readonly ModelRecord[],
  check: (provider: string, model: ModelRecord) => string | null,
): BrainCatalogEntry[] {
  return models
    .filter((model) => model.id !== 'antigravity-default')
    .sort((a, b) => (b.capabilities.planning ?? 0) - (a.capabilities.planning ?? 0))
    .map((model) => ({
      model: model.id,
      connections: Object.entries(BRAIN_CONNECTIONS)
        .filter(([provider]) => brainModelFor(model, provider) !== null)
        .map(([provider, label]) => {
          const reason = check(provider, model);
          return { provider, label, reason, ready: reason === null };
        })
        .sort((a, b) => Number(b.ready) - Number(a.ready)),
    }))
    .sort((a, b) => Number(b.connections.some((c) => c.ready)) - Number(a.connections.some((c) => c.ready)));
}

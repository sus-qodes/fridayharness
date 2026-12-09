import { describe, expect, it } from 'vitest';
import { worktreeSetupHint } from './worktree-hint.js';

describe('what the board says while tasks get no copy of the project of their own', () => {
  it('names Project setup and its button before the first saved version', () => {
    const text = worktreeSetupHint(false, 'off') ?? '';
    expect(text).toContain('select “Initialize Git repository”');
    expect(text).toContain('Open Project setup');
  });

  it('says plainly that Friday starts no worker while the settings give no copies, and what still works', () => {
    const text = worktreeSetupHint(true, 'off') ?? '';
    expect(text).toContain('Friday starts no agent for a task that changes files');
    // Preparing a copy helps only an agent in the person's editor, and says so.
    expect(text).toContain('An agent you run in your editor can still take it');
    expect(text).toContain('select “Create worktree”');
    expect(text).not.toMatch(/friday task|task_|its own copy|task folder/i);
    expect(text.endsWith('.')).toBe(true);
  });

  it('says nothing while tasks get their own copies', () => {
    expect(worktreeSetupHint(true, 'per_task')).toBeNull();
  });
});

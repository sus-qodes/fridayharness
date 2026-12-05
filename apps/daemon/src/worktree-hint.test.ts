import { describe, expect, it } from 'vitest';
import { worktreeSetupHint } from './worktree-hint.js';

describe('what the board says while tasks get no copy of the project of their own', () => {
  it('names Project setup and its button before the first saved version', () => {
    const text = worktreeSetupHint(false, 'off') ?? '';
    expect(text).toContain('first Git version');
    expect(text).toContain('Open Project setup');
  });

  it('says plainly that Friday starts no worker while the settings give no copies, and what still works', () => {
    const text = worktreeSetupHint(true, 'off') ?? '';
    expect(text).toContain('Friday starts no worker for a task that changes files');
    // Preparing a copy helps only an agent in the person's editor, and says so.
    expect(text).toContain('An agent you run in your editor can still take it');
    expect(text).toContain('press “Prepare its own copy”');
    expect(text).not.toMatch(/worktree|friday task|task_/i);
    expect(text.endsWith('.')).toBe(true);
  });

  it('says nothing while tasks get their own copies', () => {
    expect(worktreeSetupHint(true, 'per_task')).toBeNull();
  });
});

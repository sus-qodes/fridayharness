import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { openDatabase } from '@friday/db';
import { type Actor, HarnessRegisterParams, type TaskView } from '@friday/protocol';
import { FakeClock, useTestWorkspace } from '@friday/test-support';
import { describe, expect, it } from 'vitest';
import { FridayState } from './index.js';
import type { StateConfig } from './service.js';

const PROJECT = 'proj_worktree_words';
const human: Actor = { kind: 'human', id: 'operator' };

/**
 * What the board says of a task that waits for its own copy of the project (2026-12-06). It is
 * read by a person who never opens a terminal: no command, no task id, and the thing to press
 * inside Friday is named. The copy is called a worktree, as the button is (docs/WORDING.md,
 * 2026-12-09), and never "its own copy" or "task folder".
 */
describe('the words for a task that waits for its own copy of the project', () => {
  const ws = useTestWorkspace();

  function setup(config: Partial<StateConfig>) {
    const db = ws().track(openDatabase(ws().dbPath));
    const state = new FridayState({
      db,
      clock: new FakeClock(),
      config: {
        requireWorktreeForWrites: true,
        worktreeRoot: path.join(ws().root, 'worktrees'),
        worktreeCommonDir: path.join(ws().projectDir, '.git'),
        ...config,
      },
    });
    state.ensureProject({ project_id: PROJECT, name: 'words', root_path: ws().projectDir });
    const goal = state.createGoal(PROJECT, human, { request: 'Change the menu', plan: false });
    const plan = state.proposePlan(PROJECT, human, goal.goal_id, {
      summary: 'One task',
      rationale: '',
      needs_human: null,
      trigger: 'test',
      tasks: [
        {
          key: 'menu',
          change: 'new',
          task_id: null,
          kind: 'implementation',
          summary: 'Change the menu',
          description: null,
          acceptance_criteria: ['done'],
          depends_on: [],
          scope: { write: ['src/**'], read: [] },
          role: 'developer',
          priority: 'normal',
          risk_level: 'low',
          note: null,
        },
      ],
    });
    const task = state.approvePlan(PROJECT, human, plan.plan_id, plan.version).created[0] as TaskView;
    const editor = (cwd: string) => {
      const caller = state.registerHarness(
        PROJECT,
        HarnessRegisterParams.parse({
          protocol_version: '1.0',
          project_id: PROJECT,
          harness_key: `editor-${cwd.length}`,
          vendor: 'claude-code',
          name: 'editor',
          attach_mode: 'attach',
          host: { cwd },
          agent: { agent_key: 'dev-1', role: 'developer' },
        }),
      );
      return state.q.findHarness(caller.harness_id) ?? undefined;
    };
    return { state, task, editor };
  }

  function plain(text: string | null): void {
    expect(text).toBeTruthy();
    expect(text).not.toMatch(/friday task|task_[a-z0-9]|its own copy|task folder/i);
    expect(text).toMatch(/\.$/);
  }

  it('names "Create worktree" when the task has no copy yet and its agent works in an editor', () => {
    const { state, task, editor } = setup({ worktreeMode: 'per_task' });
    const text = state.worktreeBlock(task, editor(ws().projectDir));
    plain(text);
    expect(text).toContain('Open the task, select “Create worktree”');
    // An agent Friday starts gets its copy by itself: nothing to say.
    expect(state.worktreeBlock(task)).toBeNull();
  });

  it('says where the copy is when it exists and the editor is open somewhere else', () => {
    const { state, task, editor } = setup({ worktreeMode: 'per_task' });
    const branch = `friday/${task.task_id}`;
    const folder = path.join(ws().root, 'worktrees', 'menu');
    const admin = path.join(ws().projectDir, '.git', 'worktrees', 'menu');
    mkdirSync(folder, { recursive: true });
    mkdirSync(admin, { recursive: true });
    writeFileSync(path.join(folder, '.git'), `gitdir: ${admin}\n`);
    writeFileSync(path.join(admin, 'commondir'), '../..\n');
    writeFileSync(path.join(admin, 'gitdir'), `${path.join(folder, '.git')}\n`);
    writeFileSync(path.join(admin, 'HEAD'), `ref: refs/heads/${branch}\n`);
    state.recordWorktree(PROJECT, human, task.task_id, {
      path: folder,
      branch,
      base_commit: 'a'.repeat(40),
      warnings: [],
    });
    const text = state.worktreeBlock(task, editor(ws().projectDir));
    expect(text).toBe(
      `This task has its own worktree at ${folder}. Open that folder in your editor so the agent there can take the task.`,
    );
    // The editor open in that copy takes it.
    expect(state.worktreeBlock(task, editor(folder))).toBeNull();
  });

  it('sends the person to Project setup when copies are off and the daemon gave no reason', () => {
    const { state, task } = setup({ worktreeMode: 'off', worktreeSetupHint: null });
    const text = state.worktreeBlock(task);
    plain(text);
    expect(text).toContain('Open Project setup');
  });
});

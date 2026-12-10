/**
 * Pushing the folder's branch from the interface (2026-12-10): what the line under "Merged into
 * main." shows for each state of the folder, what is asked before a push, and what is sent.
 */
import type { PushPlanView } from '@friday/protocol';
import { describe, expect, it } from 'vitest';
import type { DesktopCommands } from '../shell/context.js';
import { makeContext, type TestContext } from '../test/context.js';
import {
  asPushPlan,
  PUSH_PLAN_FRESH_MS,
  pushable,
  pushedWords,
  pushLine,
  pushNow,
  pushQuestion,
} from './push-action.js';
import { buttonBy } from './test-support.js';

const HEAD = '0123456789abcdef0123456789abcdef01234567';

const plan = (over: Partial<PushPlanView> = {}): PushPlanView => ({
  state: 'ready',
  reason: null,
  branch: 'main',
  head: HEAD,
  remote: 'origin',
  remote_branch: 'main',
  remote_url: 'github.com/acme/shop',
  sets_upstream: false,
  commits: 2,
  subjects: ['Fix tax rounding', 'Add the loyalty page'],
  ...over,
});

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

const desktop = (ctx: TestContext): void => {
  (ctx as { platform: unknown }).platform = { ...ctx.platform, kind: 'tauri', desktop: {} as DesktopCommands };
};

const PUSHED = {
  status: 'pushed',
  branch: 'main',
  remote: 'origin',
  remote_branch: 'main',
  head: HEAD,
  commits: 2,
  sets_upstream: false,
};

describe('the question before a push', () => {
  it('names the branch, the remote and the commits, the person’s own among them', () => {
    const q = pushQuestion(plan());
    expect(q.title).toBe('Push main to origin?');
    expect(q.confirmLabel).toBe('Push');
    expect(q.danger).toBeUndefined();
    expect(q.body).toEqual([
      'This sends 2 commits from main to origin/main (github.com/acme/shop), the same way "git push" would in your project folder.',
      'Every commit on main that origin doesn’t have is sent, your own included.',
      '• Fix tax rounding',
      '• Add the loyalty page',
      'Nothing is force-pushed. If origin has commits your branch doesn’t have, Git refuses and nothing changes.',
    ]);
  });

  it('says how many more commits go than it lists, and says a first push as publishing', () => {
    const many = pushQuestion(plan({ commits: 12 }));
    expect(many.body).toContain('…and 10 more');
    expect((many.body as string[])[0]).toContain('This sends 12 commits from main to origin/main');

    const first = pushQuestion(plan({ sets_upstream: true, commits: 1, subjects: ['init'], remote_url: null }));
    expect((first.body as string[])[0]).toBe(
      'This publishes main to origin as a new branch with 1 commit, and makes it the upstream of main, the same way "git push -u" would in your project folder.',
    );
    expect(first.body).not.toContain('…and 0 more');
  });

  it('shows hidden characters of a commit’s first line as marks', () => {
    const q = pushQuestion(plan({ subjects: ['Safe‮ name'] }));
    expect(q.body).toContain('• Safe⟨U+202E⟩ name');
  });
});

describe('what a push says', () => {
  it('says where the branch went, or that the remote had it', () => {
    expect(pushedWords({ ...PUSHED, status: 'pushed' })).toBe('Pushed main to origin/main.');
    expect(pushedWords({ ...PUSHED, status: 'already', commits: 0 })).toBe(
      'Nothing to push. origin/main already has these commits.',
    );
    expect(pushedWords({ ...PUSHED, status: 'pushed', remote_branch: 'trunk' })).toBe('Pushed main to origin/trunk.');
  });

  it('reads only a plan as a plan', () => {
    expect(asPushPlan(null)).toBeNull();
    expect(asPushPlan({ error: 'not found' })).toBeNull();
    expect(asPushPlan({ state: 'ready', head: HEAD })).toMatchObject({ commits: 0, subjects: [] });
    expect(pushable(plan())).toBe(true);
    expect(pushable(plan({ state: 'up_to_date', commits: 0 }))).toBe(false);
    expect(pushable(plan({ head: null }))).toBe(false);
    expect(pushable(plan({ commits: 0 }))).toBe(false);
    expect(pushable(null)).toBe(false);
  });
});

describe('pushing from one click', () => {
  it('in a browser: reads the plan at the click, asks, and sends the commit that was shown', async () => {
    const ctx = makeContext({
      answers: { 'GET /folder/push': plan(), 'POST /folder/push': PUSHED },
    });
    expect(await pushNow(ctx)).toBe('pushed');
    expect(ctx.confirms).toHaveLength(1);
    expect(ctx.confirms[0]?.title).toBe('Push main to origin?');
    expect(ctx.transport.to('POST', '/folder/push').map((c) => c.body)).toEqual([{ head: HEAD }]);
    expect(ctx.toasts).toEqual([{ kind: 'success', text: 'Pushed main to origin/main.' }]);
  });

  it('sends nothing when the person says no', async () => {
    const ctx = makeContext({ answers: { 'GET /folder/push': plan(), 'POST /folder/push': PUSHED } });
    ctx.confirmAnswer = false;
    expect(await pushNow(ctx)).toBe('stopped');
    expect(ctx.transport.to('POST', '/folder/push')).toHaveLength(0);
    expect(ctx.toasts).toEqual([]);
  });

  it('asks nothing and sends nothing when there is nothing to push, and says why', async () => {
    for (const [p, kind, text] of [
      [
        plan({ state: 'up_to_date', commits: 0, reason: 'origin/main already has everything on main.' }),
        'info',
        'Nothing was pushed. origin/main already has everything on main.',
      ],
      [
        plan({ state: 'blocked', reason: 'origin/main has 1 commit your branch doesn’t have. Pull, then push again.' }),
        'warn',
        'Nothing was pushed. origin/main has 1 commit your branch doesn’t have. Pull, then push again.',
      ],
    ] as const) {
      const ctx = makeContext({ answers: { 'GET /folder/push': p, 'POST /folder/push': PUSHED } });
      expect(await pushNow(ctx)).toBe('stopped');
      expect(ctx.confirms).toHaveLength(0);
      expect(ctx.transport.to('POST', '/folder/push')).toHaveLength(0);
      expect(ctx.toasts).toEqual([{ kind, text }]);
    }
    // A daemon that does not answer: nothing is pushed blind.
    const dark = makeContext({
      answers: {
        'GET /folder/push': () => {
          throw new Error('timed out');
        },
      },
    });
    expect(await pushNow(dark)).toBe('stopped');
    expect(dark.transport.to('POST', '/folder/push')).toHaveLength(0);
    expect(dark.toasts[0]?.text).toBe('Nothing was pushed. Friday couldn’t check what a push would do.');
  });

  it('on the desktop: the app’s own window asks, so the page asks nothing and names no commit', async () => {
    const ctx = makeContext({ answers: { 'POST /folder/push': PUSHED } });
    desktop(ctx);
    expect(await pushNow(ctx)).toBe('pushed');
    expect(ctx.confirms).toHaveLength(0);
    expect(ctx.transport.to('GET', '/folder/push')).toHaveLength(0);
    expect(ctx.transport.to('POST', '/folder/push').map((c) => c.body)).toEqual([{ head: '' }]);
  });

  it('says what git refused', async () => {
    const ctx = makeContext({
      answers: {
        'GET /folder/push': plan(),
        'POST /folder/push': () => {
          throw new Error('origin has commits your branch doesn’t have. Pull, then push again. Nothing was pushed.');
        },
      },
    });
    expect(await pushNow(ctx)).toBe('stopped');
    expect(ctx.toasts).toEqual([
      {
        kind: 'error',
        text: 'Couldn’t push',
        detail: 'origin has commits your branch doesn’t have. Pull, then push again. Nothing was pushed.',
      },
    ]);
  });
});

describe('the line under "Merged into main."', () => {
  it('shows nothing until the folder is read, and nothing in a project without a remote', async () => {
    const ctx = makeContext({
      answers: { 'GET /folder/push': plan({ state: 'no_remote', remote: null, remote_branch: null, commits: 0 }) },
    });
    const line = pushLine(ctx);
    expect(line.el.hidden).toBe(true);
    line.sync('a');
    expect(line.el.hidden).toBe(true);
    await settle();
    expect(line.el.hidden).toBe(true);
    expect(line.el.textContent).toBe('');
    expect(line.el.dataset.state).toBe('no_remote');

    const dark = makeContext({
      answers: {
        'GET /folder/push': () => {
          throw new Error('timed out');
        },
      },
    });
    const none = pushLine(dark);
    none.sync('a');
    await settle();
    expect(none.el.hidden).toBe(true);
  });

  it('offers Push when there are commits to push, and says where the branch stands afterwards', async () => {
    let current = plan();
    const ctx = makeContext({
      answers: {
        'GET /folder/push': () => current,
        'POST /folder/push': () => {
          current = plan({
            state: 'up_to_date',
            commits: 0,
            subjects: [],
            reason: 'origin/main already has everything on main.',
          });
          return PUSHED;
        },
      },
    });
    let pushed = 0;
    const line = pushLine(ctx, { onPushed: () => (pushed += 1) });
    line.sync('merge-1');
    await settle();
    expect(line.el.hidden).toBe(false);
    expect(line.el.querySelector('.push-text')?.textContent).toBe('Not pushed yet. 2 commits to push.');
    const btn = buttonBy(line.el, 'Push to origin');
    expect(btn.title).toBe('Push main to origin/main. Friday asks first.');

    btn.click();
    expect(buttonBy(line.el, 'Pushing…').disabled).toBe(true);
    await settle();
    expect(ctx.confirms).toHaveLength(1);
    expect(ctx.transport.to('POST', '/folder/push').map((c) => c.body)).toEqual([{ head: HEAD }]);
    expect(line.el.textContent).toBe('Up to date with origin/main.');
    expect(line.el.querySelector('button')).toBeNull();
    expect(pushed).toBe(1);
  });

  it('keeps the button after a push the person cancelled, and says what is in the way', async () => {
    const ctx = makeContext({ answers: { 'GET /folder/push': plan({ commits: 1, subjects: ['One'] }) } });
    ctx.confirmAnswer = false;
    const line = pushLine(ctx);
    line.sync('a');
    await settle();
    expect(line.el.querySelector('.push-text')?.textContent).toBe('Not pushed yet. 1 commit to push.');
    buttonBy(line.el, 'Push to origin').click();
    await settle();
    expect(ctx.transport.to('POST', '/folder/push')).toHaveLength(0);
    expect(buttonBy(line.el, 'Push to origin').disabled).toBe(false);

    const blocked = makeContext({
      answers: {
        'GET /folder/push': plan({
          state: 'blocked',
          reason: 'origin/main has 2 commits your branch doesn’t have. Pull, then push again.',
        }),
      },
    });
    const stuck = pushLine(blocked);
    stuck.sync('a');
    await settle();
    expect(stuck.el.textContent).toBe(
      'Not pushed. origin/main has 2 commits your branch doesn’t have. Pull, then push again.',
    );
    expect(stuck.el.querySelector('button')).toBeNull();
  });

  it('reads the folder again for another merge, or when what it read has grown old, and not at every draw', async () => {
    const ctx = makeContext({ answers: { 'GET /folder/push': plan() } });
    const reads = () => ctx.transport.to('GET', '/folder/push').length;
    const line = pushLine(ctx);
    line.sync('merge-1');
    await settle();
    expect(reads()).toBe(1);
    line.sync('merge-1');
    line.sync('merge-1');
    await settle();
    expect(reads()).toBe(1);
    line.sync('merge-1|merge-2');
    await settle();
    expect(reads()).toBe(2);
    ctx.clock.now += PUSH_PLAN_FRESH_MS + 1;
    line.sync('merge-1|merge-2');
    await settle();
    expect(reads()).toBe(3);
    // After it is taken away it reads nothing and draws nothing.
    line.destroy();
    line.sync('merge-3');
    await settle();
    expect(reads()).toBe(3);
  });
});

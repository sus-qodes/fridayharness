import { describe, expect, it } from 'vitest';
import { noToolWords, type ToolRefusal } from './no-tool-words.js';

const off = (name: string): ToolRefusal => ({
  name,
  code: 'setup_disabled',
  short: `${name} is turned off in Friday's setup on this computer`,
});
const signedOut = (name: string): ToolRefusal => ({
  name,
  code: 'not_signed_in',
  short: `${name} is not signed in on this computer`,
});

/** Every sentence of a text ends with a full stop, and none ends twice. */
function wellEnded(text: string): void {
  expect(text.endsWith('.')).toBe(true);
  expect(text).not.toMatch(/\.\./);
  expect(text).not.toMatch(/;/);
}

describe('why no tool is started for a task, in words', () => {
  it('names the tools that share a reason together, once, and says what to do', () => {
    const text = noToolWords([off('Claude Code'), off('Codex'), off('Antigravity')]);
    expect(text).toBe(
      "Friday has no tool it may start for this: Claude Code, Codex and Antigravity are turned off in Friday's setup on this computer. Turn one on in Friday's setup and the task starts by itself.",
    );
    expect(text.match(/turned off/g)).toHaveLength(1);
    wellEnded(text);
  });

  it('keeps different reasons apart, each in a sentence of its own', () => {
    const text = noToolWords([off('Claude Code'), off('Codex'), signedOut('Antigravity')]);
    expect(text).toBe(
      "Friday has no tool it may start for this. Claude Code and Codex are turned off in Friday's setup on this computer. Antigravity is not signed in on this computer. Turn Claude Code or Codex on in Friday's setup, or sign in to Antigravity, and the task starts by itself.",
    );
    wellEnded(text);
  });

  it('says each of the reasons a tool can have in plain words', () => {
    const one = (code: string, short = 'x') => noToolWords([{ name: 'Codex', code, short }]);
    expect(one('setup_disabled')).toBe(
      "Friday has no tool it may start for this: Codex is turned off in Friday's setup on this computer. Turn Codex on in Friday's setup and the task starts by itself.",
    );
    expect(one('not_signed_in')).toContain(
      'Codex is not signed in on this computer. Sign in to Codex and the task starts by itself.',
    );
    expect(one('sign_in_unverified')).toContain(
      'Friday could not see that Codex is signed in on this computer. Open Codex once and sign in to it, and the task starts by itself.',
    );
    expect(one('not_installed')).toContain(
      'Codex was not found on this computer. Install Codex and sign in to it, and the task starts by itself.',
    );
    expect(one('spend_not_approved')).toContain(
      'Sign in to Codex with your subscription instead of an API key and the task starts by itself.',
    );
    expect(one('start_failed')).toContain('Codex stopped each time Friday started it.');
    for (const code of [
      'setup_disabled',
      'not_signed_in',
      'sign_in_unverified',
      'not_installed',
      'spend_not_approved',
      'start_failed',
      'not_checked',
    ]) {
      wellEnded(one(code));
      expect(one(code), code).not.toContain('with your plan');
    }
  });

  it('says of several tools what is said of one, in the plural', () => {
    expect(noToolWords([signedOut('Claude Code'), signedOut('Codex')])).toBe(
      'Friday has no tool it may start for this: Claude Code and Codex are not signed in on this computer. Sign in to one and the task starts by itself.',
    );
    const failed = (name: string): ToolRefusal => ({ name, code: 'start_failed', short: 'x' });
    expect(noToolWords([failed('Claude Code'), failed('Codex')])).toContain(
      'Claude Code and Codex stopped each time Friday started them.',
    );
  });

  it('says when Friday tries a tool that kept stopping again, and promises no start before then', () => {
    const stopped: ToolRefusal = {
      name: 'Codex',
      code: 'start_failed',
      short: 'Codex stopped each time Friday started it',
      retry: '3:00 pm',
    };
    const mixed = noToolWords([off('Claude Code'), stopped, { ...off('Antigravity'), code: 'not_installed' }]);
    expect(mixed).toBe(
      "Friday has no tool it may start for this. Claude Code is turned off in Friday's setup on this computer. Codex stopped each time Friday started it. Antigravity was not found on this computer. Turn Claude Code on in Friday's setup, or install Antigravity and sign in to it, and the task starts by itself. Open Codex yourself once to see that it works. Friday tries Codex again at 3:00 pm.",
    );
    wellEnded(mixed);
    const alone = noToolWords([stopped]);
    expect(alone).toBe(
      'Friday has no tool it may start for this: Codex stopped each time Friday started it. Open Codex yourself once to see that it works. Friday tries Codex again at 3:00 pm.',
    );
    expect(alone).not.toContain('starts by itself');
    expect(noToolWords([stopped, { ...stopped, name: 'Antigravity', retry: '3:05 pm' }])).toContain(
      'Open Codex or Antigravity yourself once to see that they work. Friday tries Codex again at 3:00 pm and Antigravity at 3:05 pm.',
    );
  });

  it('asks nothing of the person when Friday could not look: it looks again by itself', () => {
    const unseen = (name: string): ToolRefusal => ({ name, code: 'not_checked', short: 'x' });
    const text = noToolWords([unseen('Claude Code'), unseen('Codex')]);
    expect(text).toBe(
      'Friday has no tool it may start for this: Friday could not check for Claude Code and Codex on this computer just now. Friday looks again in a moment, and the task starts by itself when it finds one.',
    );
    wellEnded(text);
  });

  it('says a reason it has no words for with the tool’s own, one tool at a time', () => {
    const text = noToolWords([
      {
        name: 'Codex',
        code: 'not_supported',
        short: 'the Codex on this computer cannot be started by Friday: it is older than 0.40.',
      },
      off('Claude Code'),
    ]);
    expect(text).toBe(
      "Friday has no tool it may start for this. The Codex on this computer cannot be started by Friday: it is older than 0.40. Claude Code is turned off in Friday's setup on this computer. Update Codex, or turn Claude Code on in Friday's setup, and the task starts by itself.",
    );
    wellEnded(text);
    expect(noToolWords([])).toBe('Friday has no tool it may start for this.');
  });
});

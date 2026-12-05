/**
 * The desktop Studio opens a project into the Chat (2026-12-05), as the browser does; the view the
 * project was left in on this computer comes first.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { makeSnapshot } from '../test/fixtures.js';
import { bootDesktopStudio, type DaemonStatus, type DesktopEnv } from './boot.js';

const INFO = {
  project_id: 'proj_000000000000000000000000t1',
  name: 'shop',
  root: 'C:/shop',
  port: 1,
  url: 'http://127.0.0.1:1',
  ui_api: 1,
  session: 3,
};

/** A shell whose Friday is ready, answering the board snapshot for any read. */
function fakeShell(): DesktopEnv {
  const ready: DaemonStatus = { state: 'ready' };
  return {
    pollMs: 1,
    core: {
      invoke: (async (cmd: string) => {
        if (cmd === 'daemon_status') return ready;
        if (cmd === 'project_info') return INFO;
        if (cmd === 'friday_request') return makeSnapshot();
        if (cmd === 'stream_open') return 1;
        return null;
      }) as DesktopEnv['core']['invoke'],
      Channel: class {
        readonly id = 7;
      } as unknown as DesktopEnv['core']['Channel'],
    },
    listen: async () => () => undefined,
  };
}

async function boot(): Promise<HTMLElement> {
  const root = document.createElement('div');
  document.body.append(root);
  await bootDesktopStudio(root, fakeShell());
  await new Promise((r) => setTimeout(r, 20));
  return root;
}

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
});

describe('the desktop Studio’s first view', () => {
  it('is the Chat: the conversations show, the board is one click away', async () => {
    const root = await boot();
    const app = root.querySelector('.sh-app') as HTMLElement;
    expect(app.classList.contains('sh-view-chat')).toBe(true);
    expect((root.querySelector('.sh-chat') as HTMLElement).hidden).toBe(false);
    expect((root.querySelector('.sh-studio') as HTMLElement).hidden).toBe(true);
    expect(root.querySelector('.sh-views [aria-current="page"]')?.textContent).toBe('Chat');
    expect(root.querySelector('.sh-chat .ch-composer')).not.toBeNull();

    (root.querySelector('.sh-views [aria-label="Spatial Canvas"]') as HTMLButtonElement).click();
    expect((root.querySelector('.sh-studio') as HTMLElement).hidden).toBe(false);
    expect(JSON.parse(localStorage.getItem(`friday.chat.${INFO.project_id}`) ?? '{}')).toMatchObject({
      view: 'canvas',
    });
  });

  it('is the board when the project was left there on this computer', async () => {
    localStorage.setItem(`friday.chat.${INFO.project_id}`, JSON.stringify({ view: 'canvas' }));
    const root = await boot();
    expect((root.querySelector('.sh-studio') as HTMLElement).hidden).toBe(false);
    expect((root.querySelector('.sh-chat') as HTMLElement).hidden).toBe(true);
    expect(root.querySelector('.sh-views [aria-current="page"]')?.textContent).toBe('Canvas');
  });
});

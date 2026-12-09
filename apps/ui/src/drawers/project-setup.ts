import type { ProjectIntentView, ProjectSetupView } from '@friday/protocol';
import { boardWorkerWords, WORKER_BY_ITSELF } from '../model/status.js';
import { field, plain, textarea } from '../panels/common.js';
import { errorDetail } from '../shell/act.js';
import { type AppContext, type Component, closeDrawer, openDrawer } from '../shell/context.js';
import { button, h, replace, setText } from '../ui/dom.js';
import { plural } from '../ui/format.js';

const POLL_MS = 1_200;

/** An agent in one of these has work in hand. */
const AGENT_AT_WORK: ReadonlySet<string> = new Set(['ASSIGNED', 'BUSY', 'WAITING']);
/** A session in one of these is not there now: its agent is not at work, whatever its row says. */
const HARNESS_AWAY: ReadonlySet<string> = new Set(['DISCONNECTED', 'RECONNECTING', 'TERMINATED']);

function indexStatus(view: ProjectSetupView): string {
  switch (view.state) {
    case 'pending':
      return 'Code indexing is queued';
    case 'running':
      return plain(view.graph?.lines.at(-1), 240) || 'Indexing…';
    case 'done':
      return view.graph?.stats ? `${view.graph.stats.files.toLocaleString()} source files indexed` : 'Code graph ready';
    case 'failed':
      return 'Code indexing failed';
    case 'skipped':
      return view.indexing_enabled ? 'Code indexing is waiting for Git' : 'Background indexing is off';
  }
}

/** Reports progress above the board and leaves the board usable. */
export function mountProjectSetupNotice(ctx: AppContext): Component {
  const status = h('span', { role: 'status' });
  const el = h(
    'aside',
    { class: 'sh-project-setup', hidden: true },
    status,
    button('Project setup', () => openDrawer(ctx, { kind: 'project-setup' })),
  );
  let stopped = false;
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const poll = async () => {
    try {
      const view = await ctx.api.projectSetup();
      if (stopped || !view?.state) return;
      el.hidden = view.state === 'done' || (view.state === 'skipped' && !view.indexing_enabled);
      setText(status, indexStatus(view));
      if (!el.hidden) timer = setTimeout(() => void poll(), view.state === 'running' ? POLL_MS : 4 * POLL_MS);
    } catch {
      if (!stopped) timer = setTimeout(() => void poll(), 5 * POLL_MS);
    }
  };
  const start = () => {
    if (started || !ctx.store.select('board')) return;
    started = true;
    void poll();
  };
  const off = ctx.store.subscribe('board', start);
  start();
  return {
    el,
    destroy() {
      stopped = true;
      off();
      clearTimeout(timer);
      el.remove();
    },
  };
}

const INTENT_FIELDS = [
  ['constraints', 'Constraints'],
  ['outcomes', 'Outcomes'],
  ['non_goals', 'Non-goals'],
  ['definition_of_done', 'Definition of done'],
] as const;

function showIntent(intent: ProjectIntentView, label: string): HTMLElement {
  return h(
    'div',
    { class: 'dr-setup-intent' },
    h('h4', null, `${label} · version ${intent.version}`),
    h('p', null, intent.objective),
    INTENT_FIELDS.map(([key, title]) =>
      intent[key].length
        ? h(
            'div',
            null,
            h('strong', null, title),
            h(
              'ul',
              null,
              intent[key].map((item) =>
                h(
                  'li',
                  null,
                  item.text,
                  item.from_paths.length ? h('small', { class: 'muted' }, ` · ${item.from_paths.join(', ')}`) : null,
                ),
              ),
            ),
          )
        : null,
    ),
  );
}

export function createProjectSetup(ctx: AppContext): Component & { title: string } {
  const workspace = h('section', { class: 'dr-setup-section' });
  const graph = h('section', { class: 'dr-setup-section', aria: { live: 'polite' } });
  const memory = h('section', { class: 'dr-setup-section' });
  const intent = h('section', { class: 'dr-setup-section' });
  const agents = h('section', { class: 'dr-setup-section' });
  const el = h('div', { class: 'dr-project-setup' }, workspace, graph, memory, intent, agents);
  workspace.append(h('p', { role: 'status' }, 'Loading project setup…'));
  const desktop = ctx.platform.desktop;
  let view: ProjectSetupView | null = null;
  let approved: ProjectIntentView | null = null;
  let proposed: ProjectIntentView | null = null;
  const rendered = new WeakMap<HTMLElement, string>();
  let stopped = false;
  let busy = false;
  let loading = false;
  let refreshDetails = false;
  let editing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** A button that runs an action: `failed` is what its error says ("Couldn’t …"). */
  function action(label: string, failed: string, run: () => Promise<unknown>): HTMLButtonElement {
    return button(
      label,
      async (event) => {
        if (busy) return;
        const trigger = event.currentTarget as HTMLButtonElement;
        busy = true;
        trigger.disabled = true;
        try {
          await ctx.act(failed, run);
          await refresh(true);
        } finally {
          busy = false;
          trigger.disabled = false;
        }
      },
      { class: 'btn' },
    );
  }

  function renderWorkspace() {
    const info = view?.workspace;
    if (!info) return;
    const board = ctx.store.select('board');
    replace(
      workspace,
      h('h3', null, 'Project folder'),
      h(
        'p',
        null,
        info.has_git
          ? `${info.branch ?? 'Detached HEAD'} · ${info.has_commit ? 'Git history found' : 'No commits yet'}`
          : 'This folder isn’t a Git repository.',
      ),
      h(
        'p',
        null,
        info.worktrees_mode === 'per_task'
          ? 'Task worktrees are available.'
          : info.restart_for_worktrees && desktop
            ? 'Task worktrees are off for this session. Restart Friday to turn them on.'
            : 'Task worktrees are off for this session.',
      ),
      info.restart_for_worktrees && desktop
        ? action('Restart Friday', 'Couldn’t restart Friday', () => desktop.restart())
        : null,
      !info.has_commit
        ? desktop?.saveFirstVersion
          ? action('Initialize Git repository', 'Couldn’t initialize the Git repository', async () => {
              if ((await desktop.saveFirstVersion?.()) && view?.indexing_enabled) await ctx.api.retryProjectIndex();
            })
          : h(
              'p',
              null,
              'To initialize a Git repository, run ',
              h('code', null, 'friday git-start'),
              ' in this folder.',
            )
        : null,
      h(
        'p',
        null,
        info.checks.length
          ? `Project checks: ${info.checks.join(', ')}`
          : info.suggested_checks.length
            ? `Suggested checks: ${info.suggested_checks.join(', ')}`
            : 'No project checks configured.',
      ),
      h(
        'div',
        { class: 'pn-actions pn-actions-start' },
        button('Configure checks', () => openDrawer(ctx, { kind: 'settings', tab: 'checks' })),
        board?.policy_untrusted
          ? button('Review project permissions', () => openDrawer(ctx, { kind: 'settings', tab: 'policy' }))
          : null,
        button('Refresh', () => void refresh(true)),
      ),
    );
    replace(
      memory,
      h('h3', null, 'Memory'),
      h('p', null, info.has_memory ? 'Saved memory is available.' : 'No saved memory yet.'),
      info.has_memory ? button('Open memory', () => openDrawer(ctx, { kind: 'memory' })) : null,
    );
  }

  function renderGraph(info: ProjectSetupView) {
    const progress = info.graph?.progress;
    replace(
      graph,
      h('h3', null, 'Code graph'),
      h('p', null, indexStatus(info)),
      progress?.phase === 'reading' && progress.total > 0
        ? h('progress', {
            attrs: { max: String(progress.total), value: String(progress.done) },
            aria: { label: 'Source files read' },
          })
        : null,
      h(
        'p',
        { class: 'muted' },
        'Symbol coverage includes JavaScript and TypeScript. Other files remain available as project context.',
      ),
      info.graph?.stats?.skipped ? h('p', null, `${plural(info.graph.stats.skipped, 'file')} skipped.`) : null,
      info.graph?.lines.length
        ? h(
            'details',
            null,
            h('summary', null, 'Indexing details'),
            h(
              'ul',
              null,
              info.graph.lines.map((line) => h('li', null, plain(line, 300))),
            ),
          )
        : null,
      info.graph?.reason && info.state === 'failed' ? h('p', { role: 'alert' }, plain(info.graph.reason)) : null,
      info.indexing_enabled && (info.state === 'failed' || info.state === 'skipped')
        ? action('Retry indexing', 'Couldn’t retry indexing', () => ctx.api.retryProjectIndex())
        : info.state === 'done'
          ? button('Open code graph', () => openDrawer(ctx, { kind: 'graph' }))
          : null,
    );
  }

  function renderIntent(info: ProjectSetupView) {
    if (editing) return;
    const drafting = info.draft && ['pending', 'calling', 'waiting'].includes(info.draft.status);
    const brain = ctx.store.select('board')?.brain;
    replace(
      intent,
      h('h3', null, 'Project intent'),
      approved ? showIntent(approved, 'In use') : h('p', null, 'No approved project intent yet.'),
      proposed ? showIntent(proposed, 'Waiting for approval') : null,
      drafting
        ? h(
            'p',
            { role: 'status' },
            info.draft?.status === 'calling' ? 'Drafting project intent…' : 'Intent draft queued',
          )
        : !proposed && !approved && info.draft?.result
          ? h('p', { role: 'status' }, plain(info.draft.result))
          : null,
      !drafting && !proposed && info.intent.planner_available
        ? h(
            'p',
            { class: 'muted' },
            `Drafting uses the README, project docs and manifest summary${brain ? ` through ${brain.model} via ${brain.provider}` : ''}.`,
          )
        : null,
      h(
        'div',
        { class: 'pn-actions pn-actions-start' },
        proposed
          ? action('Approve intent', 'Couldn’t approve the intent', () =>
              ctx.api.decideProjectIntent(proposed?.version ?? 0, true),
            )
          : null,
        proposed
          ? action('Reject intent', 'Couldn’t reject the intent', () =>
              ctx.api.decideProjectIntent(proposed?.version ?? 0, false),
            )
          : null,
        !proposed && !drafting && info.intent.planner_available
          ? action('Draft from docs', 'Couldn’t draft the project intent', () => ctx.api.draftProjectIntent())
          : null,
        !proposed && !drafting && !info.intent.planner_available
          ? button('Turn on planning', () => openDrawer(ctx, { kind: 'settings', tab: 'planner' }))
          : null,
        !drafting ? button('Write intent', showEditor) : null,
        !approved ? button('Skip for now', () => closeDrawer(ctx)) : null,
      ),
    );
  }

  function showEditor() {
    if (busy) return;
    editing = true;
    const previous = proposed ?? approved;
    const objective = textarea({ value: previous?.objective ?? '', maxLength: 600, rows: 3 });
    const fields = INTENT_FIELDS.map(([key, title]) => ({
      key,
      ...field(title, textarea({ value: previous?.[key].map((item) => item.text).join('\n') ?? '', rows: 2 })),
    }));
    replace(
      intent,
      h('h3', null, 'Write project intent'),
      field('What is this project for?', objective).el,
      h('p', { class: 'muted' }, 'For the optional fields, enter one item per line.'),
      fields.map((item) => item.el),
      h(
        'div',
        { class: 'pn-actions pn-actions-start' },
        action('Save proposal', 'Couldn’t save the proposal', async () => {
          const values = Object.fromEntries(
            fields.map(({ key, el }) => [
              key,
              el
                .querySelector('textarea')
                ?.value.split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean) ?? [],
            ]),
          );
          await ctx.api.proposeProjectIntent({ objective: objective.value.trim(), ...values });
          editing = false;
        }),
        button('Cancel', () => {
          editing = false;
          if (view) renderIntent(view);
        }),
      ),
    );
    objective.focus();
  }

  function renderAgents(info: ProjectSetupView) {
    const board = ctx.store.select('board');
    const available = new Set(
      board?.agents.filter((agent) => agent.status === 'AVAILABLE').map((agent) => agent.harness_id),
    );
    const ready = board?.harnesses.some(
      (worker) =>
        available.has(worker.harness_id) &&
        worker.status === 'READY' &&
        (!worker.antigravity_readiness || worker.antigravity_readiness.code === 'ready'),
    );
    // Nobody is sent to fetch a worker (2026-12-05): Friday starts the one a task needs, and this
    // line says what it is doing, or why it could not, in the board's own words.
    const worker = ready ? null : boardWorkerWords(board?.tasks);
    // A worker that is at work is running too: with one busy on a task and nothing else waiting,
    // this said "No worker is running" while it worked (2026-12-05).
    const live = new Set(
      board?.harnesses.filter((worker) => !HARNESS_AWAY.has(worker.status)).map((worker) => worker.harness_id),
    );
    const busy =
      board?.agents.filter(
        (agent) => !agent.shadow && AGENT_AT_WORK.has(agent.status) && !!agent.harness_id && live.has(agent.harness_id),
      ).length ?? 0;
    const workers = ready
      ? 'An agent is ready for Ask and Do.'
      : worker
        ? `${worker.state === 'starting' ? 'A task is waiting for an agent.' : 'A task has no agent yet.'} ${worker.text}`
        : busy > 1
          ? 'The agents for Ask and Do are busy with their tasks.'
          : busy
            ? 'The agent for Ask and Do is busy with a task.'
            : `No agent is running for Ask and Do right now. ${WORKER_BY_ITSELF}`;
    const state = ready ? 'ready' : (worker?.state ?? (busy ? 'busy' : 'idle'));
    if (!changed(agents, [workers, info.intent.planner_available])) return;
    replace(
      agents,
      h('h3', null, 'Connections'),
      h('p', { dataset: { role: 'workers', state } }, workers),
      h(
        'p',
        null,
        info.intent.planner_available ? 'A planning model is ready for Plan.' : 'Plan is available manually.',
      ),
      // A detail, not a step: what is connected, and connecting an editor yourself.
      button('View agents', () => openDrawer(ctx, { kind: 'agents' }), { class: 'btn btn-ghost' }),
    );
  }

  function changed(section: HTMLElement, data: unknown): boolean {
    const key = JSON.stringify(data);
    if (rendered.get(section) === key) return false;
    rendered.set(section, key);
    return true;
  }

  async function refresh(details = false): Promise<void> {
    if (stopped) return;
    if (loading) {
      refreshDetails ||= details;
      return;
    }
    loading = true;
    try {
      const [next, saved] = await Promise.all([ctx.api.projectSetup(details), ctx.api.projectIntent()]);
      if (stopped) return;
      const lastWorkspace = view?.workspace;
      view = { ...next, ...(next.workspace || !lastWorkspace ? {} : { workspace: lastWorkspace }) };
      approved = saved.approved;
      proposed = saved.proposed;
      if (changed(graph, [view.state, view.graph, view.indexing_enabled])) renderGraph(view);
      if (changed(workspace, [view.workspace, ctx.store.select('board')?.policy_untrusted])) renderWorkspace();
      if (
        !editing &&
        changed(intent, [approved?.version, proposed?.version, view.draft, view.intent.planner_available])
      )
        renderIntent(view);
      renderAgents(view);
    } catch (e) {
      if (!stopped && !view)
        replace(
          workspace,
          h('p', { role: 'alert' }, errorDetail(e)),
          button('Retry', () => void refresh(true)),
        );
    } finally {
      loading = false;
      if (refreshDetails && !stopped) {
        refreshDetails = false;
        void refresh(true);
      }
    }
  }
  const poll = async () => {
    await refresh(!view?.workspace || (view.workspace.has_git === false && view.state !== 'skipped'));
    if (!stopped) timer = setTimeout(() => void poll(), POLL_MS);
  };
  void poll();
  return {
    el,
    title: 'Project setup',
    destroy() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

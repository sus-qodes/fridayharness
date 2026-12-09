/**
 * The modal host (plan §7.5–§7.7): renders the modal named by `store.ui.modal` from the factory an
 * area registered (`ctx.registry.modals`) in a centred dialog with its title and a close button,
 * sizes `sm`, `md` and `lg`. `Esc` closes the topmost layer only; focus is trapped inside and
 * returns where it was. An unknown kind closes at once.
 */
import { button, h } from '../ui/dom.js';
import { cleanText, truncate } from '../ui/format.js';
import { icon } from '../ui/svg.js';
import { type AppContext, type Component, closeModal, type ModalRequest } from './context.js';
import { type LayerStack, RANK } from './layers.js';

/**
 * What a modal's content may add: `beforeClose` answers whether the dialog may close now (true), or
 * the person chose to stay (false). It is asked for the close button, Esc and the content's own
 * `close`; a modal replaced by another one is not asked (the content keeps its own draft then).
 */
export interface ModalContent extends Component {
  beforeClose?: () => boolean | Promise<boolean>;
}

export interface ModalHost extends Component {
  /** The request shown now (tests). */
  current(): ModalRequest | null;
}

let counter = 0;
const SIZES = new Set(['sm', 'md', 'lg']);

export function mountModalHost(ctx: AppContext, layers: LayerStack): ModalHost {
  const el = h('div', { class: 'sh-modal-host' });
  let shown: { request: ModalRequest; content: Component; backdrop: HTMLElement; removeLayer: () => void } | null =
    null;
  let destroyed = false;

  function teardown(): void {
    const s = shown;
    if (!s) return;
    shown = null;
    s.removeLayer();
    try {
      s.content.destroy();
    } catch {
      // A content that fails to clean up must not keep the dialog on screen.
    }
    s.backdrop.remove();
  }

  /**
   * Closes the modal shown for `request`, and only that one (a stale `close` does nothing). A
   * content that holds unsaved work says whether it may close (`beforeClose`: the plan editor asks
   * the person), for the close button, Esc and its own Cancel alike; while it is asking, another
   * close is not asked twice.
   */
  let asking = false;
  function closeFor(request: ModalRequest): void {
    if (ctx.store.select('ui').modal !== request) return;
    const guard = shown?.request === request ? (shown.content as ModalContent).beforeClose : undefined;
    if (!guard) {
      closeModal(ctx);
      return;
    }
    if (asking) return;
    asking = true;
    void Promise.resolve()
      .then(() => guard())
      .then(
        (ok) => ok,
        // A content whose question fails must not keep the dialog on screen.
        () => true,
      )
      .then((ok) => {
        asking = false;
        if (ok && ctx.store.select('ui').modal === request) closeModal(ctx);
      });
  }

  function show(request: ModalRequest): void {
    const factory = ctx.registry.modals.get(request.kind);
    if (!factory) {
      closeModal(ctx);
      return;
    }
    const uid = ++counter;
    const titleId = `sh-modal-title-${uid}`;
    const title = h('h2', { class: 'sh-modal-title', id: titleId });
    const body = h('div', { class: 'sh-modal-body scroll' });
    const closeBtn = button(icon('close', 16), () => closeFor(request), {
      class: 'btn btn-ghost btn-icon sh-modal-close',
      ariaLabel: 'Close',
      title: 'Close (Esc)',
    });
    const dialog = h(
      'div',
      {
        class: ['sh-modal', 'glass-panel'],
        role: 'dialog',
        tabIndex: -1,
        aria: { modal: true, labelledby: titleId },
        dataset: { kind: request.kind },
      },
      h('header', { class: 'sh-modal-head' }, title, closeBtn),
      body,
    );
    const backdrop = h('div', { class: 'sh-modal-backdrop' }, dialog);
    el.append(backdrop);
    // The layer comes first, so the keyboard scopes the content pushes are newer and come first.
    const removeLayer = layers.open({ el: dialog, rank: RANK.modal, close: () => closeFor(request) });
    let content: Component & { title: string; size?: 'sm' | 'md' | 'lg' };
    try {
      content = factory(ctx, request, () => closeFor(request));
    } catch (e) {
      removeLayer();
      backdrop.remove();
      ctx.toast({ kind: 'error', text: 'Couldn’t open this dialog.', detail: cleanText((e as Error)?.message ?? '') });
      closeModal(ctx);
      return;
    }
    shown = { request, content, backdrop, removeLayer };
    // The factory may have closed or replaced its own modal while it was built: `sync` loops on.
    if (ctx.store.select('ui').modal !== request) return;
    title.textContent = truncate(cleanText(content.title || 'Friday'), 160);
    dialog.classList.add(`sh-modal-${SIZES.has(content.size ?? 'md') ? (content.size ?? 'md') : 'md'}`);
    body.append(content.el);
  }

  let syncing = false;
  function sync(): void {
    if (destroyed || syncing) return;
    syncing = true;
    try {
      // Loops while a factory changes the request it was built for, until the shown one is current.
      for (let guard = 0; guard < 8; guard++) {
        const request = ctx.store.select('ui').modal;
        if (shown && shown.request === request) return;
        if (!shown && !request) return;
        teardown();
        if (request) show(request);
      }
    } finally {
      syncing = false;
    }
  }

  const unsubscribe = ctx.store.subscribe('ui', (next, prev) => {
    if (next.modal !== prev.modal) sync();
  });
  sync();

  return {
    el,
    current: () => shown?.request ?? null,
    destroy() {
      destroyed = true;
      unsubscribe();
      teardown();
      el.remove();
    },
  };
}

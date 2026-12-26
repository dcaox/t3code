import {
  createContext,
  lazy,
  Suspense,
  type ReactNode,
  use,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createStore, useStore, type StoreApi } from "zustand";

import { HiddenThreadContext } from "~/components/chat/backgroundThread";
import { observeResize } from "~/lib/observeResize";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { useRightPanelStore } from "~/rightPanelStore";
import { useThreadPopoutStore } from "~/threadPopoutStore";

import { connectKeptHtmlFocus } from "./keptHtmlFocus";
import {
  claimKeptHtmlEntry,
  isTargetKeepable,
  keptHtmlElementId,
  presentOrReclaimKeptHtmlEntry,
  pruneKeptHtmlEntries,
  releaseKeptHtmlEntry,
  type KeptHtmlPreviewEntry,
  type KeptHtmlPreviewPresentation,
  type KeptHtmlPreviewRect,
  type KeptHtmlPreviewTarget,
} from "./keptHtmlPreview.logic";

const LazyKeptHtmlPreviewLayer = lazy(() => import("./KeptHtmlPreviewFrames"));

interface KeptHtmlPreviewStoreState {
  readonly entries: ReadonlyArray<KeptHtmlPreviewEntry>;
  readonly claim: (target: KeptHtmlPreviewTarget, owner: symbol) => void;
  readonly present: (
    target: KeptHtmlPreviewTarget,
    owner: symbol,
    presentation: KeptHtmlPreviewPresentation,
  ) => void;
  readonly release: (key: string, owner: symbol) => void;
  readonly prune: () => void;
}

export type KeptHtmlPreviewStore = StoreApi<KeptHtmlPreviewStoreState>;

function excludedPopoutThreadKeys(poppedOut: boolean): ReadonlySet<string> | undefined {
  return poppedOut
    ? undefined
    : new Set(useThreadPopoutStore.getState().popouts.map((popout) => popout.key));
}

function createKeptHtmlPreviewStore(poppedOut: boolean): KeptHtmlPreviewStore {
  const canKeep = (target: KeptHtmlPreviewTarget): boolean =>
    isTargetKeepable(
      target,
      useRightPanelStore.getState().byThreadKey,
      excludedPopoutThreadKeys(poppedOut),
    );

  return createStore<KeptHtmlPreviewStoreState>((set) => ({
    entries: [],
    claim: (target, owner) =>
      set((state) => {
        if (!canKeep(target)) return state;
        const entries = claimKeptHtmlEntry(state.entries, target, owner);
        return entries === state.entries ? state : { entries };
      }),
    present: (target, owner, presentation) =>
      set((state) => {
        const entries = presentOrReclaimKeptHtmlEntry(
          state.entries,
          target,
          owner,
          presentation,
          canKeep(target),
        );
        return entries === state.entries ? state : { entries };
      }),
    release: (key, owner) =>
      set((state) => {
        const entries = releaseKeptHtmlEntry(state.entries, key, owner);
        return entries === state.entries ? state : { entries };
      }),
    prune: () =>
      set((state) => {
        if (state.entries.length === 0) return state;
        const entries = pruneKeptHtmlEntries(
          state.entries,
          useRightPanelStore.getState().byThreadKey,
          excludedPopoutThreadKeys(poppedOut),
        );
        return entries === state.entries ? state : { entries };
      }),
  }));
}

const KeptHtmlPreviewHostContext = createContext<KeptHtmlPreviewStore | null>(null);

export function useHasKeptHtmlHost(): boolean {
  return useContext(KeptHtmlPreviewHostContext) !== null;
}

/**
 * Per-window host for kept HTML preview iframes. Mounted above route transitions and right-panel
 * layout switches (inline <-> sheet, server <-> draft, cold loads) so active HTML iframes never
 * unmount or move in the DOM while their tab remains open. The preview frame bundle loads lazily
 * only after an HTML preview is actually opened.
 */
export function KeptHtmlPreviewProvider(props: {
  readonly poppedOut?: boolean;
  readonly children: ReactNode;
}) {
  const poppedOut = props.poppedOut === true;
  const [store] = useState(() => createKeptHtmlPreviewStore(poppedOut));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prunes kept HTML iframes immediately when any thread closes a tab, deletes a thread, or pops a thread out
  useEffect(() => {
    const prune = () => store.getState().prune();
    const unsubRightPanel = useRightPanelStore.subscribe(prune);
    const unsubPopout = poppedOut ? undefined : useThreadPopoutStore.subscribe(prune);
    return () => {
      unsubRightPanel();
      unsubPopout?.();
    };
  }, [poppedOut, store]);

  return (
    <KeptHtmlPreviewHostContext value={store}>
      {props.children}
      <KeptHtmlPreviewLayerGate store={store} />
    </KeptHtmlPreviewHostContext>
  );
}

function KeptHtmlPreviewLayerGate(props: { readonly store: KeptHtmlPreviewStore }) {
  const hasEntries = useStore(props.store, (state) => state.entries.length > 0);
  if (!hasEntries) return null;
  return (
    <Suspense fallback={null}>
      <LazyKeptHtmlPreviewLayer store={props.store} />
    </Suspense>
  );
}

function computeClipPath(
  slotRect: DOMRect,
  panelRect: DOMRect,
): { readonly visible: boolean; readonly clipPath: string | null } {
  const left = Math.max(0, Math.round(panelRect.left - slotRect.left));
  const top = Math.max(0, Math.round(panelRect.top - slotRect.top));
  const right = Math.max(0, Math.round(slotRect.right - panelRect.right));
  const bottom = Math.max(0, Math.round(slotRect.bottom - panelRect.bottom));
  const visibleWidth = slotRect.width - left - right;
  const visibleHeight = slotRect.height - top - bottom;
  if (visibleWidth <= 0 || visibleHeight <= 0) {
    return { visible: false, clipPath: null };
  }
  if (left === 0 && top === 0 && right === 0 && bottom === 0) {
    return { visible: true, clipPath: null };
  }
  return { visible: true, clipPath: `inset(${top}px ${right}px ${bottom}px ${left}px)` };
}

/**
 * Reserves layout space inside a right-panel file preview and presents the corresponding kept
 * HTML iframe from `KeptHtmlPreviewProvider` at this exact box. Falls back to rendering `fallback`
 * inline when mounted outside a provider (such as isolated unit tests or modal file dialogs).
 */
export function KeptHtmlPreviewSlot(props: {
  readonly target: KeptHtmlPreviewTarget;
  readonly fallback: ReactNode;
}) {
  const host = useContext(KeptHtmlPreviewHostContext);
  if (host === null) return props.fallback;
  return <HostedKeptHtmlPreviewSlot host={host} target={props.target} />;
}

function HostedKeptHtmlPreviewSlot(props: {
  readonly host: KeptHtmlPreviewStore;
  readonly target: KeptHtmlPreviewTarget;
}) {
  const { host, target } = props;
  const view = useOwnerWindow();
  const hiddenThread = use(HiddenThreadContext);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const updateRef = useRef<
    ((nextTarget?: KeptHtmlPreviewTarget, isHidden?: boolean) => void) | null
  >(null);
  const [lifted, setLifted] = useState(false);

  const readTarget = useEffectEvent(() => target);
  const readHiddenThread = useEffectEvent(() => hiddenThread);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers and tracks the live slot DOM geometry and keyboard focus bridge in the per-window HTML preview host
  useLayoutEffect(() => {
    const element = slotRef.current;
    if (!element) return;
    const key = target.key;
    const owner = Symbol(`kept-html-slot:${key}`);
    host.getState().claim(readTarget(), owner);
    const sheet = element.closest<HTMLElement>('[data-slot="sheet-viewport"]');
    const sheetPopup = element.closest<HTMLElement>('[data-slot="sheet-popup"]');
    const panel = element.closest<HTMLElement>('[data-preview-panel-mode="inline"]');
    const keptSurface = element.closest<HTMLElement>("[data-right-panel-kept-surface]");
    const zIndex = sheet ? (Number(getComputedStyle(sheet).zIndex) || 46) + 1 : 20;
    setLifted(sheet !== null);

    const update = (nextTarget = readTarget(), isHidden = readHiddenThread()) => {
      const slotRect = element.getBoundingClientRect();
      const inert = element.closest("[inert]") !== null;
      const sheetClosed =
        sheetPopup !== null &&
        (!sheetPopup.hasAttribute("data-open") || sheetPopup.hasAttribute("data-ending-style"));
      const ending = sheetClosed || element.closest("[data-ending-style]") !== null;
      const baseVisible =
        !isHidden && !inert && !ending && slotRect.width > 0 && slotRect.height > 0;
      const clipped =
        baseVisible && panel
          ? computeClipPath(slotRect, panel.getBoundingClientRect())
          : { visible: baseVisible, clipPath: null };
      const rect: KeptHtmlPreviewRect | null =
        slotRect.width > 0 && slotRect.height > 0
          ? {
              x: Math.round(slotRect.left),
              y: Math.round(slotRect.top),
              width: Math.max(1, Math.round(slotRect.width)),
              height: Math.max(1, Math.round(slotRect.height)),
            }
          : null;
      element.toggleAttribute("data-kept-html-preview-visible", clipped.visible && rect !== null);
      host.getState().present(nextTarget, owner, {
        rect,
        visible: clipped.visible,
        zIndex,
        clipPath: clipped.clipPath,
      });
    };

    const handleGeometryChange = () => update();
    updateRef.current = update;
    update();

    const observed: Element[] = [element];
    if (panel) observed.push(panel);
    observed.push(...view.document.querySelectorAll('[data-slot="sidebar-gap"]'));
    const stopObserving = observeResize(observed, handleGeometryChange);

    const mutationObserver = new MutationObserver(handleGeometryChange);
    const mutationTargets = [panel, sheetPopup, keptSurface].filter(
      (node): node is HTMLElement => node !== null,
    );
    for (const node of mutationTargets) {
      mutationObserver.observe(node, {
        attributes: true,
        attributeFilter: ["inert", "data-open", "data-ending-style", "data-starting-style"],
      });
    }

    const disconnectFocus = connectKeptHtmlFocus(element, key, view);
    sheet?.addEventListener("transitionend", handleGeometryChange);
    view.addEventListener("resize", handleGeometryChange);
    view.addEventListener("scroll", handleGeometryChange, true);

    return () => {
      stopObserving();
      mutationObserver.disconnect();
      disconnectFocus();
      sheet?.removeEventListener("transitionend", handleGeometryChange);
      view.removeEventListener("resize", handleGeometryChange);
      view.removeEventListener("scroll", handleGeometryChange, true);
      element.removeAttribute("data-kept-html-preview-visible");
      if (updateRef.current === update) updateRef.current = null;
      host.getState().release(key, owner);
    };
  }, [host, target.key, view]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes updated slot props, quick-reopen recovery, and hidden-thread visibility into the per-window HTML preview host
  useLayoutEffect(() => {
    updateRef.current?.(target, hiddenThread);
  }, [target, hiddenThread]);

  return (
    <div
      ref={slotRef}
      className="min-h-0 flex-1"
      data-kept-html-preview-slot={target.key}
      aria-owns={lifted && !hiddenThread ? keptHtmlElementId(target.key) : undefined}
    />
  );
}

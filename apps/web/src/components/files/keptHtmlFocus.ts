import type { FocusEvent } from "react";

import { keptHtmlElementId } from "./keptHtmlPreview.logic";

/** 1 follows Tab, -1 follows Shift+Tab. */
export type KeptHtmlTabDirection = 1 | -1;

const HOST_SELECTOR = "[data-kept-html-preview-host]";
const GUARD_SELECTOR = "[data-kept-html-guard]";
const SHEET_POPUP_SELECTOR = '[data-slot="sheet-popup"]';
const BASE_UI_GUARD_SELECTOR = "[data-base-ui-focus-guard]";

let entering = false;
// Sandboxed iframes hide their internal key events and leave no `relatedTarget` when returning
// focus to the parent document, so a guard focus came from the app only if the app saw the Tab.
let tabbingFromApp = false;

function isHtmlElement(node: Node | EventTarget | null, doc: Document): node is HTMLElement {
  const ctor = (doc.defaultView as (Window & typeof globalThis) | null)?.HTMLElement ?? HTMLElement;
  return node instanceof ctor;
}

function isAppTabStop(node: Node, doc: Document): node is HTMLElement {
  return (
    isHtmlElement(node, doc) &&
    node.tabIndex >= 0 &&
    !node.matches(`:disabled, ${BASE_UI_GUARD_SELECTOR}`) &&
    node.closest(`[inert], ${HOST_SELECTOR}`) === null &&
    node.checkVisibility({ visibilityProperty: true })
  );
}

/** Finds the adjacent app tab stop relative to `from` inside `root`, wrapping at `root`'s edges. */
function adjacentTabStop(
  from: Element,
  direction: KeptHtmlTabDirection,
  root: Element,
): HTMLElement | null {
  const doc = from.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, (node) =>
    isAppTabStop(node, doc) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
  );
  walker.currentNode = from;
  let stop = direction === 1 ? walker.nextNode() : walker.previousNode();
  if (stop === null) {
    walker.currentNode = root;
    if (direction === 1) {
      stop = walker.nextNode();
    } else {
      let last: Node | null = null;
      for (let next = walker.nextNode(); next; next = walker.nextNode()) last = next;
      stop = last;
    }
  }
  return isHtmlElement(stop, doc) ? stop : null;
}

/**
 * Tab from the control beside a kept HTML slot enters its fixed-layer iframe. Focus moves to the
 * edge guard so the key's native default action steps straight into the iframe's first/last stop.
 */
function enterKeptHtmlOnTab(slot: Element, key: string, event: KeyboardEvent): void {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  if (!slot.hasAttribute("data-kept-html-preview-visible")) return;
  const doc = slot.ownerDocument;
  tabbingFromApp = !doc.activeElement?.closest(HOST_SELECTOR);
  const guards = doc
    .getElementById(keptHtmlElementId(key))
    ?.querySelectorAll<HTMLElement>(GUARD_SELECTOR);
  const guard = guards?.[event.shiftKey ? guards.length - 1 : 0];
  if (!guard) return;
  const scope = slot.closest(SHEET_POPUP_SELECTOR) ?? doc.body;
  const neighbor = adjacentTabStop(slot, event.shiftKey ? 1 : -1, scope);
  if (neighbor === null || neighbor !== doc.activeElement) return;
  entering = true;
  guard.focus({ preventScroll: true });
  entering = false;
  tabbingFromApp = false;
}

/** Bridges keyboard Tab order between a mounted HTML preview slot and its fixed-layer iframe. */
export function connectKeptHtmlFocus(slot: Element, key: string, view: Window): () => void {
  const enterOnTab = (event: KeyboardEvent) => enterKeptHtmlOnTab(slot, key, event);
  const endTab = ({ target }: globalThis.FocusEvent) => {
    const ElementCtor = (view as Window & typeof globalThis).Element ?? Element;
    if (target instanceof ElementCtor && !target.matches(GUARD_SELECTOR)) tabbingFromApp = false;
  };
  const clearOnWindowBlur = () => {
    tabbingFromApp = false;
  };
  view.addEventListener("keydown", enterOnTab);
  view.addEventListener("focus", endTab, true);
  view.addEventListener("blur", clearOnWindowBlur);
  return () => {
    view.removeEventListener("keydown", enterOnTab);
    view.removeEventListener("focus", endTab, true);
    view.removeEventListener("blur", clearOnWindowBlur);
  };
}

/** Sends focus that reached an edge guard back to the app next to its slot. */
export function leaveKeptHtmlPreview(
  event: FocusEvent<HTMLElement>,
  key: string,
  edge: KeptHtmlTabDirection,
): void {
  if (entering) return;
  const doc = event.currentTarget.ownerDocument;
  if (tabbingFromApp) {
    // The iframe's turn is at its slot, so skip over the fixed host during normal page Tabbing.
    const host = event.currentTarget.closest(HOST_SELECTOR);
    if (host) adjacentTabStop(host, edge === 1 ? -1 : 1, doc.body)?.focus();
    return;
  }
  const slot = doc.querySelector(
    `[data-kept-html-preview-slot="${CSS.escape(key)}"][data-kept-html-preview-visible]`,
  );
  if (!slot) return;
  const scope = slot.closest(SHEET_POPUP_SELECTOR) ?? doc.body;
  adjacentTabStop(slot, edge, scope)?.focus();
}

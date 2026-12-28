import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { installHtmlPreviewFind } from "./filePreviewFind.js";
import {
  FILE_PREVIEW_FIND_CLEAR_METHOD,
  FILE_PREVIEW_FIND_METHOD,
  FILE_PREVIEW_FIND_STATE_METHOD,
  FILE_PREVIEW_FIND_STEP_METHOD,
  KEY_DOWN_METHOD,
} from "./protocol.ts";

interface MockNode {
  nodeType: number;
  nodeValue?: string;
  tagName?: string;
  parentElement: MockElement | null;
  firstChild: MockNode | null;
  nextSibling: MockNode | null;
}

interface MockElement extends MockNode {
  nodeType: 1;
  tagName: string;
  id?: string;
  textContent?: string;
  open?: boolean;
  attrs: Record<string, string>;
  style: Record<string, string>;
  rect: { top: number; bottom: number; left: number; right: number; width: number; height: number };
  children: MockNode[];
  scrollTop: number;
  scrollLeft: number;
  scrollHeight: number;
  clientHeight: number;
  scrollWidth: number;
  clientWidth: number;
  getAttribute: (name: string) => string | null;
  append: (...nodes: MockNode[]) => void;
  remove: () => void;
  getBoundingClientRect: () => MockElement["rect"];
}

function makeElement(
  tagName: string,
  options: {
    attrs?: Record<string, string>;
    style?: Record<string, string>;
    rect?: MockElement["rect"];
    children?: Array<MockNode | string>;
  } = {},
): MockElement {
  const el: MockElement = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    parentElement: null,
    firstChild: null,
    nextSibling: null,
    attrs: options.attrs ?? {},
    style: options.style ?? {},
    rect: options.rect ?? { top: 20, bottom: 40, left: 0, right: 200, width: 200, height: 20 },
    children: [],
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 0,
    clientHeight: 0,
    scrollWidth: 0,
    clientWidth: 0,
    getAttribute(name: string) {
      return Object.hasOwn(this.attrs, name) ? this.attrs[name]! : null;
    },
    append(...nodes: MockNode[]) {
      for (const child of nodes) {
        child.parentElement = this;
        const prev = this.children[this.children.length - 1];
        if (prev) prev.nextSibling = child;
        else this.firstChild = child;
        child.nextSibling = null;
        this.children.push(child);
      }
    },
    remove() {
      if (!this.parentElement) return;
      const siblings = this.parentElement.children;
      const idx = siblings.indexOf(this);
      if (idx >= 0) siblings.splice(idx, 1);
      this.parentElement.firstChild = siblings[0] ?? null;
      for (let i = 0; i < siblings.length; i += 1) {
        siblings[i]!.nextSibling = siblings[i + 1] ?? null;
      }
      this.parentElement = null;
    },
    getBoundingClientRect() {
      return this.rect;
    },
  };
  for (const child of options.children ?? []) {
    if (typeof child === "string") {
      el.append({
        nodeType: 3,
        nodeValue: child,
        parentElement: el,
        firstChild: null,
        nextSibling: null,
      });
    } else {
      el.append(child);
    }
  }
  return el;
}

class MockHighlight extends Set<unknown> {
  priority = 0;
  constructor(...ranges: unknown[]) {
    super(ranges);
  }
}

function setupMockIframeEnv(body: MockElement, options: { cssHighlights?: boolean } = {}) {
  const listeners = new Map<
    string,
    Array<{ handler: (event: unknown) => void; capture: boolean }>
  >();
  const posted: unknown[] = [];
  const highlights = new Map<string, MockHighlight>();
  const head = makeElement("head");
  const documentElement = makeElement("html", { children: [head, body] });
  const scrolledTo: Array<{ left: number; top: number; behavior?: string }> = [];
  let selectionRanges: unknown[] = [];
  const parentHost = {
    postMessage: (msg: unknown) => posted.push(msg),
  };

  const mockWindow = {
    parent: parentHost,
    scrollX: 0,
    scrollY: 0,
    innerWidth: 800,
    innerHeight: 600,
    CSS: options.cssHighlights === false ? {} : { highlights },
    Highlight: options.cssHighlights === false ? undefined : MockHighlight,
    getComputedStyle(element: MockElement) {
      return {
        display: element.style.display ?? "block",
        visibility: element.style.visibility ?? "visible",
        whiteSpace: element.style.whiteSpace ?? "normal",
        overflowY: element.style.overflowY ?? "visible",
        overflowX: element.style.overflowX ?? "visible",
      };
    },
    getSelection() {
      return {
        removeAllRanges() {
          selectionRanges = [];
        },
        addRange(range: unknown) {
          selectionRanges.push(range);
        },
      };
    },
    scrollTo(target: { left: number; top: number; behavior?: string }) {
      scrolledTo.push(target);
      mockWindow.scrollX = target.left;
      mockWindow.scrollY = target.top;
    },
    addEventListener(type: string, handler: (event: unknown) => void, capture = false) {
      const list = listeners.get(type) ?? [];
      list.push({ handler, capture: Boolean(capture) });
      listeners.set(type, list);
    },
    removeEventListener(type: string, handler: (event: unknown) => void, capture = false) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.findIndex(
        (entry) => entry.handler === handler && entry.capture === Boolean(capture),
      );
      if (idx >= 0) list.splice(idx, 1);
    },
  };

  const mockDocument = {
    head,
    body,
    documentElement,
    fullscreenElement: null,
    querySelector: () => null,
    getElementById(id: string) {
      return head.children.find((node) => (node as MockElement).id === id) ?? null;
    },
    createElement(tag: string) {
      return makeElement(tag);
    },
    createRange() {
      const range = {
        startContainer: null as MockNode | null,
        startOffset: 0,
        endContainer: null as MockNode | null,
        endOffset: 0,
        setStart(node: MockNode, offset: number) {
          this.startContainer = node;
          this.startOffset = offset;
        },
        setEnd(node: MockNode, offset: number) {
          this.endContainer = node;
          this.endOffset = offset;
        },
        getBoundingClientRect() {
          return (
            this.startContainer?.parentElement?.getBoundingClientRect() ?? {
              top: 0,
              bottom: 0,
              left: 0,
              right: 0,
              width: 0,
              height: 0,
            }
          );
        },
      };
      return range;
    },
  };

  vi.stubGlobal("window", mockWindow);
  vi.stubGlobal("document", mockDocument);
  vi.stubGlobal("navigator", { platform: "Linux x86_64", userAgent: "Mozilla/5.0" });

  const dispatchMessage = (data: unknown, source: unknown = parentHost) => {
    for (const entry of (listeners.get("message") ?? []).slice()) {
      entry.handler({ source, data });
    }
  };
  const dispatchKeyDown = (event: Record<string, unknown>) => {
    const full = {
      isTrusted: true,
      isComposing: false,
      keyCode: 0,
      repeat: false,
      defaultPrevented: false,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      getModifierState: () => false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      ...event,
    };
    for (const entry of [...(listeners.get("keydown") ?? [])].filter((e) => e.capture)) {
      entry.handler(full);
    }
    for (const entry of [...(listeners.get("keydown") ?? [])].filter((e) => !e.capture)) {
      entry.handler(full);
    }
    return full;
  };

  return {
    posted,
    highlights,
    head,
    scrolledTo,
    getSelectionRanges: () => selectionRanges,
    dispatchMessage,
    dispatchKeyDown,
  };
}

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  vi.unstubAllGlobals();
});

describe("installHtmlPreviewFind", () => {
  it("matches visible text across inline tags, ignores scripts/styles/hidden nodes, highlights via CSS.highlights, steps circularly, and clears cleanly", () => {
    const body = makeElement("body", {
      children: [
        makeElement("script", { children: ['const needle = "ignored";'] }),
        makeElement("style", { children: [".needle { color: red; }"] }),
        makeElement("noscript", { children: ["Needle noscript"] }),
        makeElement("div", {
          style: { display: "none" },
          children: ["Needle hidden by display"],
        }),
        makeElement("div", {
          attrs: { hidden: "" },
          children: ["Needle hidden attr"],
        }),
        makeElement("p", {
          rect: { top: 40, bottom: 60, left: 0, right: 300, width: 300, height: 20 },
          children: [
            "First ",
            makeElement("b", { children: ["Nee"] }),
            makeElement("i", { children: ["dle"] }),
            " match",
          ],
        }),
        makeElement("p", {
          rect: { top: 1500, bottom: 1520, left: 0, right: 300, width: 300, height: 20 },
          children: ["Second   NEEDLE match"],
        }),
      ],
    });

    const env = setupMockIframeEnv(body);
    installHtmlPreviewFind({ forwardShortcuts: true });

    env.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_METHOD,
      params: { query: "needle", requestId: 1 },
    });

    expect(env.posted).toContainEqual({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_STATE_METHOD,
      params: { requestId: 1, total: 2, activeIndex: 0 },
    });
    expect(env.highlights.get("t3-html-find")?.size).toBe(2);
    expect(env.highlights.get("t3-html-find-active")?.size).toBe(1);
    expect(
      env.head.children.some((node) => (node as MockElement).id === "t3-file-preview-find-style"),
    ).toBe(true);

    // Step forward -> index 1 (offscreen at top=1500, triggers scrollTo)
    env.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_STEP_METHOD,
      params: { direction: 1, requestId: 2 },
    });
    expect(env.posted[env.posted.length - 1]).toEqual({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_STATE_METHOD,
      params: { requestId: 2, total: 2, activeIndex: 1 },
    });
    expect(env.scrolledTo.length).toBeGreaterThan(0);
    expect(env.scrolledTo[env.scrolledTo.length - 1]!.top).toBeGreaterThan(1000);

    // Step forward wraps back to 0.
    env.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_STEP_METHOD,
      params: { direction: 1, requestId: 3 },
    });
    expect(env.posted[env.posted.length - 1]).toEqual({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_STATE_METHOD,
      params: { requestId: 3, total: 2, activeIndex: 0 },
    });

    // Escape while find is open forwards Escape to parent.
    const esc = env.dispatchKeyDown({ key: "Escape", code: "Escape" });
    expect(esc.defaultPrevented).toBe(true);
    expect(env.posted[env.posted.length - 1]).toMatchObject({
      jsonrpc: "2.0",
      method: KEY_DOWN_METHOD,
      params: { key: "Escape" },
    });

    // Clear removes highlights and injected style tag.
    env.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_CLEAR_METHOD,
      params: {},
    });
    expect(env.highlights.size).toBe(0);
    expect(
      env.head.children.some((node) => (node as MockElement).id === "t3-file-preview-find-style"),
    ).toBe(false);

    // Ctrl+F forwards preview.find shortcut to parent.
    const findKey = env.dispatchKeyDown({ key: "f", code: "KeyF", ctrlKey: true });
    expect(findKey.defaultPrevented).toBe(true);
    expect(env.posted[env.posted.length - 1]).toMatchObject({
      jsonrpc: "2.0",
      method: KEY_DOWN_METHOD,
      params: { key: "f", code: "KeyF", ctrlKey: true },
    });
  });

  it("falls back to Selection highlighting without mutating page DOM when CSS.highlights is unavailable", () => {
    const body = makeElement("body", {
      children: [makeElement("p", { children: ["Hello fallback search"] })],
    });
    const env = setupMockIframeEnv(body, { cssHighlights: false });
    installHtmlPreviewFind({ forwardShortcuts: false });

    env.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_METHOD,
      params: { query: "fallback", requestId: 1 },
    });
    expect(env.posted[0]).toEqual({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_STATE_METHOD,
      params: { requestId: 1, total: 1, activeIndex: 0 },
    });
    expect(env.getSelectionRanges()).toHaveLength(1);

    env.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_CLEAR_METHOD,
      params: {},
    });
    expect(env.getSelectionRanges()).toHaveLength(0);
  });

  it("caps single-letter search over 1 MiB text at 3,000 matches with truncated=true and bounded highlights", () => {
    const oneMiB = "a".repeat(1024 * 1024);
    const body = makeElement("body", {
      children: [makeElement("pre", { children: [oneMiB] })],
    });
    const env = setupMockIframeEnv(body);
    installHtmlPreviewFind({ forwardShortcuts: false });

    const startedAt = performance.now();
    env.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_METHOD,
      params: { query: "a", requestId: 1 },
    });
    const elapsedMs = performance.now() - startedAt;

    expect(env.posted).toEqual([
      {
        jsonrpc: "2.0",
        method: FILE_PREVIEW_FIND_STATE_METHOD,
        params: { requestId: 1, total: 3000, activeIndex: 0, truncated: true },
      },
    ]);
    expect(env.highlights.get("t3-html-find")?.size).toBe(3000);
    expect(env.highlights.get("t3-html-find-active")?.size).toBe(1);
    expect(elapsedMs).toBeLessThan(500);

    // Stepping wraps within the bounded 3,000 matches and preserves truncated=true.
    env.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_STEP_METHOD,
      params: { direction: -1, requestId: 2 },
    });
    expect(env.posted[env.posted.length - 1]).toEqual({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_STATE_METHOD,
      params: { requestId: 2, total: 3000, activeIndex: 2999, truncated: true },
    });

    env.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_CLEAR_METHOD,
      params: {},
    });
    expect(env.highlights.size).toBe(0);
  });

  it("immediately cancels an in-flight sliced scan when a newer query arrives", async () => {
    const paragraphs = Array.from({ length: 40 }, (_, index) =>
      makeElement("p", { children: [`row ${index} alpha beta`] }),
    );
    const body = makeElement("body", { children: paragraphs });
    const env = setupMockIframeEnv(body);
    installHtmlPreviewFind({ forwardShortcuts: false, maxStepsPerSlice: 3 });

    // Start first query: yields after 3 steps so it has not posted yet.
    env.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_METHOD,
      params: { query: "alpha", requestId: 10 },
    });
    expect(env.posted).toHaveLength(0);

    // Immediately supersede with a second query before the first scan finishes.
    env.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_METHOD,
      params: { query: "row 39", requestId: 11 },
    });

    // Wait for all slices of the second scan to finish.
    await vi.waitFor(() => {
      expect(env.posted.length).toBeGreaterThan(0);
    });
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Only the newer query (requestId 11) must have posted; cancelled query 10 must never post.
    expect(env.posted).toEqual([
      {
        jsonrpc: "2.0",
        method: FILE_PREVIEW_FIND_STATE_METHOD,
        params: { requestId: 11, total: 1, activeIndex: 0 },
      },
    ]);
  });

  it("chunks a single 3 MiB text node with consecutive spaces without blocking or missing boundary matches", async () => {
    // 3 MiB single text node with repeated multi-space runs + a needle straddling the 64 KiB boundary.
    const unit = "alpha   beta   gamma   delta   "; // 31 chars
    const repeatBefore = Math.floor(65_530 / unit.length);
    const prefix = unit.repeat(repeatBefore);
    const boundaryNeedle = "BOUNDARY  NEEDLE";
    const tail = unit.repeat(Math.ceil((3 * 1024 * 1024) / unit.length));
    const huge = `${prefix}${boundaryNeedle}${tail}`;
    const body = makeElement("body", { children: [makeElement("p", { children: [huge] })] });
    const env = setupMockIframeEnv(body);
    installHtmlPreviewFind({ forwardShortcuts: false, maxStepsPerSlice: 2 });

    // 1. Single-letter search hits the 3,000 cap on the very first 64 KiB chunk without scanning all 3 MiB.
    const t0 = performance.now();
    env.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_METHOD,
      params: { query: "a", requestId: 20 },
    });
    await vi.waitFor(() => {
      expect(env.posted.length).toBeGreaterThan(0);
    });
    const elapsedTrunc = performance.now() - t0;
    expect(env.posted[0]).toEqual({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_STATE_METHOD,
      params: { requestId: 20, total: 3000, activeIndex: 0, truncated: true },
    });
    expect(elapsedTrunc).toBeLessThan(200);

    // 2. Boundary-crossing match with collapsed whitespace is still found with exact DOM offsets.
    env.posted.length = 0;
    env.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_METHOD,
      params: { query: "boundary needle", requestId: 21 },
    });
    // Because maxStepsPerSlice=2 yields inside the 3 MiB text node, it must not finish synchronously.
    expect(env.posted).toHaveLength(0);
    await vi.waitFor(() => {
      expect(env.posted.length).toBeGreaterThan(0);
    });
    expect(env.posted[0]).toEqual({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_STATE_METHOD,
      params: { requestId: 21, total: 1, activeIndex: 0 },
    });
    const activeRange = [...(env.highlights.get("t3-html-find-active") ?? [])][0] as {
      startOffset: number;
      endOffset: number;
    };
    expect(huge.slice(activeRange.startOffset, activeRange.endOffset)).toBe(boundaryNeedle);
  });

  it("yields under production defaults on a 3 MiB miss, avoids overlap double-count, and matches wide <pre> spaces across chunks", async () => {
    // 1. Production defaults (no maxStepsPerSlice): 3 MiB numeric text with consecutive spaces, missing query.
    const missText = "12345   67890   ".repeat(Math.ceil((3 * 1024 * 1024) / 16));
    const missBody = makeElement("body", {
      children: [makeElement("p", { children: [missText] })],
    });
    const missEnv = setupMockIframeEnv(missBody);
    installHtmlPreviewFind({ forwardShortcuts: false });

    const syncStart = performance.now();
    missEnv.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_METHOD,
      params: { query: "nonexistent-needle", requestId: 30 },
    });
    const syncElapsed = performance.now() - syncStart;
    // Must yield inside the 3 MiB node instead of blocking for 100+ ms synchronously.
    expect(missEnv.posted).toHaveLength(0);
    expect(syncElapsed).toBeLessThan(50);
    await vi.waitFor(() => {
      expect(missEnv.posted.length).toBeGreaterThan(0);
    });
    expect(missEnv.posted[0]).toEqual({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_STATE_METHOD,
      params: { requestId: 30, total: 0, activeIndex: -1 },
    });

    // 2. Overlap boundary: 65,279 'x' + 'aaa' + padding, searching 'aa' must emit only 1 non-overlapping match.
    const overlapText = `${"x".repeat(65_279)}aaa${"y".repeat(512)}`;
    const overlapBody = makeElement("body", {
      children: [makeElement("p", { children: [overlapText] })],
    });
    const overlapEnv = setupMockIframeEnv(overlapBody);
    installHtmlPreviewFind({ forwardShortcuts: false });
    overlapEnv.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_METHOD,
      params: { query: "aa", requestId: 31 },
    });
    await vi.waitFor(() => {
      expect(overlapEnv.posted.length).toBeGreaterThan(0);
    });
    expect(overlapEnv.posted[0]).toEqual({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_STATE_METHOD,
      params: { requestId: 31, total: 1, activeIndex: 0 },
    });
    const overlapRange = [...(overlapEnv.highlights.get("t3-html-find-active") ?? [])][0] as {
      startOffset: number;
      endOffset: number;
    };
    expect(overlapRange.startOffset).toBe(65_279);
    expect(overlapRange.endOffset).toBe(65_281);

    // 3. <pre> with 600 spaces between 'a' and 'b' crossing the 64 KiB chunk boundary, searching 'a b'.
    const preText = `${"x".repeat(65_300)}a${" ".repeat(600)}b${"z".repeat(512)}`;
    const preBody = makeElement("body", {
      children: [makeElement("pre", { style: { whiteSpace: "pre" }, children: [preText] })],
    });
    const preEnv = setupMockIframeEnv(preBody);
    installHtmlPreviewFind({ forwardShortcuts: false });
    preEnv.dispatchMessage({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_METHOD,
      params: { query: "a b", requestId: 32 },
    });
    await vi.waitFor(() => {
      expect(preEnv.posted.length).toBeGreaterThan(0);
    });
    expect(preEnv.posted[0]).toEqual({
      jsonrpc: "2.0",
      method: FILE_PREVIEW_FIND_STATE_METHOD,
      params: { requestId: 32, total: 1, activeIndex: 0 },
    });
    const preRange = [...(preEnv.highlights.get("t3-html-find-active") ?? [])][0] as {
      startOffset: number;
      endOffset: number;
    };
    expect(preRange.startOffset).toBe(65_300);
    expect(preRange.endOffset).toBe(65_300 + 1 + 600 + 1);
  });
});

import { describe, expect, it } from "vite-plus/test";

import {
  captureMarkdownScrollPosition,
  clampMarkdownScrollPosition,
  createMarkdownFragmentHistoryStore,
  MAX_MARKDOWN_FRAGMENT_HISTORY,
} from "./markdownFragmentHistory";

describe("markdownFragmentHistory", () => {
  it("pushes and pops multi-level reading positions in LIFO order per document", () => {
    const store = createMarkdownFragmentHistoryStore();
    expect(store.count("doc-a")).toBe(0);
    expect(store.pop("doc-a")).toEqual({ position: undefined, remaining: 0 });

    expect(store.push("doc-a", { index: 0, viewOffset: 0 })).toBe(1);
    expect(store.push("doc-a", { index: 4, viewOffset: -120 })).toBe(2);
    expect(store.push("doc-b", { index: 2, viewOffset: -40 })).toBe(1);

    expect(store.count("doc-a")).toBe(2);
    expect(store.count("doc-b")).toBe(1);

    expect(store.pop("doc-a")).toEqual({
      position: { index: 4, viewOffset: -120 },
      remaining: 1,
    });
    expect(store.count("doc-b")).toBe(1);

    expect(store.pop("doc-a")).toEqual({
      position: { index: 0, viewOffset: 0 },
      remaining: 0,
    });
    expect(store.pop("doc-a")).toEqual({ position: undefined, remaining: 0 });
    expect(store.pop("doc-b")).toEqual({
      position: { index: 2, viewOffset: -40 },
      remaining: 0,
    });
  });

  it("caps each document stack at the max depth by dropping the oldest entries", () => {
    const store = createMarkdownFragmentHistoryStore();
    for (let index = 0; index < MAX_MARKDOWN_FRAGMENT_HISTORY + 10; index += 1) {
      store.push("doc", { index, viewOffset: -index });
    }
    expect(store.count("doc")).toBe(MAX_MARKDOWN_FRAGMENT_HISTORY);

    const popped: number[] = [];
    while (store.count("doc") > 0) {
      const { position } = store.pop("doc");
      if (position) popped.push(position.index);
    }
    expect(popped).toHaveLength(MAX_MARKDOWN_FRAGMENT_HISTORY);
    expect(popped[0]).toBe(MAX_MARKDOWN_FRAGMENT_HISTORY + 9);
    expect(popped[popped.length - 1]).toBe(10);
  });

  it("clamps restored positions when a document shrinks or has invalid values", () => {
    expect(clampMarkdownScrollPosition({ index: 3, viewOffset: -45 }, 10)).toEqual({
      index: 3,
      viewOffset: -45,
    });
    expect(clampMarkdownScrollPosition({ index: 12, viewOffset: -80 }, 5)).toEqual({
      index: 4,
      viewOffset: 0,
    });
    expect(clampMarkdownScrollPosition({ index: -2, viewOffset: -10 }, 5)).toEqual({
      index: 0,
      viewOffset: 0,
    });
    expect(clampMarkdownScrollPosition({ index: 2, viewOffset: Number.NaN }, 5)).toEqual({
      index: 2,
      viewOffset: 0,
    });
    expect(clampMarkdownScrollPosition({ index: 2, viewOffset: -10 }, 0)).toEqual({
      index: 0,
      viewOffset: 0,
    });
  });

  it("captures current scroll position from aligned state, initial mount, and post-scrollIntoView DOM offset", () => {
    const positions = [0, 500, 1100, 1800];
    const positionAtIndex = (index: number) => positions[index];

    // Normal scrolled state
    expect(
      captureMarkdownScrollPosition({ start: 1, scroll: 640, positionAtIndex }, 4, 640),
    ).toEqual({ index: 1, viewOffset: -140 });

    // Before first layout/scroll event (LegendList initializes start = -1)
    expect(captureMarkdownScrollPosition({ start: -1, scroll: 0, positionAtIndex }, 4, 0)).toEqual({
      index: 0,
      viewOffset: 0,
    });

    // Synchronous scrollIntoView updated DOM scrollTop before onScroll updated LegendList state
    expect(
      captureMarkdownScrollPosition({ start: 0, scroll: 0, positionAtIndex }, 4, 1250),
    ).toEqual({ index: 2, viewOffset: -150 });

    // Empty piece list returns null
    expect(
      captureMarkdownScrollPosition({ start: 0, scroll: 0, positionAtIndex }, 0, 0),
    ).toBeNull();

    // Missing positionAtIndex falls back cleanly
    expect(
      captureMarkdownScrollPosition(
        { start: 0, scroll: 0, positionAtIndex: () => undefined },
        2,
        0,
      ),
    ).toEqual({ index: 0, viewOffset: 0 });
  });
});

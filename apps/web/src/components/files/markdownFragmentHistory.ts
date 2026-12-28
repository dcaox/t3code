import { createPositionMemory } from "./previewPosition";

export interface MarkdownScrollPosition {
  readonly index: number;
  readonly viewOffset: number;
}

export const MAX_MARKDOWN_FRAGMENT_HISTORY = 50;

export interface MarkdownFragmentHistoryStore {
  readonly count: (key: string) => number;
  readonly push: (key: string, position: MarkdownScrollPosition) => number;
  readonly pop: (key: string) => {
    readonly position: MarkdownScrollPosition | undefined;
    readonly remaining: number;
  };
  readonly clear: (key: string) => void;
}

/** Per-document stack of pre-jump reading positions, bounded in depth and document count. */
export function createMarkdownFragmentHistoryStore(
  maxDepth = MAX_MARKDOWN_FRAGMENT_HISTORY,
  maxDocuments = 100,
): MarkdownFragmentHistoryStore {
  const memory = createPositionMemory<readonly MarkdownScrollPosition[]>(maxDocuments);
  return {
    count(key) {
      return memory.get(key)?.length ?? 0;
    },
    push(key, position) {
      const current = memory.get(key) ?? [];
      const next = [...current, position];
      const trimmed = next.length > maxDepth ? next.slice(next.length - maxDepth) : next;
      memory.set(key, trimmed);
      return trimmed.length;
    },
    pop(key) {
      const current = memory.get(key);
      if (!current || current.length === 0) {
        return { position: undefined, remaining: 0 };
      }
      const position = current[current.length - 1]!;
      const rest = current.slice(0, -1);
      memory.set(key, rest);
      return { position, remaining: rest.length };
    },
    clear(key) {
      memory.set(key, []);
    },
  };
}

/** Clamps a stored scroll position to the current number of pieces after edits. */
export function clampMarkdownScrollPosition(
  position: MarkdownScrollPosition,
  pieceCount: number,
): MarkdownScrollPosition {
  if (pieceCount <= 0 || position.index < 0) return { index: 0, viewOffset: 0 };
  if (position.index >= pieceCount) return { index: pieceCount - 1, viewOffset: 0 };
  return {
    index: position.index,
    viewOffset: Number.isFinite(position.viewOffset) ? position.viewOffset : 0,
  };
}

/**
 * Captures the current reading position in the `{ index, viewOffset }` coordinates used by
 * `LegendList`'s `initialScrollIndex` and `scrollToIndex({ viewPosition: 0 })`.
 */
export function captureMarkdownScrollPosition(
  state: {
    readonly start: number;
    readonly scroll: number;
    readonly positionAtIndex: (index: number) => number | undefined;
  },
  pieceCount: number,
  observedScrollTop?: number,
): MarkdownScrollPosition | null {
  if (pieceCount <= 0) return null;
  const scroll =
    observedScrollTop !== undefined && Number.isFinite(observedScrollTop)
      ? observedScrollTop
      : state.scroll;
  if (!Number.isFinite(scroll)) return { index: 0, viewOffset: 0 };

  let index = state.start;
  const stateAligned = index >= 0 && index < pieceCount && Math.abs(scroll - state.scroll) < 1;
  if (!stateAligned) {
    // Before the first scroll event, or right after a synchronous `scrollIntoView` before
    // `onScroll` updates `state.start`, locate the piece covering `scroll` directly.
    index = 0;
    for (let candidate = 0; candidate < pieceCount; candidate += 1) {
      const pos = state.positionAtIndex(candidate);
      if (typeof pos === "number" && Number.isFinite(pos) && pos <= scroll) {
        index = candidate;
      } else if (typeof pos === "number" && pos > scroll) {
        break;
      }
    }
  }

  const itemPosition = state.positionAtIndex(index);
  if (typeof itemPosition !== "number" || !Number.isFinite(itemPosition)) {
    return { index: 0, viewOffset: 0 };
  }
  return { index, viewOffset: itemPosition - scroll };
}

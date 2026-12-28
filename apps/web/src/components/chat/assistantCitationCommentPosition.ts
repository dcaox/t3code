type RectLike = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
};

type CommentAnchorLike = {
  readonly source: {
    getBoundingClientRect(): RectLike;
  };
  readonly range: {
    getClientRects(): Iterable<RectLike>;
    getBoundingClientRect(): RectLike;
  };
};

export const CITATION_COMMENT_SOURCE_SIDE_OFFSET = 8;

function createRect(left: number, top: number, width: number, height: number): DOMRect {
  if (typeof DOMRect === "function") {
    return new DOMRect(left, top, width, height);
  }
  return {
    x: left,
    y: top,
    width,
    height,
    left,
    top,
    right: left + width,
    bottom: top + height,
    toJSON() {
      return {
        x: left,
        y: top,
        width,
        height,
        left,
        top,
        right: left + width,
        bottom: top + height,
      };
    },
  };
}

/**
 * Bounding box of the cited text range, clamped horizontally to its message container.
 * Using the full selection bounds (not just the last line or click point) ensures the
 * popover clears every selected line whether placed below or flipped above.
 */
export function resolveCommentAnchorRect({ source, range }: CommentAnchorLike): DOMRect {
  const bounds = source.getBoundingClientRect();
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const rect of range.getClientRects()) {
    if (rect.width === 0 && rect.height === 0) continue;
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  }
  const rect = Number.isFinite(left)
    ? createRect(left, top, right - left, bottom - top)
    : range.getBoundingClientRect();
  // Code blocks and tables scroll sideways inside the message, so the cited
  // text can end in their hidden overflow. Base UI only shifts the popup while
  // it still touches the anchor, so clamp the anchor to the message's width.
  const clampedLeft = Math.min(Math.max(rect.left, bounds.left), bounds.right);
  const clampedRight = Math.max(Math.min(rect.right, bounds.right), clampedLeft);
  return createRect(clampedLeft, rect.top, clampedRight - clampedLeft, rect.height);
}

/**
 * Whether the cited text anchor has vertical space to attach in `viewport`.
 * Returns false once the selection scrolls out of view or strictly overflows
 * both vertical edges of the viewport (leaving zero room above or below it).
 */
export function isCommentAnchorInViewport(
  anchorRect: Pick<RectLike, "top" | "bottom">,
  viewportRect: Pick<RectLike, "top" | "bottom">,
): boolean {
  if (anchorRect.bottom <= viewportRect.top || anchorRect.top >= viewportRect.bottom) {
    return false;
  }
  if (anchorRect.top < viewportRect.top && anchorRect.bottom > viewportRect.bottom) {
    return false;
  }
  return true;
}

/**
 * Placement options for the citation comment popover.
 * When anchored to cited text in the timeline, open below with positive spacing
 * and flip above when space is tight — never covering the cited passage.
 * When anchored to the composer chip trigger, open above the chip as before.
 */
export function resolveCommentPopoverPlacement(hasSourceAnchor: boolean) {
  if (!hasSourceAnchor) {
    return {
      side: "top" as const,
      align: "end" as const,
    };
  }
  return {
    side: "bottom" as const,
    align: "start" as const,
    sideOffset: CITATION_COMMENT_SOURCE_SIDE_OFFSET,
    collisionAvoidance: {
      side: "flip" as const,
      align: "shift" as const,
      fallbackAxisSide: "none" as const,
    },
  };
}

import { describe, expect, it } from "vite-plus/test";

import {
  CITATION_COMMENT_SOURCE_SIDE_OFFSET,
  isCommentAnchorInViewport,
  resolveCommentAnchorRect,
  resolveCommentPopoverPlacement,
} from "./assistantCitationCommentPosition";

function rect(left: number, top: number, width: number, height: number) {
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
}

describe("resolveCommentAnchorRect", () => {
  it("returns the exact bounds of a single-line selection inside the message", () => {
    const result = resolveCommentAnchorRect({
      source: { getBoundingClientRect: () => rect(100, 40, 600, 300) },
      range: {
        getClientRects: () => [rect(180, 120, 140, 20)],
        getBoundingClientRect: () => rect(180, 120, 140, 20),
      },
    });

    expect({
      left: result.left,
      top: result.top,
      right: result.right,
      bottom: result.bottom,
      width: result.width,
      height: result.height,
    }).toEqual({
      left: 180,
      top: 120,
      right: 320,
      bottom: 140,
      width: 140,
      height: 20,
    });
  });

  it("unions all non-empty lines of a multi-line selection so flipping above clears line 1", () => {
    const result = resolveCommentAnchorRect({
      source: { getBoundingClientRect: () => rect(100, 40, 600, 300) },
      range: {
        getClientRects: () => [
          rect(240, 100, 400, 20),
          rect(120, 124, 520, 20),
          rect(0, 0, 0, 0),
          rect(120, 148, 160, 20),
        ],
        getBoundingClientRect: () => rect(120, 100, 520, 68),
      },
    });

    expect({
      left: result.left,
      top: result.top,
      right: result.right,
      bottom: result.bottom,
    }).toEqual({
      left: 120,
      top: 100,
      right: 640,
      bottom: 168,
    });
  });

  it("falls back to range.getBoundingClientRect when getClientRects has no non-empty rects", () => {
    const result = resolveCommentAnchorRect({
      source: { getBoundingClientRect: () => rect(100, 40, 600, 300) },
      range: {
        getClientRects: () => [rect(0, 0, 0, 0)],
        getBoundingClientRect: () => rect(150, 110, 90, 22),
      },
    });

    expect({
      left: result.left,
      top: result.top,
      right: result.right,
      bottom: result.bottom,
    }).toEqual({
      left: 150,
      top: 110,
      right: 240,
      bottom: 132,
    });
  });

  it("clamps horizontally overflowing code or table selections to the message bounds", () => {
    const overflowingRight = resolveCommentAnchorRect({
      source: { getBoundingClientRect: () => rect(100, 40, 500, 300) },
      range: {
        getClientRects: () => [rect(80, 120, 700, 20)],
        getBoundingClientRect: () => rect(80, 120, 700, 20),
      },
    });
    expect({
      left: overflowingRight.left,
      right: overflowingRight.right,
      top: overflowingRight.top,
      bottom: overflowingRight.bottom,
    }).toEqual({
      left: 100,
      right: 600,
      top: 120,
      bottom: 140,
    });

    const scrolledPastRight = resolveCommentAnchorRect({
      source: { getBoundingClientRect: () => rect(100, 40, 500, 300) },
      range: {
        getClientRects: () => [rect(750, 120, 100, 20)],
        getBoundingClientRect: () => rect(750, 120, 100, 20),
      },
    });
    expect({
      left: scrolledPastRight.left,
      right: scrolledPastRight.right,
      width: scrolledPastRight.width,
    }).toEqual({
      left: 600,
      right: 600,
      width: 0,
    });
  });
});

describe("isCommentAnchorInViewport", () => {
  const viewport = { top: 80, bottom: 680 };

  it("returns true when the selection is visible inside or touches a single viewport edge", () => {
    expect(isCommentAnchorInViewport({ top: 200, bottom: 240 }, viewport)).toBe(true);
    expect(isCommentAnchorInViewport({ top: 40, bottom: 200 }, viewport)).toBe(true);
    expect(isCommentAnchorInViewport({ top: 520, bottom: 760 }, viewport)).toBe(true);
    expect(isCommentAnchorInViewport({ top: 80, bottom: 680 }, viewport)).toBe(true);
  });

  it("returns false when scrolled completely outside the viewport", () => {
    expect(isCommentAnchorInViewport({ top: 20, bottom: 80 }, viewport)).toBe(false);
    expect(isCommentAnchorInViewport({ top: 680, bottom: 720 }, viewport)).toBe(false);
  });

  it("returns false when a tall selection overflows both vertical viewport edges", () => {
    expect(isCommentAnchorInViewport({ top: 40, bottom: 720 }, viewport)).toBe(false);
  });
});

describe("resolveCommentPopoverPlacement", () => {
  it("opens below the cited text with positive offset, vertical flip, and horizontal shift", () => {
    const placement = resolveCommentPopoverPlacement(true);
    expect(placement).toEqual({
      side: "bottom",
      align: "start",
      sideOffset: CITATION_COMMENT_SOURCE_SIDE_OFFSET,
      collisionAvoidance: {
        side: "flip",
        align: "shift",
        fallbackAxisSide: "none",
      },
    });
    expect(placement.sideOffset).toBeGreaterThan(0);
  });

  it("opens above the composer chip when no source anchor is active", () => {
    expect(resolveCommentPopoverPlacement(false)).toEqual({
      side: "top",
      align: "end",
    });
  });
});

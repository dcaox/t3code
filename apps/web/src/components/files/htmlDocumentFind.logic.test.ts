import { describe, expect, it } from "vite-plus/test";

import {
  applyHtmlFindResult,
  beginHtmlFindStep,
  closeHtmlFind,
  INITIAL_HTML_DOCUMENT_FIND_STATE,
  openHtmlFind,
  resyncHtmlFindOnLoad,
  setHtmlFindQuery,
  timeoutHtmlFind,
  toggleHtmlFind,
} from "./htmlDocumentFind.logic";

describe("htmlDocumentFind.logic", () => {
  it("manages open, query, result, step, and close lifecycle cleanly", () => {
    let state = INITIAL_HTML_DOCUMENT_FIND_STATE;
    expect(state.open).toBe(false);

    state = openHtmlFind(state);
    expect(state.open).toBe(true);
    expect(state.focusId).toBe(1);

    // Re-opening while open keeps query and bumps focusId so the input re-focuses.
    state = setHtmlFindQuery(state, "metric");
    expect(state.pending).toBe(true);
    expect(state.requestId).toBe(1);

    const refocused = openHtmlFind(state);
    expect(refocused.query).toBe("metric");
    expect(refocused.focusId).toBe(2);

    // Stale requestId is ignored.
    const staleIgnored = applyHtmlFindResult(refocused, {
      requestId: 0,
      total: 9,
      activeIndex: 0,
    });
    expect(staleIgnored).toBe(refocused);

    // Matching requestId settles counts and clears pending.
    state = applyHtmlFindResult(refocused, {
      requestId: 1,
      total: 4,
      activeIndex: 1,
    });
    expect(state.pending).toBe(false);
    expect(state.total).toBe(4);
    expect(state.activeIndex).toBe(1);

    // Stepping advances requestId without flickering pending.
    const stepped = beginHtmlFindStep(state);
    expect(stepped).not.toBeNull();
    expect(stepped!.requestId).toBe(2);
    expect(stepped!.pending).toBe(false);

    state = applyHtmlFindResult(stepped!, {
      requestId: 2,
      total: 4,
      activeIndex: 2,
    });
    expect(state.activeIndex).toBe(2);

    // Closing clears query, counts, and pending while ignoring late results.
    state = closeHtmlFind(state);
    expect(state.open).toBe(false);
    expect(state.query).toBe("");
    expect(state.total).toBe(0);
    expect(state.activeIndex).toBe(-1);
    expect(
      applyHtmlFindResult(state, {
        requestId: state.requestId,
        total: 4,
        activeIndex: 0,
      }),
    ).toBe(state);
  });

  it("rejects stepping when closed, pending, empty, or zero-match", () => {
    expect(beginHtmlFindStep(INITIAL_HTML_DOCUMENT_FIND_STATE)).toBeNull();
    const opened = openHtmlFind(INITIAL_HTML_DOCUMENT_FIND_STATE);
    expect(beginHtmlFindStep(opened)).toBeNull();
    const pending = setHtmlFindQuery(opened, "abc");
    expect(beginHtmlFindStep(pending)).toBeNull();
    const zeroMatch = applyHtmlFindResult(pending, {
      requestId: pending.requestId,
      total: 0,
      activeIndex: -1,
    });
    expect(beginHtmlFindStep(zeroMatch)).toBeNull();
  });

  it("handles toggle, reload resync, and pending timeouts without clobbering newer queries", () => {
    const opened = toggleHtmlFind(INITIAL_HTML_DOCUMENT_FIND_STATE);
    expect(opened.open).toBe(true);
    expect(resyncHtmlFindOnLoad(opened)).toBeNull();

    const searched = setHtmlFindQuery(opened, "latency");
    const resynced = resyncHtmlFindOnLoad(searched);
    expect(resynced).not.toBeNull();
    expect(resynced!.requestId).toBe(searched.requestId + 1);
    expect(resynced!.pending).toBe(true);

    // Timeout for older requestId does not cancel newer request.
    expect(timeoutHtmlFind(resynced!, searched.requestId)).toBe(resynced);

    const timedOut = timeoutHtmlFind(resynced!, resynced!.requestId);
    expect(timedOut.pending).toBe(false);
    expect(timedOut.unavailable).toBe(true);
    expect(timedOut.total).toBe(0);
    expect(timedOut.activeIndex).toBe(-1);
    expect(beginHtmlFindStep(timedOut)).toBeNull();

    // Editing while unavailable avoids flickering back to pending, yet recovers if a response arrives.
    const editedWhileUnavailable = setHtmlFindQuery(timedOut, "latency2");
    expect(editedWhileUnavailable.unavailable).toBe(true);
    expect(editedWhileUnavailable.pending).toBe(false);

    const recovered = applyHtmlFindResult(editedWhileUnavailable, {
      requestId: editedWhileUnavailable.requestId,
      total: 3000,
      activeIndex: 0,
      truncated: true,
    });
    expect(recovered.unavailable).toBe(false);
    expect(recovered.truncated).toBe(true);
    expect(recovered.total).toBe(3000);

    // Reloading resets unavailable and retries pending search.
    const timedOutAgain = timeoutHtmlFind(
      setHtmlFindQuery(openHtmlFind(INITIAL_HTML_DOCUMENT_FIND_STATE), "abc"),
      1,
    );
    expect(timedOutAgain.unavailable).toBe(true);
    const reloaded = resyncHtmlFindOnLoad(timedOutAgain);
    expect(reloaded?.unavailable).toBe(false);
    expect(reloaded?.pending).toBe(true);

    const closed = toggleHtmlFind(timedOut);
    expect(closed.open).toBe(false);
    expect(closed.unavailable).toBe(false);
    expect(closed.truncated).toBe(false);
  });
});

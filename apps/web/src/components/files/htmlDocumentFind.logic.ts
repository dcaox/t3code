import type { FilePreviewFindState } from "@t3tools/shared/htmlRender";

export interface HtmlDocumentFindState {
  readonly open: boolean;
  readonly query: string;
  readonly total: number;
  readonly activeIndex: number;
  readonly truncated: boolean;
  readonly unavailable: boolean;
  readonly requestId: number;
  readonly pending: boolean;
  readonly focusId: number;
}

export const INITIAL_HTML_DOCUMENT_FIND_STATE: HtmlDocumentFindState = {
  open: false,
  query: "",
  total: 0,
  activeIndex: -1,
  truncated: false,
  unavailable: false,
  requestId: 0,
  pending: false,
  focusId: 0,
};

export function openHtmlFind(state: HtmlDocumentFindState): HtmlDocumentFindState {
  return {
    ...state,
    open: true,
    focusId: state.focusId + 1,
  };
}

export function closeHtmlFind(state: HtmlDocumentFindState): HtmlDocumentFindState {
  if (
    !state.open &&
    state.query === "" &&
    state.total === 0 &&
    !state.pending &&
    !state.truncated &&
    !state.unavailable
  ) {
    return state;
  }
  return {
    ...state,
    open: false,
    query: "",
    total: 0,
    activeIndex: -1,
    truncated: false,
    unavailable: false,
    pending: false,
  };
}

export function toggleHtmlFind(state: HtmlDocumentFindState): HtmlDocumentFindState {
  return state.open ? closeHtmlFind(state) : openHtmlFind(state);
}

export function setHtmlFindQuery(
  state: HtmlDocumentFindState,
  query: string,
): HtmlDocumentFindState {
  return {
    ...state,
    query,
    total: 0,
    activeIndex: -1,
    truncated: false,
    requestId: state.requestId + 1,
    pending: query.length > 0 && !state.unavailable,
  };
}

export function beginHtmlFindStep(state: HtmlDocumentFindState): HtmlDocumentFindState | null {
  if (
    !state.open ||
    state.query.length === 0 ||
    state.pending ||
    state.unavailable ||
    state.total === 0
  ) {
    return null;
  }
  return {
    ...state,
    requestId: state.requestId + 1,
  };
}

export function applyHtmlFindResult(
  state: HtmlDocumentFindState,
  result: FilePreviewFindState,
): HtmlDocumentFindState {
  if (!state.open || result.requestId !== state.requestId) return state;
  return {
    ...state,
    total: result.total,
    activeIndex: result.activeIndex,
    truncated: result.truncated === true,
    unavailable: false,
    pending: false,
  };
}

export function timeoutHtmlFind(
  state: HtmlDocumentFindState,
  requestId: number,
): HtmlDocumentFindState {
  if (!state.open || !state.pending || state.requestId !== requestId) return state;
  return {
    ...state,
    total: 0,
    activeIndex: -1,
    truncated: false,
    unavailable: true,
    pending: false,
  };
}

export function resyncHtmlFindOnLoad(state: HtmlDocumentFindState): HtmlDocumentFindState | null {
  if (!state.open || state.query.length === 0) return null;
  return {
    ...state,
    truncated: false,
    unavailable: false,
    requestId: state.requestId + 1,
    pending: true,
  };
}

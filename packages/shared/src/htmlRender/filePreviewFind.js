import { EVENT_CODE_SHORTCUT_KEYS, shiftedBracketKey } from "../keybindingMatching.ts";
import { THREAD_FIND_BLOCK_TAGS } from "../threadFindBlockTags.ts";
import { findThreadSearchOccurrences } from "../threadSearch.ts";
import {
  FILE_PREVIEW_FIND_CLEAR_METHOD,
  FILE_PREVIEW_FIND_METHOD,
  FILE_PREVIEW_FIND_STATE_METHOD,
  FILE_PREVIEW_FIND_STEP_METHOD,
  KEY_DOWN_METHOD,
  SHORTCUTS_METHOD,
} from "./protocol.ts";

const HIGHLIGHT_ALL = "t3-html-find";
const HIGHLIGHT_ACTIVE = "t3-html-find-active";
const STYLE_ID = "t3-file-preview-find-style";
const DEFAULT_MAX_MATCHES = 3000;
const MAX_PAINTED_RANGES = 3000;
const MAX_SCANNED_FOR_VIEW = 64;
const SLICE_MS = 8;
const SLICE_TIME_CHECK_INTERVAL = 64;
const REVEAL_MARGIN_Y = 28;
const REVEAL_MARGIN_X = 16;

const SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "iframe",
  "object",
  "embed",
  "audio",
  "video",
  "canvas",
  "head",
  "title",
  "textarea",
  "select",
  "option",
  "defs",
  "metadata",
  "desc",
]);

function nowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function candidateKeys(event) {
  const key = event.key.toLowerCase();
  if (/^[a-z]$/.test(key)) return [key];
  const code = event.code || "";
  const keys = [key];
  const bracket = shiftedBracketKey(event);
  if (bracket) keys.push(bracket);
  if ((event.key.length === 1 || event.key === "Dead") && /^Key[A-Z]$/.test(code)) {
    keys.push(code.slice(3).toLowerCase());
  }
  const dedicatedPlus =
    key === "+" && !event.shiftKey && !event.altKey && !code.startsWith("Digit");
  if (!dedicatedPlus && Object.hasOwn(EVENT_CODE_SHORTCUT_KEYS, code)) {
    keys.push(EVENT_CODE_SHORTCUT_KEYS[code]);
  }
  return keys;
}

function isMacNavigator() {
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || "");
}

const MULTI_OR_NON_SPACE_WS =
  /\s{2}|[\t\r\n\f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;

function shownText(value, afterSpace, domBase) {
  const leadingCollapsed = afterSpace && value.length > 0 && /^\s/.test(value);
  if (!leadingCollapsed && !MULTI_OR_NON_SPACE_WS.test(value)) {
    return {
      text: value,
      domBase,
      domBreaks: null,
    };
  }
  const re = /\s+/g;
  let text = "";
  let lastDom = 0;
  let space = afterSpace;
  let breaks = null;
  let delta = domBase;
  const recordBreak = (shownPos, domPos) => {
    const nextDelta = domPos - shownPos;
    if (nextDelta === delta) return;
    if (breaks === null) {
      breaks = [0, domBase];
    }
    if (breaks[breaks.length - 2] === shownPos) {
      breaks[breaks.length - 1] = domPos;
    } else {
      breaks.push(shownPos, domPos);
    }
    delta = nextDelta;
  };
  let match;
  while ((match = re.exec(value)) !== null) {
    const mStart = match.index;
    const mLen = match[0].length;
    if (mStart > lastDom) {
      recordBreak(text.length, domBase + lastDom);
      text += value.slice(lastDom, mStart);
      space = false;
    }
    if (!space) {
      recordBreak(text.length, domBase + mStart);
      text += " ";
      space = true;
    }
    lastDom = mStart + mLen;
  }
  if (lastDom < value.length) {
    recordBreak(text.length, domBase + lastDom);
    text += value.slice(lastDom);
  }
  recordBreak(text.length, domBase + value.length);
  return {
    text,
    domBase,
    domBreaks: breaks ? Int32Array.from(breaks) : null,
  };
}

function isHiddenAttribute(element) {
  const attr = element.getAttribute("hidden");
  return attr !== null && attr.toLowerCase() !== "until-found";
}

function createRunRange(run, offset, length) {
  const { nodes } = run;
  const nodeAt = (position, from, inclusive) => {
    let low = from;
    let high = nodes.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const { end } = nodes[mid];
      if (inclusive ? end >= position : end > position) high = mid;
      else low = mid + 1;
    }
    return low;
  };
  const startIndex = nodeAt(offset, 0, false);
  const endIndex = nodeAt(offset + length, startIndex, true);
  const start = nodes[startIndex];
  const end = nodes[endIndex];
  if (!start || !end) return null;
  const domOffset = (entry, position) => {
    const local = position - entry.start;
    const breaks = entry.domBreaks;
    if (!breaks) return entry.domBase + local;
    let low = 0;
    let high = (breaks.length >>> 1) - 1;
    while (low < high) {
      const mid = (low + high + 1) >>> 1;
      if (breaks[mid << 1] <= local) low = mid;
      else high = mid - 1;
    }
    const idx = low << 1;
    return breaks[idx + 1] + (local - breaks[idx]);
  };
  try {
    const range = document.createRange();
    range.setStart(start.node, domOffset(start, offset));
    range.setEnd(end.node, domOffset(end, offset + length));
    return range;
  } catch {
    return null;
  }
}

function ensureStyleElement() {
  let style = document.getElementById(STYLE_ID);
  if (style) return style;
  style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent =
    `::highlight(${HIGHLIGHT_ALL}){background-color:rgba(250,204,21,0.45);color:inherit;}` +
    `::highlight(${HIGHLIGHT_ACTIVE}){background-color:rgba(249,115,22,0.78);color:#111827;}`;
  (document.head || document.documentElement).append(style);
  return style;
}

function removeStyleElement() {
  document.getElementById(STYLE_ID)?.remove();
}

function revealDetailsAncestors(node) {
  let element = node.nodeType === 1 ? node : node.parentElement;
  while (element) {
    if (element.tagName.toLowerCase() === "details" && !element.open) {
      element.open = true;
    }
    element = element.parentElement;
  }
}

function scrollRangeIntoView(range) {
  revealDetailsAncestors(range.startContainer);
  for (
    let element = range.startContainer.parentElement;
    element && element !== document.documentElement && element !== document.body;
    element = element.parentElement
  ) {
    const style = window.getComputedStyle(element);
    const scrollsY =
      /auto|scroll/.test(style.overflowY) && element.scrollHeight > element.clientHeight;
    const scrollsX =
      /auto|scroll/.test(style.overflowX) && element.scrollWidth > element.clientWidth;
    if (!scrollsY && !scrollsX) continue;
    const match = range.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    if (
      scrollsY &&
      (match.top < box.top + REVEAL_MARGIN_Y || match.bottom > box.bottom - REVEAL_MARGIN_Y)
    ) {
      element.scrollTop += match.top - box.top - box.height / 3;
    }
    if (
      scrollsX &&
      (match.left < box.left + REVEAL_MARGIN_X || match.right > box.right - REVEAL_MARGIN_X)
    ) {
      element.scrollLeft += match.left - box.left - box.width / 3;
    }
  }

  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return;
  const outY = rect.top < REVEAL_MARGIN_Y || rect.bottom > window.innerHeight - REVEAL_MARGIN_Y;
  const outX = rect.left < REVEAL_MARGIN_X || rect.right > window.innerWidth - REVEAL_MARGIN_X;
  if (!outY && !outX) return;
  const targetTop = outY
    ? Math.max(0, window.scrollY + rect.top - window.innerHeight / 3)
    : window.scrollY;
  const targetLeft = outX
    ? Math.max(0, window.scrollX + rect.left - window.innerWidth / 3)
    : window.scrollX;
  window.scrollTo({ left: targetLeft, top: targetTop, behavior: "instant" });
}

function growInt32Array(current, needed, cap) {
  if (needed <= current.length) return current;
  let nextSize = current.length === 0 ? 64 : current.length;
  while (nextSize < needed && nextSize < cap) {
    nextSize = Math.min(cap, nextSize * 2);
  }
  const next = new Int32Array(Math.min(cap, Math.max(nextSize, needed)));
  next.set(current);
  return next;
}

export function installHtmlPreviewFind(options = {}) {
  const host = window.parent;
  if (host === window) return;
  if (window.__t3HtmlPreviewFindInstalled) return;
  window.__t3HtmlPreviewFindInstalled = true;

  const forwardShortcuts = options.forwardShortcuts === true;
  const maxMatches =
    typeof options.maxMatches === "number" &&
    Number.isInteger(options.maxMatches) &&
    options.maxMatches > 0
      ? options.maxMatches
      : DEFAULT_MAX_MATCHES;
  const maxStepsPerSlice =
    typeof options.maxStepsPerSlice === "number" &&
    Number.isInteger(options.maxStepsPerSlice) &&
    options.maxStepsPerSlice > 0
      ? options.maxStepsPerSlice
      : 0;
  const supportsCssHighlights = Boolean(window.CSS?.highlights && window.Highlight);

  let findOpen = false;
  // Compact flat index: zero per-match JS objects and strictly bounded to <= maxMatches.
  let matchedRuns = [];
  let matchRunIndices = new Int32Array(0);
  let matchOffsets = new Int32Array(0);
  let matchLengths = new Int32Array(0);
  let matchCount = 0;
  let matchTruncated = false;
  let activeIndex = -1;
  let appliedSelectionFallback = false;
  let searchToken = 0;
  let pendingScanTimer = null;
  let shortcuts = [
    {
      key: "f",
      metaKey: isMacNavigator(),
      ctrlKey: !isMacNavigator(),
      shiftKey: false,
      altKey: false,
    },
  ];
  let blocked = [];

  const resetMatches = () => {
    matchedRuns = [];
    matchRunIndices = new Int32Array(0);
    matchOffsets = new Int32Array(0);
    matchLengths = new Int32Array(0);
    matchCount = 0;
    matchTruncated = false;
    activeIndex = -1;
  };

  const cancelPendingScan = () => {
    searchToken += 1;
    if (pendingScanTimer !== null) {
      clearTimeout(pendingScanTimer);
      pendingScanTimer = null;
    }
  };

  const postState = (requestId) => {
    host.postMessage(
      {
        jsonrpc: "2.0",
        method: FILE_PREVIEW_FIND_STATE_METHOD,
        params: {
          requestId,
          total: matchCount,
          activeIndex,
          ...(matchTruncated ? { truncated: true } : {}),
        },
      },
      "*",
    );
  };

  const clearHighlights = () => {
    if (supportsCssHighlights) {
      window.CSS.highlights.delete(HIGHLIGHT_ALL);
      window.CSS.highlights.delete(HIGHLIGHT_ACTIVE);
      removeStyleElement();
    }
    if (appliedSelectionFallback) {
      appliedSelectionFallback = false;
      try {
        window.getSelection()?.removeAllRanges();
      } catch {}
    }
  };

  const createMatchRange = (index) => {
    if (index < 0 || index >= matchCount) return null;
    const run = matchedRuns[matchRunIndices[index]];
    if (!run) return null;
    return createRunRange(run, matchOffsets[index], matchLengths[index]);
  };

  const paintActive = (scroll) => {
    if (activeIndex < 0 || activeIndex >= matchCount) {
      if (supportsCssHighlights) window.CSS.highlights.delete(HIGHLIGHT_ACTIVE);
      return;
    }
    const range = createMatchRange(activeIndex);
    if (!range) return;
    if (scroll) scrollRangeIntoView(range);
    if (supportsCssHighlights) {
      ensureStyleElement();
      const activeHighlight = new window.Highlight(range);
      activeHighlight.priority = 1;
      window.CSS.highlights.set(HIGHLIGHT_ACTIVE, activeHighlight);
    } else {
      try {
        const selection = window.getSelection();
        if (selection) {
          selection.removeAllRanges();
          selection.addRange(range);
          appliedSelectionFallback = true;
        }
      } catch {}
    }
  };

  const paintAll = () => {
    clearHighlights();
    if (matchCount === 0) return;
    if (supportsCssHighlights) {
      ensureStyleElement();
      const allHighlight = new window.Highlight();
      allHighlight.priority = 0;
      const limit = Math.min(matchCount, MAX_PAINTED_RANGES);
      for (let index = 0; index < limit; index += 1) {
        const range = createMatchRange(index);
        if (range) allHighlight.add(range);
      }
      window.CSS.highlights.set(HIGHLIGHT_ALL, allHighlight);
    }
  };

  const pickInitialIndex = () => {
    if (matchCount === 0) return -1;
    const isVisibleBelowTop = (index) => {
      const range = createMatchRange(index);
      if (!range) return false;
      const rect = range.getBoundingClientRect();
      return (rect.width > 0 || rect.height > 0) && rect.bottom > 0;
    };
    if (matchCount <= MAX_SCANNED_FOR_VIEW) {
      for (let index = 0; index < matchCount; index += 1) {
        if (isVisibleBelowTop(index)) return index;
      }
      return 0;
    }
    const firstShown = (index, end) => {
      for (; index < end; index += 1) {
        const range = createMatchRange(index);
        if (!range) continue;
        const rect = range.getBoundingClientRect();
        if (rect.width > 0 || rect.height > 0) return [index, rect];
      }
      return [end, null];
    };
    let low = 0;
    let high = matchCount;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const [probe, rect] = firstShown(mid, high);
      if (!rect || rect.bottom > 0) high = mid;
      else low = probe + 1;
    }
    const [found] = firstShown(low, matchCount);
    return found < matchCount ? found : 0;
  };

  const runSearch = (query, requestId) => {
    cancelPendingScan();
    const token = searchToken;
    findOpen = true;
    resetMatches();
    if (!query || !document.body) {
      clearHighlights();
      postState(requestId);
      return;
    }

    // Iterative, time-sliced DOM walk that indexes matches into bounded flat TypedArrays
    // and drops non-matching runs immediately.
    const stack = [{ kind: 0, node: document.body, inPre: false }];
    let currentText = "";
    let afterSpace = false;
    let currentNodes = [];

    const scanRuns = [];
    let scanRunIndices = new Int32Array(0);
    let scanOffsets = new Int32Array(0);
    let scanLengths = new Int32Array(0);
    let scanCount = 0;
    let scanTruncated = false;

    const TEXT_CHUNK_CHARS = 65_536;
    const OVERLAP_CHARS = Math.max(query.length * 2 + 16, 256);
    const RUN_FLUSH_CHARS = Math.max(TEXT_CHUNK_CHARS, OVERLAP_CHARS * 2);

    const recordRunMatches = (runText, runNodes, maxStartExclusive) => {
      if (scanTruncated || runNodes.length === 0 || runText.length === 0) return 0;
      const remaining = maxMatches - scanCount;
      const lengths = [];
      const offsets = findThreadSearchOccurrences(runText, query, lengths, remaining + 1);
      if (offsets.length === 0) return 0;

      let eligible = offsets.length;
      if (maxStartExclusive !== null) {
        eligible = 0;
        while (eligible < offsets.length && offsets[eligible] < maxStartExclusive) {
          eligible += 1;
        }
        if (eligible === 0) return 0;
      }

      const take = Math.min(eligible, remaining);
      if (eligible > remaining) {
        scanTruncated = true;
      }
      let consumedEnd = 0;
      if (take > 0) {
        // Retain only the node entries that cover the emitted match span.
        const firstOffset = offsets[0];
        const lastEnd = offsets[take - 1] + lengths[take - 1];
        consumedEnd = lastEnd;
        const keptNodes = [];
        for (let i = 0; i < runNodes.length; i += 1) {
          const entry = runNodes[i];
          if (entry.end > firstOffset && entry.start < lastEnd) {
            keptNodes.push(entry);
          }
        }
        const runIndex = scanRuns.length;
        scanRuns.push({ nodes: keptNodes });
        const needed = scanCount + take;
        scanRunIndices = growInt32Array(scanRunIndices, needed, maxMatches);
        scanOffsets = growInt32Array(scanOffsets, needed, maxMatches);
        scanLengths = growInt32Array(scanLengths, needed, maxMatches);
        for (let index = 0; index < take; index += 1) {
          scanRunIndices[scanCount] = runIndex;
          scanOffsets[scanCount] = offsets[index];
          scanLengths[scanCount] = lengths[index];
          scanCount += 1;
        }
      }
      return consumedEnd;
    };

    const flushRun = () => {
      if (currentNodes.length === 0) return;
      const runText = currentText;
      const runNodes = currentNodes;
      currentText = "";
      afterSpace = false;
      currentNodes = [];
      recordRunMatches(runText, runNodes, null);
    };

    const flushPartialRun = () => {
      if (currentText.length < RUN_FLUSH_CHARS || currentNodes.length === 0) return;
      const safeCut = currentText.length - OVERLAP_CHARS;
      if (safeCut <= 0) return;
      const runText = currentText;
      const runNodes = currentNodes;
      const consumedEnd = recordRunMatches(runText, runNodes, safeCut);
      if (scanTruncated) {
        currentText = "";
        currentNodes = [];
        return;
      }
      const cut = Math.max(safeCut, consumedEnd);
      currentText = runText.slice(cut);
      const tailNodes = [];
      for (let i = 0; i < runNodes.length; i += 1) {
        const entry = runNodes[i];
        if (entry.end > cut) {
          tailNodes.push({
            node: entry.node,
            start: entry.start - cut,
            end: entry.end - cut,
            domBase: entry.domBase,
            domBreaks: entry.domBreaks,
          });
        }
      }
      currentNodes = tailNodes;
    };

    const finishScan = () => {
      if (token !== searchToken) return;
      pendingScanTimer = null;
      matchedRuns = scanRuns;
      matchRunIndices = scanRunIndices.subarray(0, scanCount);
      matchOffsets = scanOffsets.subarray(0, scanCount);
      matchLengths = scanLengths.subarray(0, scanCount);
      matchCount = scanCount;
      matchTruncated = scanTruncated;
      if (matchCount === 0) {
        clearHighlights();
        postState(requestId);
        return;
      }
      paintAll();
      activeIndex = pickInitialIndex();
      paintActive(true);
      postState(requestId);
    };

    const pump = () => {
      pendingScanTimer = null;
      if (token !== searchToken) return;
      const sliceStart = nowMs();
      let steps = 0;
      while (stack.length > 0 && !scanTruncated) {
        const frame = stack.pop();
        let forceTimeCheck = false;
        if (frame.kind === 1) {
          flushRun();
        } else {
          const node = frame.node;
          if (node.nodeType === 3) {
            const value = node.nodeValue || "";
            const textOffset = frame.textOffset || 0;
            if (textOffset < value.length) {
              let sliceEnd = Math.min(value.length, textOffset + TEXT_CHUNK_CHARS);
              if (sliceEnd < value.length) {
                const lastChar = value.charCodeAt(sliceEnd - 1);
                // Avoid splitting a CRLF pair or UTF-16 surrogate pair across chunk boundaries.
                if (lastChar === 13 || (lastChar >= 0xd800 && lastChar <= 0xdbff)) {
                  sliceEnd += 1;
                }
              }
              if (sliceEnd < value.length) {
                stack.push({ kind: 0, node, textOffset: sliceEnd });
                forceTimeCheck = true;
              }
              const slice =
                textOffset === 0 && sliceEnd === value.length
                  ? value
                  : value.slice(textOffset, sliceEnd);
              if (slice.length >= 4096) {
                forceTimeCheck = true;
              }
              const start = currentText.length;
              const shown = shownText(slice, afterSpace, textOffset);
              if (shown.text.length > 0) {
                afterSpace = shown.text.endsWith(" ");
                currentText += shown.text;
                currentNodes.push({
                  node,
                  start,
                  end: currentText.length,
                  domBase: shown.domBase,
                  domBreaks: shown.domBreaks,
                });
                if (currentText.length >= RUN_FLUSH_CHARS) {
                  flushPartialRun();
                }
              }
            }
          } else if (node.nodeType === 1) {
            const element = node;
            const tag = element.tagName.toLowerCase();
            if (SKIP_TAGS.has(tag) || isHiddenAttribute(element)) {
              flushRun();
            } else {
              const style = window.getComputedStyle(element);
              if (
                style.display === "none" ||
                style.visibility === "hidden" ||
                style.visibility === "collapse"
              ) {
                flushRun();
              } else {
                const block = THREAD_FIND_BLOCK_TAGS.has(tag);
                if (block) {
                  flushRun();
                  stack.push({ kind: 1 });
                }
                // Push children in reverse order so they are visited in document order.
                const children = [];
                for (let child = element.firstChild; child; child = child.nextSibling) {
                  children.push(child);
                }
                for (let i = children.length - 1; i >= 0; i -= 1) {
                  stack.push({ kind: 0, node: children[i] });
                }
              }
            }
          }
        }
        steps += 1;
        if (
          !scanTruncated &&
          stack.length > 0 &&
          ((maxStepsPerSlice > 0 && steps >= maxStepsPerSlice) ||
            ((forceTimeCheck || steps % SLICE_TIME_CHECK_INTERVAL === 0) &&
              nowMs() - sliceStart >= SLICE_MS))
        ) {
          pendingScanTimer = setTimeout(pump, 0);
          return;
        }
      }
      flushRun();
      finishScan();
    };

    pump();
  };

  const stepSearch = (direction, requestId) => {
    if (matchCount === 0) {
      activeIndex = -1;
      postState(requestId);
      return;
    }
    const delta = direction === -1 ? -1 : 1;
    activeIndex =
      activeIndex < 0
        ? delta > 0
          ? 0
          : matchCount - 1
        : (activeIndex + delta + matchCount) % matchCount;
    paintActive(true);
    postState(requestId);
  };

  const clearSearch = () => {
    cancelPendingScan();
    findOpen = false;
    resetMatches();
    clearHighlights();
  };

  window.addEventListener("message", ({ source, data }) => {
    if (source !== host || data?.jsonrpc !== "2.0") return;
    if (forwardShortcuts && data.method === SHORTCUTS_METHOD) {
      const params = data.params;
      if (Array.isArray(params?.shortcuts) && Array.isArray(params?.blocked)) {
        shortcuts = params.shortcuts;
        blocked = params.blocked;
      }
      return;
    }
    if (data.method === FILE_PREVIEW_FIND_METHOD) {
      const query = typeof data.params?.query === "string" ? data.params.query : "";
      const requestId = typeof data.params?.requestId === "number" ? data.params.requestId : 0;
      runSearch(query, requestId);
      return;
    }
    if (data.method === FILE_PREVIEW_FIND_STEP_METHOD) {
      const direction = data.params?.direction === -1 ? -1 : 1;
      const requestId = typeof data.params?.requestId === "number" ? data.params.requestId : 0;
      stepSearch(direction, requestId);
      return;
    }
    if (data.method === FILE_PREVIEW_FIND_CLEAR_METHOD) {
      clearSearch();
    }
  });

  window.addEventListener(
    "keydown",
    (event) => {
      if (!event.isTrusted || event.isComposing || event.keyCode === 229) return;

      if (
        findOpen &&
        event.key === "Escape" &&
        !event.repeat &&
        !document.fullscreenElement &&
        !document.querySelector(":modal")
      ) {
        const forwardEscape = (bubbled) => {
          window.removeEventListener("keydown", forwardEscape);
          if (bubbled !== event || event.defaultPrevented) return;
          event.preventDefault();
          host.postMessage(
            {
              jsonrpc: "2.0",
              method: KEY_DOWN_METHOD,
              params: {
                key: "Escape",
                code: event.code || "Escape",
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                repeat: false,
              },
            },
            "*",
          );
        };
        window.addEventListener("keydown", forwardEscape);
        setTimeout(() => window.removeEventListener("keydown", forwardEscape));
        return;
      }

      if (!forwardShortcuts) return;
      if (event.getModifierState("AltGraph") && !/^[a-z0-9]$/i.test(event.key)) return;
      const keys = candidateKeys(event);
      const { key, code, metaKey, ctrlKey, shiftKey, altKey, repeat } = event;
      const matchesShortcut = (binding) =>
        binding &&
        binding.metaKey === metaKey &&
        binding.ctrlKey === ctrlKey &&
        binding.shiftKey === shiftKey &&
        binding.altKey === altKey &&
        keys.includes(binding.key);
      if (!shortcuts.some(matchesShortcut) || blocked.some(matchesShortcut)) return;

      const forwardFind = (bubbled) => {
        window.removeEventListener("keydown", forwardFind);
        if (bubbled !== event || event.defaultPrevented) return;
        event.preventDefault();
        host.postMessage(
          {
            jsonrpc: "2.0",
            method: KEY_DOWN_METHOD,
            params: { key, code: code || "", metaKey, ctrlKey, shiftKey, altKey, repeat },
          },
          "*",
        );
      };
      window.addEventListener("keydown", forwardFind);
      setTimeout(() => window.removeEventListener("keydown", forwardFind));
    },
    true,
  );
}

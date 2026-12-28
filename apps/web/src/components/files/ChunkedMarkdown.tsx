import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { buildFileLinkParentSuffixByPath, fileLinkLabel } from "@t3tools/shared/fileLinks";
import { isMarkdownFileLinkLabel } from "@t3tools/shared/markdownLinks";
import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";
import { useGT } from "gt-react";
import type { Nodes, Root } from "hast";
import { ArrowLeftIcon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { createPortal } from "react-dom";

import { markdownFileChips, type MarkdownLinkBase } from "~/components/chat/markdownFileChips";
import { renderedMarkdownFragmentId } from "~/components/chat/markdownFragments";
import { hastPlainTextDeep } from "~/components/chat/markdownHast.logic";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";
import { isEditableFocused } from "~/lib/editableFocus";
import { isHTMLElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { isTerminalFocused } from "~/lib/terminalFocus";
import { isMacPlatform } from "~/lib/utils";
import { type MarkdownFileLinkMeta, normalizeMarkdownLinkHrefKey } from "~/markdown-links";
import { serverEnvironment } from "~/state/server";
import { FileMarkdownPreview, fileMarkdownBaseDir } from "./FileMarkdownPreview";
import { selectRenderedContentOnSelectAll } from "./fileSurfaceChrome";
import { countLineBreaks } from "./fullFileText";
import {
  captureMarkdownScrollPosition,
  clampMarkdownScrollPosition,
  createMarkdownFragmentHistoryStore,
  type MarkdownScrollPosition,
} from "./markdownFragmentHistory";
import { findMarkdownFragment, type MarkdownPiece } from "./markdownPieces";
import { MarkdownTocPane, MarkdownTocToggleAction, useMarkdownTocOpen } from "./MarkdownToc";
import { extractMarkdownToc, type MarkdownTocEntry } from "./markdownToc.logic";
import { createPositionMemory, previewPositionKey } from "./previewPosition";
import { RenderedMarkdownFind } from "./RenderedMarkdownFind";

const ESTIMATED_LINE_PX = 24;

/**
 * The text ChatMarkdown shows for `tree`, as find reads it from the DOM. Blocks are joined by
 * "\0", not whitespace, so query spaces never match across blocks. File chips are included; other
 * labels components add are missing, and a mounted piece's own count corrects that.
 */
export function renderedMarkdownText(tree: Root, base: MarkdownLinkBase): string {
  const chips = markdownFileChips(tree, base);
  const parentSuffixByPath = buildFileLinkParentSuffixByPath(
    [...chips.values()].map((meta) => meta.filePath),
  );
  const chipLabel = (meta: MarkdownFileLinkMeta) =>
    fileLinkLabel(
      {
        path: meta.filePath,
        ...(meta.line !== undefined ? { line: meta.line } : {}),
        ...(meta.column !== undefined ? { column: meta.column } : {}),
        ...(meta.endLine !== undefined ? { endLine: meta.endLine } : {}),
      },
      parentSuffixByPath,
    );

  const blocks: string[] = [];
  let text = "";
  const flush = () => {
    if (text) blocks.push(text);
    text = "";
  };
  const visit = (node: Nodes, inPre: boolean, inLink = false) => {
    if (node.type === "text") {
      if (inPre) text += node.value;
      else {
        const value = node.value.replace(/[ \t\n\r\f]+/g, " ");
        text += text.endsWith(" ") && value.startsWith(" ") ? value.slice(1) : value;
      }
      return;
    }
    if (node.type !== "element" && node.type !== "root") return;
    const tag = node.type === "element" ? node.tagName : "";
    if (tag === "svg") return;
    // Text only screen readers get, such as the footnotes heading, is not shown, so find skips it.
    const className = node.type === "element" ? node.properties.className : undefined;
    if (Array.isArray(className) && className.includes("sr-only")) {
      flush();
      return;
    }
    const meta = node.type === "element" ? chips.get(node) : undefined;
    if (meta && node.type === "element") {
      if (tag === "img" && inLink) {
        // A chip inside a link would nest links, so ChatMarkdown shows the alt text instead.
        text += String(node.properties.alt ?? "") || meta.basename;
        return;
      }
      if (tag === "code" || tag === "img") {
        text += chipLabel(meta);
        return;
      }
      const href = String(node.properties.href);
      // Path, blank, and image-only labels are a chip; any other label is the link itself.
      if (isMarkdownFileLinkLabel(hastPlainTextDeep(node), normalizeMarkdownLinkHrefKey(href))) {
        text += chipLabel(meta);
      } else {
        for (const child of node.children) visit(child, inPre, true);
      }
      return;
    }
    const block = THREAD_FIND_BLOCK_TAGS.has(tag);
    if (block) flush();
    for (const child of node.children) visit(child, inPre || tag === "pre", inLink || tag === "a");
    if (block) flush();
  };
  visit(tree, false);
  flush();
  return blocks.join("\0");
}

// A piece's shown text for find, collected once. Parsing a file again makes new trees, so entries
// for old text are dropped with them.
const findTextByTree = new WeakMap<Root, string>();

const savedPositions = createPositionMemory<MarkdownScrollPosition>();
const fragmentHistory = createMarkdownFragmentHistoryStore();

function findScopedFragmentTarget(
  container: HTMLElement,
  normalizedId: string,
): HTMLElement | null {
  for (const element of container.querySelectorAll<HTMLElement>("[id]")) {
    if (renderedMarkdownFragmentId(element.id) === normalizedId) return element;
  }
  return null;
}

function findVisibleHeadingByOrdinal(row: HTMLElement, ordinalInPiece: number): HTMLElement | null {
  let seen = 0;
  for (const heading of row.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")) {
    if (heading.classList.contains("sr-only")) continue;
    if (seen === ordinalInPiece) return heading;
    seen += 1;
  }
  return null;
}

const TOC_OVERLAY_BREAKPOINT_PX = 560;
const TOC_ACTIVE_HEADING_OFFSET_PX = 36;

/**
 * The virtualized list mounts only some pieces, so a selection that holds all of it copies the
 * file's source in its place, keeping any selected text around it.
 */
function copyEnclosedMarkdown(event: ClipboardEvent, container: HTMLElement, markdown: string) {
  const list = container.firstElementChild;
  const { ownerDocument } = container;
  const selection = ownerDocument.getSelection();
  if (!list || !event.clipboardData || selection?.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  const listRange = ownerDocument.createRange();
  listRange.selectNode(list);
  type Point = readonly [Node, number];
  const listStart: Point = [listRange.startContainer, listRange.startOffset];
  const listEnd: Point = [listRange.endContainer, listRange.endOffset];
  const selectionStart: Point = [range.startContainer, range.startOffset];
  const selectionEnd: Point = [range.endContainer, range.endOffset];
  // A span whose end comes before its start collapses to no text.
  const span = (from: Point, to: Point) => {
    const part = ownerDocument.createRange();
    part.setStart(...from);
    part.setEnd(...to);
    return part;
  };
  const startsOutside = range.compareBoundaryPoints(Range.START_TO_START, listRange) <= 0;
  const endsOutside = range.compareBoundaryPoints(Range.END_TO_END, listRange) >= 0;
  // A page-wide Select All in Chromium can end in the last row's text instead of past the list,
  // so a side inside the list counts only if it leaves none of the list's text out. A selection
  // wholly inside the list is left to the rendered pieces.
  if (
    !(startsOutside || endsOutside) ||
    !range.intersectsNode(list) ||
    (!startsOutside && span(listStart, selectionStart).toString().trim()) ||
    (!endsOutside && span(selectionEnd, listEnd).toString().trim())
  ) {
    return;
  }
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  // Selection text keeps the page's line breaks between blocks; Range.toString drops them.
  const textOf = (part: Range) => {
    selection.removeAllRanges();
    selection.addRange(part);
    return selection.toString();
  };
  const text = [
    textOf(span(selectionStart, listStart)),
    markdown,
    textOf(span(listEnd, selectionEnd)),
  ]
    .filter((part) => part.trim())
    .join("\n");
  if (anchorNode && focusNode) {
    selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
  }
  event.preventDefault();
  // A rendered piece's own handler may already have written just its part.
  event.clipboardData.clearData();
  event.clipboardData.setData("text/plain", text);
}

// LegendList unmounts rows that leave its draw distance, which moves the start of a selection
// dragged past them. Keep the selected rows, and every row between them, mounted.
function useSelectedRowIndices(container: HTMLElement | null) {
  const [span, setSpan] = useState<readonly [number, number] | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange to track which rows a native selection covers
  useEffect(() => {
    if (!container) return;
    const { ownerDocument } = container;
    const update = () => {
      const selection = ownerDocument.getSelection();
      const range =
        selection && !selection.isCollapsed && selection.rangeCount > 0
          ? selection.getRangeAt(0)
          : null;
      let first = Infinity;
      let last = -Infinity;
      if (range?.intersectsNode(container)) {
        for (const row of container.querySelectorAll<HTMLElement>("[data-markdown-find-row]")) {
          if (!range.intersectsNode(row)) continue;
          const index = Number(row.dataset.markdownFindRow);
          first = Math.min(first, index);
          last = Math.max(last, index);
        }
      }
      setSpan((current) =>
        first > last
          ? null
          : current?.[0] === first && current[1] === last
            ? current
            : [first, last],
      );
    };
    ownerDocument.addEventListener("selectionchange", update);
    return () => {
      ownerDocument.removeEventListener("selectionchange", update);
      setSpan(null);
    };
  }, [container]);
  return span ? Array.from({ length: span[1] - span[0] + 1 }, (_, i) => span[0] + i) : undefined;
}

/** Renders a Markdown file's pieces in a virtualized list; task offsets are file offsets. */
export function ChunkedMarkdown(props: {
  /** The whole file, which copying all of it copies. */
  readonly text: string;
  readonly pieces: readonly MarkdownPiece[];
  /** Shows a spinner after the last piece while more of the file streams in. */
  readonly loading?: boolean;
  readonly cwd: string;
  readonly relativePath: string;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  /** Host header slot for the table-of-contents toggle button. */
  readonly actionsTarget?: HTMLElement | null | undefined;
  /** Persist the user's open/closed TOC preference across files (false in modal dialogs). */
  readonly persistTocState?: boolean;
  readonly onTaskListChange?:
    | ((input: { readonly markerOffset: number; readonly checked: boolean }) => void)
    | undefined;
}) {
  const { text, pieces } = props;
  const gt = useGT();
  const view = useOwnerWindow();
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const selectedRows = useSelectedRowIndices(container);
  const listRef = useRef<LegendListRef | null>(null);
  const navigationIdRef = useRef(0);
  const tocEntries = extractMarkdownToc(pieces);
  const [tocOpen, setTocOpen] = useMarkdownTocOpen(props.persistTocState === true);
  const showToc = tocOpen && tocEntries.length > 0;
  const [activeTocState, setActiveTocState] = useState<{
    readonly positionKey: string;
    readonly key: string | null;
  }>({ positionKey: "", key: null });
  const tocScrollFrameRef = useRef<number | null>(null);
  const configAtom = serverEnvironment.configValueAtom(props.threadRef.environmentId);
  const homeDirectory = useAtomValue(configAtom, (config) => config?.homeDirectory);
  const windowsDrivePaths = useAtomValue(
    configAtom,
    (config) => config?.environment.capabilities.windowsDrivePaths,
  );
  const positionKey = previewPositionKey(
    props.threadRef.environmentId,
    props.threadRef.threadId,
    props.cwd,
    props.relativePath,
  );
  const [historyState, setHistoryState] = useState(() => ({
    positionKey,
    depth: fragmentHistory.count(positionKey),
  }));
  if (historyState.positionKey !== positionKey) {
    setHistoryState({
      positionKey,
      depth: fragmentHistory.count(positionKey),
    });
  }
  const backCount =
    historyState.positionKey === positionKey
      ? historyState.depth
      : fragmentHistory.count(positionKey);
  const activeTocKey =
    activeTocState.positionKey === positionKey &&
    tocEntries.some((entry) => entry.key === activeTocState.key)
      ? activeTocState.key
      : (tocEntries[0]?.key ?? null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels any pending active-heading measurement frame on unmount or when TOC closes
  useEffect(() => {
    return () => {
      if (tocScrollFrameRef.current !== null) {
        view.cancelAnimationFrame(tocScrollFrameRef.current);
        tocScrollFrameRef.current = null;
      }
    };
  }, [showToc, positionKey, view]);

  const updateActiveTocHeading = useEffectEvent(() => {
    if (!showToc || tocEntries.length === 0) return;
    const listContainer = containerRef.current;
    const listState = listRef.current?.getState();
    if (!listContainer || !listState) return;
    const threshold = listContainer.getBoundingClientRect().top + TOC_ACTIVE_HEADING_OFFSET_PX;
    let currentKey: string | null = null;
    for (const entry of tocEntries) {
      if (entry.pieceIndex < listState.start) {
        currentKey = entry.key;
        continue;
      }
      const row = listContainer.querySelector<HTMLElement>(
        `[data-markdown-find-row="${entry.pieceIndex}"]`,
      );
      if (!row) {
        if (entry.pieceIndex <= listState.start) currentKey = entry.key;
        break;
      }
      const element = entry.id
        ? findScopedFragmentTarget(row, entry.id)
        : findVisibleHeadingByOrdinal(row, entry.ordinalInPiece);
      if (!element) continue;
      if (element.getBoundingClientRect().top <= threshold) {
        currentKey = entry.key;
      } else {
        break;
      }
    }
    const resolved = currentKey ?? tocEntries[0]?.key ?? null;
    setActiveTocState((current) =>
      current.positionKey === positionKey && current.key === resolved
        ? current
        : { positionKey, key: resolved },
    );
  });

  const scheduleActiveTocUpdate = () => {
    if (!showToc || tocScrollFrameRef.current !== null) return;
    tocScrollFrameRef.current = view.requestAnimationFrame(() => {
      tocScrollFrameRef.current = null;
      updateActiveTocHeading();
    });
  };

  const focusScroller = () => {
    const node = listRef.current?.getScrollableNode() ?? null;
    if (isHTMLElementOfAnyWindow(node) && node.isConnected) {
      node.focus({ preventScroll: true });
    }
  };

  const handleJumpBack = () => {
    const { position, remaining } = fragmentHistory.pop(positionKey);
    setHistoryState({ positionKey, depth: remaining });
    if (!position) return;

    navigationIdRef.current += 1;
    const target = clampMarkdownScrollPosition(position, pieces.length);
    savedPositions.set(positionKey, target);
    void listRef.current?.scrollToIndex({
      index: target.index,
      viewPosition: 0,
      viewOffset: target.viewOffset,
      animated: false,
    });
    // Keep keyboard focus inside the preview if the floating Back button unmounts at depth 0.
    if (remaining === 0) {
      focusScroller();
    }
  };

  const jumpBackFromShortcut = useEffectEvent(handleJumpBack);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Alt+ArrowLeft on the owner window while this preview has fragment jump history
  useEffect(() => {
    if (backCount === 0) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.key !== "ArrowLeft" ||
        !event.altKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey
      ) {
        return;
      }
      const surface = surfaceRef.current;
      if (!surface || surface.getClientRects().length === 0) return;
      const doc = view.document;
      if (isEditableFocused(event.target) || isTerminalFocused(doc)) return;
      const focused = doc.activeElement;
      const host = surface.closest('[role="dialog"], [data-preview-panel-mode]');
      const inPreview = host
        ? host.contains(focused) && focused?.closest("[data-file-browser-panel]") == null
        : surface.contains(focused);
      if (!inPreview) return;
      event.preventDefault();
      event.stopPropagation();
      jumpBackFromShortcut();
    };
    view.addEventListener("keydown", onKeyDown, true);
    return () => view.removeEventListener("keydown", onKeyDown, true);
  }, [backCount, view]);

  const saved = savedPositions.get(positionKey);
  // The list applies its initial index once, so wait for the saved piece to stream in.
  const awaitingSaved = props.loading && saved !== undefined && saved.index >= pieces.length;
  const spinner = (
    <div className="flex justify-center py-4">
      <Spinner size="md" tone="muted" />
    </div>
  );
  if (awaitingSaved) return spinner;

  // Mirrors what renderItem shows for the piece; links resolve as FileMarkdownPreview's do.
  const linkBase: MarkdownLinkBase = {
    cwd: props.cwd,
    dir: fileMarkdownBaseDir(props.cwd, props.relativePath),
    homeDirectory,
    windowsDrivePaths,
  };
  const findText = (row: number) => {
    const piece = pieces[row];
    if (!piece) return "";
    if (piece.plainText !== undefined) return piece.plainText;
    let shown = findTextByTree.get(piece.tree);
    if (shown === undefined) {
      shown = renderedMarkdownText(piece.tree, linkBase);
      findTextByTree.set(piece.tree, shown);
    }
    return shown;
  };

  const navigateToDestination = (destination: {
    readonly index: number;
    readonly id: string;
    readonly ordinalInPiece?: number;
  }) => {
    const activeList = listRef.current;
    if (activeList) {
      const scrollNode = activeList.getScrollableNode() ?? null;
      const observedScrollTop = isHTMLElementOfAnyWindow(scrollNode)
        ? scrollNode.scrollTop
        : undefined;
      const origin = captureMarkdownScrollPosition(
        activeList.getState(),
        pieces.length,
        observedScrollTop,
      );
      if (origin !== null) {
        const depth = fragmentHistory.push(positionKey, origin);
        setHistoryState({ positionKey, depth });
      }
    }

    const navId = ++navigationIdRef.current;
    const { index, id, ordinalInPiece } = destination;
    const findMounted = () => {
      const row = containerRef.current?.querySelector<HTMLElement>(
        `[data-markdown-find-row="${index}"]`,
      );
      if (!row) return null;
      if (id) return findScopedFragmentTarget(row, id);
      return ordinalInPiece !== undefined ? findVisibleHeadingByOrdinal(row, ordinalInPiece) : null;
    };
    const mounted = findMounted();
    if (mounted) {
      mounted.scrollIntoView({ block: "start" });
      focusScroller();
      return;
    }
    void activeList?.scrollToIndex({ index, viewPosition: 0, animated: false }).then(() => {
      if (navigationIdRef.current !== navId || listRef.current !== activeList) return;
      findMounted()?.scrollIntoView({ block: "start" });
      focusScroller();
    });
  };

  const handleFragmentClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest<HTMLAnchorElement>('a[href^="#"]');
    if (!anchor) return;
    const href = anchor.getAttribute("href");
    if (!href) return;
    const destination = findMarkdownFragment(pieces, href);
    if (destination === null) return;

    event.preventDefault();
    event.stopPropagation();
    navigateToDestination(destination);
  };

  const handleTocSelect = (entry: MarkdownTocEntry) => {
    setActiveTocState({ positionKey, key: entry.key });
    navigateToDestination({
      index: entry.pieceIndex,
      id: entry.id,
      ordinalInPiece: entry.ordinalInPiece,
    });
    const surfaceWidth = surfaceRef.current?.clientWidth ?? 0;
    if (surfaceWidth > 0 && surfaceWidth < TOC_OVERLAY_BREAKPOINT_PX) {
      setTocOpen(false);
    }
  };

  const list = (
    <div
      ref={(node) => {
        containerRef.current = node;
        setContainer(node);
        if (!node) return;
        // Native Select All selects the whole page, so the copy event fires outside the preview.
        const { ownerDocument } = node;
        const copyWholeFile = (event: ClipboardEvent) => copyEnclosedMarkdown(event, node, text);
        ownerDocument.addEventListener("copy", copyWholeFile);
        return () => ownerDocument.removeEventListener("copy", copyWholeFile);
      }}
      className="flex min-h-0 flex-1 flex-col"
      onClickCapture={handleFragmentClickCapture}
      onKeyDown={selectRenderedContentOnSelectAll}
    >
      <LegendList<MarkdownPiece>
        // The panel keeps this mounted across threads; the initial index only applies on mount.
        key={positionKey}
        ref={listRef}
        data={pieces}
        {...(saved && {
          initialScrollIndex: {
            index: Math.min(saved.index, Math.max(pieces.length - 1, 0)),
            viewOffset: saved.viewOffset,
          },
        })}
        onScroll={() => {
          const list = listRef.current?.getState();
          if (!list) return;
          savedPositions.set(positionKey, {
            index: list.start,
            viewOffset: list.positionAtIndex(list.start) - list.scroll,
          });
          scheduleActiveTocUpdate();
        }}
        // Rows re-render only when this changes; a new workspace revision re-mints their images.
        extraData={props.workspaceMutationId}
        {...(selectedRows && { alwaysRender: { indices: selectedRows } })}
        keyExtractor={(_piece, index) => String(index)}
        estimatedItemSize={
          ((countLineBreaks(text) + 1) / Math.max(pieces.length, 1)) * ESTIMATED_LINE_PX
        }
        drawDistance={800}
        recycleItems={false}
        // Keyboard scrolling only moves the focused element, and clicks keep Select All inside
        // the preview; F6 and opening the file (from the tree too) land here.
        tabIndex={-1}
        aria-keyshortcuts="Space Shift+Space"
        data-workspace-focus-default
        data-file-content-focus
        className="h-full scrollbar-gutter-both outline-none"
        contentContainerClassName="py-5"
        ListFooterComponent={props.loading ? spinner : null}
        renderItem={({ item, index }) => (
          <div className="pb-5" data-markdown-find-row={index}>
            {item.plainText === undefined ? (
              <FileMarkdownPreview
                piece={item}
                cwd={props.cwd}
                relativePath={props.relativePath}
                threadRef={props.threadRef}
                workspaceMutationId={props.workspaceMutationId}
                onTaskListChange={props.onTaskListChange}
              />
            ) : (
              <pre className="mx-auto max-w-4xl overflow-x-auto px-6 font-mono text-xs whitespace-pre">
                {item.plainText}
              </pre>
            )}
          </div>
        )}
      />
    </div>
  );

  const backShortcutLabel = isMacPlatform(navigator.platform) ? "⌥←" : "Alt+←";
  const backButtonLabel = gt`Back to previous position`;
  const tocToggle = (
    <MarkdownTocToggleAction
      open={tocOpen}
      hasHeadings={tocEntries.length > 0}
      onToggle={() => setTocOpen((current) => !current)}
    />
  );

  return (
    <RenderedMarkdownFind
      fileKey={positionKey}
      content={pieces}
      rowCount={pieces.length}
      rowText={findText}
      loading={props.loading === true}
      showRow={(row) =>
        listRef.current?.scrollToIndex({ index: row, viewPosition: 0, animated: false })
      }
    >
      {props.actionsTarget ? createPortal(tocToggle, props.actionsTarget) : null}
      <div ref={surfaceRef} className="@container relative flex min-h-0 flex-1 overflow-hidden">
        {showToc ? (
          <MarkdownTocPane
            entries={tocEntries}
            activeKey={activeTocKey}
            onSelect={handleTocSelect}
            onClose={() => {
              setTocOpen(false);
              focusScroller();
            }}
          />
        ) : null}
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {list}
          {backCount > 0 ? (
            <div className="pointer-events-none absolute end-5 bottom-4 z-10 select-none">
              <SharedTooltipTrigger
                label={`${backButtonLabel} (${backShortcutLabel})`}
                side="top"
                render={
                  <Button
                    variant="glass"
                    size="sm-pill"
                    className="pointer-events-auto gap-1.5 text-xs"
                    aria-label={backButtonLabel}
                    aria-keyshortcuts="Alt+ArrowLeft"
                    data-markdown-fragment-back
                    onClick={handleJumpBack}
                  >
                    <ArrowLeftIcon className="size-3.5" />
                    <span>{gt`Back`}</span>
                    {backCount > 1 ? (
                      <span className="text-muted-foreground tabular-nums">({backCount})</span>
                    ) : null}
                  </Button>
                }
              />
            </div>
          ) : null}
        </div>
      </div>
    </RenderedMarkdownFind>
  );
}

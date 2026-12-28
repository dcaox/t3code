import {
  type FilePreviewFindState,
  filePreviewFindClearMessage,
  filePreviewFindMessage,
  filePreviewFindStepMessage,
} from "@t3tools/shared/htmlRender";
import { useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, XIcon } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { formatThreadFindCount } from "~/components/chat/threadFind";
import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { isHTMLElementOfAnyWindow, useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { registerCommands } from "~/shortcuts/dispatcher";
import {
  applyHtmlFindResult,
  beginHtmlFindStep,
  closeHtmlFind,
  INITIAL_HTML_DOCUMENT_FIND_STATE,
  openHtmlFind,
  resyncHtmlFindOnLoad,
  setHtmlFindQuery,
  timeoutHtmlFind,
} from "./htmlDocumentFind.logic";

const FIND_RESPONSE_TIMEOUT_MS = 1_000;

export interface HtmlDocumentFindController {
  readonly open: boolean;
  readonly query: string;
  readonly total: number;
  readonly activeIndex: number;
  readonly truncated: boolean;
  readonly unavailable: boolean;
  readonly pending: boolean;
  readonly openFind: () => void;
  readonly closeFind: () => void;
  readonly toggleFind: () => void;
  readonly handleFindState: (result: FilePreviewFindState) => void;
  readonly handleFrameLoad: (targetWindow: Window | null) => void;
  readonly handleSurfaceKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  readonly renderFindBar: () => React.ReactNode;
}

function isHtmlPreviewFocused(surface: HTMLElement, view: Window): boolean {
  if (surface.getClientRects().length === 0 || surface.closest("[inert]") !== null) return false;
  const focused = view.document.activeElement;
  if (surface.contains(focused)) return true;
  const keptHost = surface.closest<HTMLElement>("[data-kept-html-preview-host]");
  if (keptHost) {
    if (keptHost.getAttribute("data-kept-html-preview-active") !== "true") return false;
    if (keptHost.contains(focused)) return true;
    const key = keptHost.getAttribute("data-kept-html-preview-host");
    if (!key) return false;
    const slot = view.document.querySelector(
      `[data-kept-html-preview-slot="${CSS.escape(key)}"][data-kept-html-preview-visible]`,
    );
    const slotHost = slot?.closest(
      '[role="dialog"], [data-preview-panel-mode], [data-slot="sheet-popup"]',
    );
    return (
      slotHost?.contains(focused) === true && focused?.closest("[data-file-browser-panel]") == null
    );
  }
  const host = surface.closest('[role="dialog"], [data-preview-panel-mode]');
  return host?.contains(focused) === true && focused?.closest("[data-file-browser-panel]") == null;
}

export function useHtmlDocumentFind(options: {
  readonly enabled: boolean;
  readonly surface: HTMLDivElement | null;
  readonly getTargetFrame: () => HTMLIFrameElement | null;
  readonly postToFrame: (targetWindow: Window, message: unknown) => void;
  readonly findToggleRequestId?: number | undefined;
}): HtmlDocumentFindController {
  const { enabled, surface } = options;
  const gt = useGT();
  const view = useOwnerWindow();
  const [state, setState] = useState(INITIAL_HTML_DOCUMENT_FIND_STATE);
  const stateRef = useRef(state);
  stateRef.current = state;
  const findBarRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<Element | null>(null);
  const handledToggleIdRef = useRef(options.findToggleRequestId ?? 0);

  const postToActiveFrame = useEffectEvent((message: unknown) => {
    const target = options.getTargetFrame()?.contentWindow ?? null;
    if (target) options.postToFrame(target, message);
  });

  const postToWindow = useEffectEvent((targetWindow: Window | null, message: unknown) => {
    if (targetWindow) options.postToFrame(targetWindow, message);
  });

  const openFind = useEffectEvent(() => {
    if (!enabled) return;
    const wasOpen = stateRef.current.open;
    const focused = view.document.activeElement;
    if (!findBarRef.current?.contains(focused)) {
      previousFocusRef.current = focused;
    }
    const next = openHtmlFind(stateRef.current);
    stateRef.current = next;
    setState(next);
    if (!wasOpen) {
      postToActiveFrame(filePreviewFindMessage(next.query, next.requestId));
    }
  });

  const closeFind = useEffectEvent(() => {
    const wasOpen = stateRef.current.open;
    setState((current) => {
      const next = closeHtmlFind(current);
      stateRef.current = next;
      return next;
    });
    if (wasOpen) {
      postToActiveFrame(filePreviewFindClearMessage());
      const previous = previousFocusRef.current;
      previousFocusRef.current = null;
      const fallbackFrame = options.getTargetFrame();
      const target =
        isHTMLElementOfAnyWindow(previous) && previous.isConnected ? previous : fallbackFrame;
      target?.focus({ preventScroll: true });
    }
  });

  const toggleFind = useEffectEvent(() => {
    if (!enabled) return;
    if (stateRef.current.open) {
      closeFind();
    } else {
      openFind();
    }
  });

  const handleQueryChange = (nextQuery: string) => {
    const next = setHtmlFindQuery(stateRef.current, nextQuery);
    stateRef.current = next;
    setState(next);
    if (nextQuery.length === 0) {
      postToActiveFrame(filePreviewFindClearMessage());
    } else {
      postToActiveFrame(filePreviewFindMessage(nextQuery, next.requestId));
    }
  };

  const step = (direction: 1 | -1) => {
    const next = beginHtmlFindStep(stateRef.current);
    if (!next) return;
    stateRef.current = next;
    setState(next);
    postToActiveFrame(filePreviewFindStepMessage(direction, next.requestId));
  };

  const handleFindState = useEffectEvent((result: FilePreviewFindState) => {
    setState((current) => {
      const next = applyHtmlFindResult(current, result);
      stateRef.current = next;
      return next;
    });
  });

  const handleFrameLoad = useEffectEvent((targetWindow: Window | null) => {
    if (!enabled || !targetWindow) return;
    const next = resyncHtmlFindOnLoad(stateRef.current);
    if (!next) return;
    stateRef.current = next;
    setState(next);
    postToWindow(targetWindow, filePreviewFindMessage(next.query, next.requestId));
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- responds to explicit header Find button clicks across portals and kept HTML preview hosts
  useEffect(() => {
    const nextId = options.findToggleRequestId ?? 0;
    if (!enabled || nextId === 0 || nextId === handledToggleIdRef.current) return;
    handledToggleIdRef.current = nextId;
    toggleFind();
  }, [enabled, options.findToggleRequestId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses and selects the Find input when opened or re-triggered by shortcut
  useLayoutEffect(() => {
    if (!enabled || !state.open) return;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [enabled, state.open, state.focusId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending indicator if an uninstrumented or oversized iframe never responds
  useEffect(() => {
    if (!enabled || !state.open || !state.pending) return;
    const pendingRequestId = state.requestId;
    const timer = view.setTimeout(() => {
      setState((current) => {
        const next = timeoutHtmlFind(current, pendingRequestId);
        stateRef.current = next;
        return next;
      });
    }, FIND_RESPONSE_TIMEOUT_MS);
    return () => view.clearTimeout(timer);
  }, [enabled, state.open, state.pending, state.requestId, view]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers preview.find for this HTML preview surface while mounted
  useEffect(() => {
    if (!enabled || !surface) return;
    return registerCommands(
      {
        "preview.find": (event) => {
          if (!isHtmlPreviewFocused(surface, view)) return false;
          event.preventDefault();
          event.stopPropagation();
          openFind();
        },
      },
      {
        view,
        capture: true,
        context: () => ({ previewFocus: true }),
        when: () => isHtmlPreviewFocused(surface, view),
      },
    );
  }, [enabled, surface, view]);

  const handleSurfaceKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!enabled || !state.open || event.key !== "Escape" || event.defaultPrevented) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (!event.target || !event.currentTarget.contains(event.target as Node)) return;
    event.preventDefault();
    event.stopPropagation();
    closeFind();
  };

  const renderFindBar = () => {
    if (!enabled || !state.open) return null;
    const label = gt`Find in file`;
    const cannotStep = state.pending || state.unavailable || state.total === 0;
    const displayIndex = state.activeIndex < 0 ? 0 : state.activeIndex;
    const statusText = state.pending
      ? gt`Searching…`
      : state.unavailable
        ? gt`Find unavailable`
        : state.truncated
          ? `${formatThreadFindCount(displayIndex, state.total)}+`
          : formatThreadFindCount(displayIndex, state.total);
    return (
      <div
        ref={findBarRef}
        data-search-panel=""
        data-html-find-bar=""
        className="flex shrink-0 justify-end border-b border-border/60 bg-background px-3 py-1.5"
      >
        <InputGroup
          variant="popover"
          size="lg"
          role="search"
          aria-label={label}
          className="w-full max-w-80"
        >
          <InputGroupInput
            ref={inputRef}
            size="sm"
            type="text"
            role="searchbox"
            aria-label={label}
            placeholder={label}
            maxLength={200}
            spellCheck={false}
            autoComplete="off"
            value={state.query}
            onChange={(event) => handleQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) {
                return;
              }
              event.preventDefault();
              event.stopPropagation();
              if (!cannotStep) step(event.shiftKey ? -1 : 1);
            }}
          />
          <InputGroupAddon align="inline-end" inset="pill">
            {state.query ? (
              <span
                role="status"
                data-find-unavailable={state.unavailable ? "" : undefined}
                className={cn(
                  "min-w-10 text-center text-xs tabular-nums",
                  cannotStep && !state.pending ? "text-destructive" : "text-muted-foreground",
                )}
              >
                {statusText}
              </span>
            ) : null}
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Previous match`}
              disabled={cannotStep}
              onClick={() => step(-1)}
            >
              <ChevronUpIcon />
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Next match`}
              disabled={cannotStep}
              onClick={() => step(1)}
            >
              <ChevronDownIcon />
            </Button>
            <Button size="icon-xs" variant="ghost" aria-label={gt`Close find`} onClick={closeFind}>
              <XIcon />
            </Button>
          </InputGroupAddon>
        </InputGroup>
      </div>
    );
  };

  return {
    open: state.open,
    query: state.query,
    total: state.total,
    activeIndex: state.activeIndex,
    truncated: state.truncated,
    unavailable: state.unavailable,
    pending: state.pending,
    openFind,
    closeFind,
    toggleFind,
    handleFindState,
    handleFrameLoad,
    handleSurfaceKeyDown,
    renderFindBar,
  };
}

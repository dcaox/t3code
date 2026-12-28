import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { ListTreeIcon, XIcon } from "lucide-react";
import { type KeyboardEvent, useState } from "react";

import { Button } from "~/components/ui/button";
import { getLocalStorageItem, setLocalStorageItem } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import { FileSurfaceAction } from "./fileSurfaceChrome";
import { type MarkdownTocEntry, minMarkdownTocLevel } from "./markdownToc.logic";

export const MARKDOWN_TOC_STORAGE_KEY = "t3code.markdownTocOpen";

function initialMarkdownTocOpen(persist: boolean): boolean {
  if (!persist) return false;
  try {
    return getLocalStorageItem(MARKDOWN_TOC_STORAGE_KEY, Schema.Boolean) ?? false;
  } catch (error) {
    console.error(error);
    return false;
  }
}

export function useMarkdownTocOpen(persist: boolean) {
  const [open, setOpenState] = useState(() => initialMarkdownTocOpen(persist));
  const setOpen = (next: boolean | ((current: boolean) => boolean)) => {
    setOpenState((current) => {
      const resolved = typeof next === "function" ? next(current) : next;
      if (persist) {
        try {
          setLocalStorageItem(MARKDOWN_TOC_STORAGE_KEY, resolved, Schema.Boolean);
        } catch (error) {
          console.error(error);
        }
      }
      return resolved;
    });
  };
  return [open, setOpen] as const;
}

export function MarkdownTocToggleAction(props: {
  readonly open: boolean;
  readonly hasHeadings: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const label = !props.hasHeadings
    ? gt`No headings in document`
    : props.open
      ? gt`Hide table of contents`
      : gt`Show table of contents`;

  return (
    <FileSurfaceAction
      label={label}
      pressed={props.hasHeadings && props.open}
      disabled={!props.hasHeadings}
      onPress={props.onToggle}
    >
      <ListTreeIcon className="size-3.5" />
    </FileSurfaceAction>
  );
}

/**
 * Collapsible Markdown outline sidebar. Uses a docked overlay on narrow preview surfaces so the
 * document text stays legible, and an in-flow side column on wider surfaces that immediately
 * releases full reading width when closed.
 */
export function MarkdownTocPane(props: {
  readonly entries: readonly MarkdownTocEntry[];
  readonly activeKey: string | null;
  readonly onSelect: (entry: MarkdownTocEntry) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const minLevel = minMarkdownTocLevel(props.entries);

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    props.onClose();
  };

  return (
    <aside
      aria-label={gt`Table of contents`}
      data-markdown-toc=""
      onKeyDown={handleKeyDown}
      className="absolute inset-y-0 start-0 z-20 flex min-h-0 w-60 max-w-[85%] shrink-0 flex-col border-e border-border/60 bg-background shadow-lg @[560px]:static @[560px]:z-auto @[560px]:w-56 @[560px]:max-w-none @[560px]:shadow-none"
    >
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3">
        <span className="truncate text-2xs font-medium tracking-wide text-muted-foreground uppercase">
          {gt`Contents`}
        </span>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Close table of contents`}
          onClick={props.onClose}
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>
      <nav aria-label={gt`Table of contents`} className="min-h-0 flex-1 overflow-y-auto p-2">
        <ul className="flex flex-col gap-0.5">
          {props.entries.map((entry) => {
            const depth = Math.max(0, entry.level - minLevel);
            const active = entry.key === props.activeKey;
            return (
              <li key={entry.key}>
                <button
                  type="button"
                  title={entry.text}
                  aria-current={active ? "location" : undefined}
                  data-markdown-toc-item={entry.id || entry.key}
                  style={{ paddingInlineStart: `${depth * 12 + 8}px` }}
                  className={cn(
                    "block w-full truncate rounded-md pe-2 py-1 text-start text-xs leading-snug transition-colors",
                    "hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    active
                      ? "bg-accent text-foreground font-medium"
                      : depth === 0
                        ? "text-foreground/90 font-medium"
                        : "text-muted-foreground",
                  )}
                  onClick={() => props.onSelect(entry)}
                >
                  {entry.text}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>
    </aside>
  );
}

import type { Element, Nodes, Root } from "hast";

import { headingText, renderedMarkdownFragmentId } from "~/components/chat/markdownFragments";

export interface MarkdownHeading {
  /** Heading depth 1..6 (`h1`..`h6`). */
  readonly level: number;
  /** Normalized display label for the heading. */
  readonly text: string;
  /** Rendered fragment id (without the `user-content-` sanitizer prefix), or `""` if none. */
  readonly id: string;
  /** 0-based ordinal among visible headings inside its piece, used as fallback when `id` is empty. */
  readonly ordinalInPiece: number;
}

export interface MarkdownTocEntry extends MarkdownHeading {
  /** Piece index in `ChunkedMarkdown`'s virtualized list. */
  readonly pieceIndex: number;
  /** Stable React key unique within the document. */
  readonly key: string;
}

const HEADING_TAG = /^h([1-6])$/;

function isScreenReaderOnly(node: Element): boolean {
  const className = node.properties.className;
  return Array.isArray(className) && className.includes("sr-only");
}

function normalizeHeadingLabel(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/**
 * Extracts visible headings from a sanitized HAST tree in document order.
 * Skips `.sr-only` headings (such as GFM's hidden Footnotes label) and empty headings.
 */
export function extractHastHeadings(tree: Root): readonly MarkdownHeading[] {
  const headings: MarkdownHeading[] = [];
  const visit = (node: Nodes) => {
    if (node.type === "root") {
      for (const child of node.children) visit(child);
      return;
    }
    if (node.type !== "element") return;
    if (isScreenReaderOnly(node)) return;
    const match = HEADING_TAG.exec(node.tagName);
    if (match) {
      const text = normalizeHeadingLabel(headingText(node));
      if (text.length > 0) {
        const rawId = node.properties.id;
        headings.push({
          level: Number(match[1]),
          text,
          id: typeof rawId === "string" ? renderedMarkdownFragmentId(rawId) : "",
          ordinalInPiece: headings.length,
        });
      }
      return;
    }
    for (const child of node.children) visit(child);
  };
  visit(tree);
  return headings;
}

/** Re-indexes piece-relative ordinals across concatenated block heading lists. */
export function withPieceHeadingOrdinals(
  headings: readonly MarkdownHeading[],
): readonly MarkdownHeading[] {
  if (headings.length === 0) return headings;
  return headings.map((heading, index) =>
    heading.ordinalInPiece === index ? heading : { ...heading, ordinalInPiece: index },
  );
}

/** Builds the document-wide TOC entries across all rendered Markdown pieces. */
export function extractMarkdownToc(
  pieces: readonly {
    readonly plainText: string | undefined;
    readonly headings: readonly MarkdownHeading[];
  }[],
): readonly MarkdownTocEntry[] {
  const entries: MarkdownTocEntry[] = [];
  for (let pieceIndex = 0; pieceIndex < pieces.length; pieceIndex += 1) {
    const piece = pieces[pieceIndex]!;
    if (piece.plainText !== undefined) continue;
    for (const heading of piece.headings) {
      entries.push({
        ...heading,
        pieceIndex,
        key: `${pieceIndex}:${heading.ordinalInPiece}:${heading.id}`,
      });
    }
  }
  return entries;
}

/** Returns the shallowest heading level in `entries` (1..6), used to normalize TOC indentation. */
export function minMarkdownTocLevel(entries: readonly MarkdownTocEntry[]): number {
  let min = 6;
  for (const entry of entries) {
    if (entry.level < min) min = entry.level;
  }
  return min;
}

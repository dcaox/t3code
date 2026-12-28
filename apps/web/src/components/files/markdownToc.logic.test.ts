import { describe, expect, it } from "vite-plus/test";

import { findMarkdownFragment, markdownPieces } from "./markdownPieces";
import { extractMarkdownToc, minMarkdownTocLevel } from "./markdownToc.logic";

const filler = `${"Paragraph filler text for chunk splitting. ".repeat(300)}\n\n`;

describe("extractMarkdownToc", () => {
  it("extracts headings across virtualized pieces with Chinese, duplicate, and formatted slugs matching findMarkdownFragment", () => {
    const markdown = [
      "---",
      "title: Design",
      "# not-a-heading-in-frontmatter",
      "---",
      "",
      "# 架构总览",
      "",
      "Intro paragraph[^1].",
      "",
      "```markdown",
      "# Heading Inside Code Fence",
      "```",
      "",
      "## Setup",
      "",
      filler,
      "### Using `foo` & **bar** with $O(n)$",
      "",
      filler,
      "## Setup",
      "",
      "## 1.2 核心模块 (Core)",
      "",
      "[^1]: Footnote body whose sr-only heading must be skipped.",
    ].join("\n");

    const pieces = markdownPieces(markdown, true);
    expect(pieces.length).toBeGreaterThan(2);

    const toc = extractMarkdownToc(pieces);
    expect(toc.map((entry) => ({ level: entry.level, text: entry.text, id: entry.id }))).toEqual([
      { level: 1, text: "架构总览", id: "架构总览" },
      { level: 2, text: "Setup", id: "setup" },
      { level: 3, text: "Using foo & bar with O(n)", id: "using-foo--bar-with-on" },
      { level: 2, text: "Setup", id: "setup-1" },
      { level: 2, text: "1.2 核心模块 (Core)", id: "12-核心模块-core" },
    ]);

    // Every TOC entry with an id resolves to the exact same piece via findMarkdownFragment.
    for (const entry of toc) {
      expect(findMarkdownFragment(pieces, `#${entry.id}`)).toEqual({
        index: entry.pieceIndex,
        id: entry.id,
      });
    }
    expect(minMarkdownTocLevel(toc)).toBe(1);
  });

  it("handles author-written HTML heading ids, emoji-only headings, and nested wrapper splits", () => {
    const markdown = [
      '<div align="center">',
      "",
      '<h2 id="custom-anchor">Custom Anchor</h2>',
      "",
      filler,
      "## 🎉",
      "",
      "### Details",
      "",
      "</div>",
    ].join("\n");

    const pieces = markdownPieces(markdown, false);
    const toc = extractMarkdownToc(pieces);
    expect(toc.map((entry) => ({ level: entry.level, text: entry.text, id: entry.id }))).toEqual([
      { level: 2, text: "Custom Anchor", id: "custom-anchor" },
      { level: 2, text: "🎉", id: "" },
      { level: 3, text: "Details", id: "details" },
    ]);
    expect(minMarkdownTocLevel(toc)).toBe(2);
    expect(findMarkdownFragment(pieces, "#custom-anchor")?.index).toBe(toc[0]!.pieceIndex);
    expect(findMarkdownFragment(pieces, "#details")?.index).toBe(toc[2]!.pieceIndex);
  });

  it("returns an empty list when the document has no headings", () => {
    const pieces = markdownPieces("Plain text only.\n\n- item 1\n- item 2\n", false);
    expect(extractMarkdownToc(pieces)).toEqual([]);
    expect(minMarkdownTocLevel([])).toBe(6);
  });
});

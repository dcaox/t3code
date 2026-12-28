import { describe, expect, it } from "vite-plus/test";

import {
  FILE_PREVIEW_FIND_SCRIPT,
  FILE_PREVIEW_SCROLL_SCRIPT,
  filePreviewFindClearMessage,
  filePreviewFindMessage,
  filePreviewFindStepMessage,
  HTML_RENDER_FIND_SCRIPT,
  htmlRenderFrameHeight,
  htmlRenderFitHeight,
  injectHtmlRenderBootstrap,
  readFilePreviewFindState,
  readHtmlRenderImageRequest,
  readHtmlRenderLinkRequest,
} from "./htmlRender.ts";
import { htmlRenderFromToolItem } from "./toolOutput.ts";

const reference = { attachmentId: "thread-abc-123.html", title: "Chart", height: 420 };

describe("htmlRenderFrameHeight", () => {
  const responsive = {
    attachmentId: "a",
    title: "Report",
    height: 600,
    heights: [
      [728, 350],
      [1000, 700],
      [1144, 250],
    ],
  } as const;

  it("preserves tall measurements through tool output while keeping scrolling frames capped", () => {
    const render = htmlRenderFromToolItem({
      toolName: "html_render",
      output: {
        htmlRender: {
          ...reference,
          height: 2000,
          heights: [
            [430, 7212],
            [520, 6156],
            [640, 5100],
            [728, 4572],
          ],
        },
      },
    })!;
    expect(htmlRenderFitHeight(render, 488)).toBe(6156);
    expect(htmlRenderFitHeight(render, 644)).toBe(5100);
    expect(htmlRenderFitHeight(render, 644, 5320)).toBe(5320);
    expect(htmlRenderFrameHeight(render, 488)).toBe(2000);
  });

  it("uses the last measured height at and above the widest sampled width", () => {
    expect(
      [1143, 1144, 1145, 1300].map((width) => htmlRenderFrameHeight(responsive, width)),
    ).toEqual([700, 250, 250, 250]);
  });
});

describe("injectHtmlRenderBootstrap", () => {
  it("puts the theme ahead of the page's own head content", () => {
    const html =
      "<!doctype html><html><head><style>:root{--background:red}</style></head><body>x</body></html>";
    const injected = injectHtmlRenderBootstrap(html);
    const themeAt = injected.indexOf('<style id="t3-theme">');
    expect(themeAt).toBeGreaterThan(injected.indexOf("<head>"));
    expect(themeAt).toBeLessThan(injected.indexOf(":root{--background:red}"));
    expect(injected).toContain('<meta charset="utf-8">');
    expect(injected).toContain('name="viewport"');
  });

  it("wraps fragments without a head and keeps existing meta tags", () => {
    const fragment =
      '<meta charset="utf-8"><meta data-if="a<b" name="viewport" content="width=device-width"><p>hi</p>';
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.match(/charset/g)).toHaveLength(1);
    expect(injected.match(/name="viewport"/g)).toHaveLength(1);
    expect(injected.endsWith("<p>hi</p>")).toBe(true);
  });

  it.each(["<!-->", "<!--->", "<!-- x --!>"])(
    "finds the head and viewport after the comment %s",
    (comment) => {
      const html = `${comment}<html><head><meta name="viewport" content="width=1"></head><body><!-- --></body></html>`;
      const injected = injectHtmlRenderBootstrap(html);
      expect(injected.indexOf('<meta charset="utf-8">')).toBe(
        html.indexOf("<head>") + "<head>".length,
      );
      expect(injected.match(/name="viewport"/g)).toHaveLength(1);
    },
  );
});

describe("readHtmlRenderLinkRequest", () => {
  it("accepts only http(s) URLs in an MCP Apps ui/open-link request", () => {
    const link = (url: unknown, modifiers = {}) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/open-link",
      params: { url, ...modifiers },
    });
    expect(readHtmlRenderLinkRequest(link("https://example.com/a"))).toEqual({
      id: 1,
      url: "https://example.com/a",
      metaKey: false,
      ctrlKey: false,
    });
    expect(
      readHtmlRenderLinkRequest(link("https://example.com/a", { metaKey: true, ctrlKey: "yes" })),
    ).toEqual({ id: 1, url: "https://example.com/a", metaKey: true, ctrlKey: false });
    expect(readHtmlRenderLinkRequest(link("javascript:alert(1)"))).toBeUndefined();
    expect(readHtmlRenderLinkRequest(link("file:///etc/passwd"))).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({
        jsonrpc: "2.0",
        method: "ui/open-link",
        params: { url: "https://example.com" },
      }),
    ).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({ type: "t3-html-render-link", url: "https://example.com" }),
    ).toBeUndefined();
  });
});

describe("readHtmlRenderImageRequest", () => {
  it("accepts http(s) and inline image URLs in an open-image notification", () => {
    const image = (params: unknown) => ({
      jsonrpc: "2.0",
      method: "t3/notifications/open-image",
      params,
    });
    expect(
      readHtmlRenderImageRequest(image({ src: "data:image/png;base64,AA", name: " Chart " })),
    ).toEqual({ images: [{ src: "data:image/png;base64,AA", name: "Chart" }], index: 0 });
    expect(readHtmlRenderImageRequest(image({ src: "https://example.com/a.png" }))).toEqual({
      images: [{ src: "https://example.com/a.png", name: "Image" }],
      index: 0,
    });
    const boundaryImage = readHtmlRenderImageRequest(
      image({ src: "https://example.com/a.png", name: "a".repeat(199) + "😀" }),
    );
    expect(boundaryImage?.images[0]?.name.isWellFormed()).toBe(true);
    expect(boundaryImage?.images[0]?.name).toBe("a".repeat(199));
    const modifiedEmoji = readHtmlRenderImageRequest(
      image({ src: "https://example.com/a.png", name: "a".repeat(197) + "👍🏽" }),
    );
    expect(modifiedEmoji?.images[0]?.name).toBe("a".repeat(197));
    expect(readHtmlRenderImageRequest(image({ src: "javascript:alert(1)" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "data:text/html,<p>" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "blob:null/1" }))).toBeUndefined();
  });

  it("opens an image the page rendered from an octet-stream data URL", () => {
    const src = "data:application/octet-stream;base64,/9j/4AAQSkZJRg==";
    expect(
      readHtmlRenderImageRequest({
        jsonrpc: "2.0",
        method: "t3/notifications/open-image",
        params: { src, name: "Photo", images: [{ src, name: "Photo" }], index: 0 },
      }),
    ).toEqual({ images: [{ src, name: "Photo" }], index: 0 });
    for (const generic of ["data:binary/octet-stream;base64,AA", "data:;base64,AA"]) {
      expect(
        readHtmlRenderImageRequest({
          jsonrpc: "2.0",
          method: "t3/notifications/open-image",
          params: { src: generic },
        }),
      ).toEqual({ images: [{ src: generic, name: "Image" }], index: 0 });
    }
  });
});

describe("htmlRenderFromToolItem", () => {
  const result = { htmlRender: reference, message: "Rendered above your reply." };

  it("reads the reference from each provider's result envelope", () => {
    for (const [toolName, output] of [
      ["mcp__t3-code__html_render", [{ type: "text", text: JSON.stringify(result) }]],
      ["t3-code.html_render", { structuredContent: result, content: [] }],
      ["t3-code-thread_1_html_render", JSON.stringify(result)],
      ["html_render", result],
      // OpenCode 2 Code Mode reports a script's nested html_render call as one `execute` item.
      ["execute", JSON.stringify(result)],
      // Antigravity runs the `acp-mcp-call` terminal fallback and wraps its stdout.
      [
        "t3-code.html_render",
        {
          output: `Created At: 2026-11-19T02:54:02Z\nCompleted At: 2026-11-19T02:54:02Z\nCommand exited with code 0.\n\nCommand output:\n${JSON.stringify({ content: [], structuredContent: result, isError: false })}\r\n`,
          exit_code: 0,
        },
      ],
    ] as const) {
      expect(htmlRenderFromToolItem({ toolName, output })).toEqual(reference);
    }
  });
});

describe("file preview find protocol", () => {
  it("constructs well-formed JSON-RPC find messages and validates find state payloads", () => {
    expect(filePreviewFindMessage("latency", 3)).toEqual({
      jsonrpc: "2.0",
      method: "t3/file-preview/find",
      params: { query: "latency", requestId: 3 },
    });
    expect(filePreviewFindStepMessage(-1, 4)).toEqual({
      jsonrpc: "2.0",
      method: "t3/file-preview/find-step",
      params: { direction: -1, requestId: 4 },
    });
    expect(filePreviewFindClearMessage()).toEqual({
      jsonrpc: "2.0",
      method: "t3/file-preview/find-clear",
      params: {},
    });

    expect(
      readFilePreviewFindState({
        jsonrpc: "2.0",
        method: "t3/notifications/file-preview-find-state",
        params: { requestId: 2, total: 5, activeIndex: 0 },
      }),
    ).toEqual({ requestId: 2, total: 5, activeIndex: 0 });
    expect(
      readFilePreviewFindState({
        jsonrpc: "2.0",
        method: "t3/notifications/file-preview-find-state",
        params: { requestId: 2, total: 3000, activeIndex: 0, truncated: true },
      }),
    ).toEqual({ requestId: 2, total: 3000, activeIndex: 0, truncated: true });
    expect(
      readFilePreviewFindState({
        jsonrpc: "2.0",
        method: "t3/notifications/file-preview-find-state",
        params: { requestId: 2, total: 0, activeIndex: -1 },
      }),
    ).toEqual({ requestId: 2, total: 0, activeIndex: -1 });

    for (const invalid of [
      null,
      { jsonrpc: "2.0", method: "other", params: { requestId: 1, total: 1, activeIndex: 0 } },
      {
        jsonrpc: "2.0",
        method: "t3/notifications/file-preview-find-state",
        params: { requestId: -1, total: 1, activeIndex: 0 },
      },
      {
        jsonrpc: "2.0",
        method: "t3/notifications/file-preview-find-state",
        params: { requestId: 1, total: 0, activeIndex: 0 },
      },
      {
        jsonrpc: "2.0",
        method: "t3/notifications/file-preview-find-state",
        params: { requestId: 1, total: 2, activeIndex: 2 },
      },
      {
        jsonrpc: "2.0",
        method: "t3/notifications/file-preview-find-state",
        params: { requestId: 1.5, total: 2, activeIndex: 0 },
      },
    ]) {
      expect(readFilePreviewFindState(invalid)).toBeUndefined();
    }
  });

  it("bundles find bridge into FILE_PREVIEW_SCROLL_SCRIPT, FILE_PREVIEW_FIND_SCRIPT, and HTML_RENDER_FIND_SCRIPT as pure ASCII while keeping scrollY", () => {
    expect(FILE_PREVIEW_SCROLL_SCRIPT).toContain("scrollY");
    expect(FILE_PREVIEW_SCROLL_SCRIPT).toContain("t3/file-preview/find");
    expect(FILE_PREVIEW_SCROLL_SCRIPT).toContain("t3/notifications/file-preview-find-state");
    expect(HTML_RENDER_FIND_SCRIPT).toMatch(/^<script>[\t\n\r -~]+<\/script>$/);
    expect(HTML_RENDER_FIND_SCRIPT).toContain("t3/file-preview/find");
    expect(FILE_PREVIEW_FIND_SCRIPT).toMatch(/^<script>[\t\n\r -~]+<\/script>$/);
    expect(FILE_PREVIEW_FIND_SCRIPT).toContain("t3/file-preview/find");
    expect(FILE_PREVIEW_FIND_SCRIPT).toContain("t3/notifications/keydown");
  });
});

import { FILE_PREVIEW_FIND_SCRIPT } from "@t3tools/shared/htmlRender";
import { expect, it, vi } from "vite-plus/test";

import { localFileUrl } from "./archiveImageUrl";

it.each([
  { name: "UTF-8", bytes: new TextEncoder().encode("<p>é</p>"), type: "text/html;charset=utf-8" },
  {
    name: "declared ISO-2022-JP, which is also valid UTF-8",
    bytes: new TextEncoder().encode("<meta charset=iso-2022-jp><p>\x1b$BF|K\\8l\x1b(B</p>"),
    type: "text/html",
  },
  { name: "legacy", bytes: new Uint8Array([0x3c, 0x70, 0x3e, 0xe9]), type: "text/html" },
])(
  "labels only undeclared UTF-8 HTML as UTF-8 and appends the ASCII find bridge: $name",
  async ({ bytes, type }) => {
    using createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    await localFileUrl(new Blob([bytes], { type: "text/html" }), "page.html");
    expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ type }));
    const blob = createObjectURL.mock.calls[0]?.[0] as Blob;
    expect(await blob.text()).toContain(FILE_PREVIEW_FIND_SCRIPT);
  },
);

it("skips ASCII find script injection for UTF-16 BOM local HTML blobs", async () => {
  using createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:utf16");
  const utf16Le = new Uint8Array([0xff, 0xfe, 0x3c, 0x00, 0x70, 0x00, 0x3e, 0x00]);
  await localFileUrl(new Blob([utf16Le], { type: "text/html" }), "utf16.html");
  const blob = createObjectURL.mock.calls[0]?.[0] as Blob;
  expect(blob.size).toBe(utf16Le.byteLength);
});

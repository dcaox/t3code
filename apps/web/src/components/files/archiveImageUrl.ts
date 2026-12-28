import { decodeUndeclaredUtf8Html } from "@t3tools/client-runtime/file-preview";
import { filePreviewKind, hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { FILE_PREVIEW_FIND_SCRIPT } from "@t3tools/shared/htmlRender";
import { isSvgAttachment } from "@t3tools/shared/image";
import * as Base64 from "effect/encoding/Base64";

/**
 * A URL an `<img>` can show for an image taken out of an archive. SVG uses a data: URL, which
 * has an opaque origin wherever it is opened; other types use a blob: URL.
 */
export function archiveImageUrl(
  path: string,
  bytes: Uint8Array<ArrayBuffer>,
): { readonly url: string; readonly revoke: () => void } {
  const mimeType =
    hostPreviewMimeTypeFromExtension(path.slice(path.lastIndexOf("."))) ??
    "application/octet-stream";
  if (mimeType === "image/svg+xml") {
    return { url: `data:${mimeType};base64,${Base64.encode(bytes)}`, revoke: () => undefined };
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
  return { url, revoke: () => URL.revokeObjectURL(url) };
}

function hasUtf16Bom(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 2 &&
    ((bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0xff && bytes[1] === 0xfe))
  );
}

/**
 * A URL for a local file, such as a draft attachment: SVG as a data: URL, like archive images.
 * Browsers read a page that declares no encoding as Windows-1252, so undeclared UTF-8 is labeled.
 * Local HTML blobs also receive the pure-ASCII find bridge script so in-page Find works inside
 * the opaque-origin sandboxed iframe without relaxing `sandbox`.
 */
export async function localFileUrl(
  file: Blob,
  name: string,
): Promise<{ readonly url: string; readonly revoke: () => void }> {
  if (isSvgAttachment({ name, mimeType: file.type })) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return { url: `data:image/svg+xml;base64,${Base64.encode(bytes)}`, revoke: () => undefined };
  }
  if (filePreviewKind({ name, mimeType: file.type }) === "html") {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const needsUtf8Label = decodeUndeclaredUtf8Html(buffer) !== null;
    const type = needsUtf8Label ? "text/html;charset=utf-8" : file.type || "text/html";
    const blob = hasUtf16Bom(bytes)
      ? needsUtf8Label
        ? file.slice(0, file.size, type)
        : file
      : new Blob([file, FILE_PREVIEW_FIND_SCRIPT], { type });
    const url = URL.createObjectURL(blob);
    return { url, revoke: () => URL.revokeObjectURL(url) };
  }
  const url = URL.createObjectURL(file);
  return { url, revoke: () => URL.revokeObjectURL(url) };
}

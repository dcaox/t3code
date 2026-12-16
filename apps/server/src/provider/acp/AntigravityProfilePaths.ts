// oxlint-disable effecttsgo/node-builtin-import -- lstat proves no managed component is a link.
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const isEnoent = (cause: unknown): boolean =>
  typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT";

export type AntigravityManagedPathStatus =
  | { readonly _tag: "present"; readonly path: string; readonly info: NodeFS.Stats }
  | { readonly _tag: "missing" }
  | { readonly _tag: "untrusted" };

/**
 * Classifies a native runtime entry below the canonical profile in a single pass:
 * `present` proves every component exists with the expected type and none is a link;
 * `missing` means an expected component does not exist yet (ENOENT) with no untrusted prefix;
 * `untrusted` means a link, wrong file type, realpath mismatch, or non-ENOENT error.
 */
export async function antigravityManagedPathStatus(
  profileRoot: string,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
): Promise<AntigravityManagedPathStatus> {
  let current = profileRoot;
  let info: NodeFS.Stats | undefined;
  for (const [index, segment] of segments.entries()) {
    current = NodePath.join(current, segment);
    const expectFile = kind === "file" && index === segments.length - 1;
    try {
      info = await NodeFSP.lstat(current);
    } catch (cause) {
      return isEnoent(cause) ? { _tag: "missing" } : { _tag: "untrusted" };
    }
    if (info.isSymbolicLink() || (expectFile ? !info.isFile() : !info.isDirectory())) {
      return { _tag: "untrusted" };
    }
  }
  if (info === undefined) return { _tag: "untrusted" };
  return (await NodeFSP.realpath(current).catch(() => undefined)) === current
    ? { _tag: "present", path: current, info }
    : { _tag: "untrusted" };
}

/**
 * Proves a native runtime entry is at its literal path below the canonical profile: every
 * component exists with the expected type and none is a link. A link could point at another
 * child's transcript or another session's database under the same profile.
 */
export async function antigravityManagedPath(
  profileRoot: string,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
): Promise<{ readonly path: string; readonly info: NodeFS.Stats } | undefined> {
  const status = await antigravityManagedPathStatus(profileRoot, segments, kind);
  return status._tag === "present" ? { path: status.path, info: status.info } : undefined;
}

export const antigravityProfileRoot = (profileDirectory: string) =>
  NodeFSP.realpath(profileDirectory).catch(() => undefined);

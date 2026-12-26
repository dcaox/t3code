import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { RightPanelSurface, ThreadRightPanelState } from "~/rightPanelStore";
import {
  KEPT_HTML_PREVIEW_LIMIT,
  claimKeptHtmlEntry,
  isOpenHtmlTabSurface,
  isTargetKeepable,
  keptHtmlPreviewKey,
  presentOrReclaimKeptHtmlEntry,
  pruneKeptHtmlEntries,
  releaseKeptHtmlEntry,
  resolveKeptHtmlWrapperStyle,
  type KeptAttachmentHtmlTarget,
  type KeptHtmlPreviewEntry,
  type KeptWorkspaceHtmlTarget,
} from "./keptHtmlPreview.logic";

const workspaceSurface = (relativePath: string): RightPanelSurface => ({
  id: `file:${relativePath}`,
  kind: "file",
  relativePath,
  revealLine: null,
  revealRequestId: 0,
});

const attachmentSurface = (
  id: string,
  name: string,
  mimeType: string,
  htmlRender = false,
): RightPanelSurface => ({
  id: `attachment:${id}`,
  kind: "file",
  relativePath: name,
  revealLine: null,
  revealRequestId: 0,
  attachment: {
    type: "file",
    id,
    name,
    mimeType,
    sizeBytes: 10,
    ...(htmlRender ? { htmlRender } : {}),
  },
});

const workspaceTarget = (
  env: string,
  thread: string,
  relativePath: string,
  workspaceRoot = `/repos/${thread}`,
): KeptWorkspaceHtmlTarget => {
  const environmentId = EnvironmentId.make(env);
  const threadRef = scopeThreadRef(environmentId, ThreadId.make(thread));
  const threadKey = scopedThreadKey(threadRef);
  const surfaceId = `file:${relativePath}`;
  return {
    kind: "workspace",
    key: keptHtmlPreviewKey("workspace", threadKey, surfaceId),
    threadKey,
    surfaceId,
    environmentId,
    threadRef,
    draft: false,
    absolutePath: `${workspaceRoot}/${relativePath}`,
    workspaceRoot,
    title: relativePath,
    positionKey: `${threadKey}:${relativePath}`,
    workspaceMutationId: "mut-1",
    refreshRevision: 0,
    hideSave: false,
  };
};

const attachmentTarget = (
  env: string,
  thread: string,
  attachmentId: string,
  name = "widget.html",
): KeptAttachmentHtmlTarget => {
  const environmentId = EnvironmentId.make(env);
  const threadRef = scopeThreadRef(environmentId, ThreadId.make(thread));
  const threadKey = scopedThreadKey(threadRef);
  const surfaceId = `attachment:${attachmentId}`;
  return {
    kind: "attachment",
    key: keptHtmlPreviewKey("attachment", threadKey, surfaceId),
    threadKey,
    surfaceId,
    environmentId,
    threadRef,
    attachmentId,
    name,
    mimeType: "text/html",
    htmlRender: false,
    isLocalFile: false,
  };
};

const panelState = (surfaces: RightPanelSurface[], isOpen = true): ThreadRightPanelState => ({
  isOpen,
  activeSurfaceId: surfaces[0]?.id ?? null,
  surfaces,
});

describe("isOpenHtmlTabSurface", () => {
  it("matches workspace .html/.htm and HTML attachments while excluding other file types", () => {
    expect(isOpenHtmlTabSurface(workspaceSurface("docs/report.html"))).toBe(true);
    expect(isOpenHtmlTabSurface(workspaceSurface("INDEX.HTM"))).toBe(true);
    expect(
      isOpenHtmlTabSurface(attachmentSurface("a1", "page.html", "application/octet-stream")),
    ).toBe(true);
    expect(
      isOpenHtmlTabSurface(attachmentSurface("a2", "snapshot", "text/html; charset=utf-8")),
    ).toBe(true);
    expect(isOpenHtmlTabSurface(attachmentSurface("a3", "chart.html", "text/html", true))).toBe(
      true,
    );

    expect(isOpenHtmlTabSurface(workspaceSurface("docs/report.pdf"))).toBe(false);
    expect(isOpenHtmlTabSurface(workspaceSurface("docs/report.docx"))).toBe(false);
    expect(isOpenHtmlTabSurface(workspaceSurface("src/index.ts"))).toBe(false);
    expect(isOpenHtmlTabSurface({ id: "diff", kind: "diff" })).toBe(false);
  });
});

describe("keptHtmlPreview LRU and lifecycle", () => {
  it("enforces MRU ordering and evicts the least recently viewed entry past capacity", () => {
    let entries: ReadonlyArray<KeptHtmlPreviewEntry> = [];
    const owners = Array.from({ length: KEPT_HTML_PREVIEW_LIMIT + 1 }, (_, i) => Symbol(`o-${i}`));
    const targets = Array.from({ length: KEPT_HTML_PREVIEW_LIMIT + 1 }, (_, i) =>
      workspaceTarget("env-1", `thread-${i + 1}`, `page-${i + 1}.html`),
    );

    for (let i = 0; i < KEPT_HTML_PREVIEW_LIMIT; i += 1) {
      entries = claimKeptHtmlEntry(entries, targets[i]!, owners[i]!);
    }
    expect(entries).toHaveLength(KEPT_HTML_PREVIEW_LIMIT);

    // Re-claim first entry so thread-2 becomes the LRU victim.
    const revisitOwner = Symbol("revisit-1");
    entries = claimKeptHtmlEntry(entries, targets[0]!, revisitOwner);
    entries = claimKeptHtmlEntry(
      entries,
      targets[KEPT_HTML_PREVIEW_LIMIT]!,
      owners[KEPT_HTML_PREVIEW_LIMIT]!,
    );

    expect(entries.map((entry) => entry.target.surfaceId)).toEqual([
      "file:page-6.html",
      "file:page-1.html",
      "file:page-5.html",
      "file:page-4.html",
      "file:page-3.html",
    ]);
  });

  it("increments activationCount only on hidden -> shown returns and preserves parked rect", () => {
    const owner1 = Symbol("owner-1");
    const owner2 = Symbol("owner-2");
    const target = workspaceTarget("env-1", "thread-1", "report.html");
    const box = { x: 400, y: 80, width: 500, height: 600 };

    let entries = claimKeptHtmlEntry([], target, owner1);
    entries = presentOrReclaimKeptHtmlEntry(
      entries,
      target,
      owner1,
      { rect: box, visible: true, zIndex: 20, clipPath: null },
      true,
    );
    expect(entries[0]?.activationCount).toBe(0);
    expect(entries[0]?.visible).toBe(true);

    // Identical presentation returns the exact same array reference.
    expect(
      presentOrReclaimKeptHtmlEntry(
        entries,
        target,
        owner1,
        { rect: box, visible: true, zIndex: 20, clipPath: null },
        true,
      ),
    ).toBe(entries);

    // Releasing parks the entry with its last measured rect preserved.
    entries = releaseKeptHtmlEntry(entries, target.key, owner1);
    expect(entries[0]?.visible).toBe(false);
    expect(entries[0]?.owner).toBeNull();
    expect(entries[0]?.rect).toEqual(box);

    // Returning from hidden increments activationCount so workspace HTML rechecks fileRevision.
    entries = claimKeptHtmlEntry(entries, target, owner2);
    entries = presentOrReclaimKeptHtmlEntry(
      entries,
      target,
      owner2,
      { rect: box, visible: true, zIndex: 47, clipPath: null },
      true,
    );
    expect(entries[0]?.activationCount).toBe(1);
    expect(entries[0]?.visible).toBe(true);
    expect(entries[0]?.zIndex).toBe(47);
  });

  it("re-claims a pruned entry when the same mounted slot reopens visibly and rejects closed/hidden re-claims", () => {
    const owner = Symbol("owner");
    const target = workspaceTarget("env-1", "thread-1", "reopen.html");
    const box = { x: 400, y: 80, width: 500, height: 600 };
    const openByThread = { [target.threadKey]: panelState([workspaceSurface("reopen.html")]) };
    const closedByThread = { [target.threadKey]: panelState([], false) };

    expect(isTargetKeepable(target, openByThread)).toBe(true);
    expect(isTargetKeepable(target, closedByThread)).toBe(false);
    expect(isTargetKeepable(target, openByThread, new Set([target.threadKey]))).toBe(false);

    // Open -> prune on close of last tab (slot stays mounted during exit animation).
    let entries = claimKeptHtmlEntry([], target, owner);
    entries = presentOrReclaimKeptHtmlEntry(
      entries,
      target,
      owner,
      { rect: box, visible: true, zIndex: 20, clipPath: null },
      true,
    );
    entries = pruneKeptHtmlEntries(entries, closedByThread);
    expect(entries).toHaveLength(0);

    // A late/hidden update while tab is closed cannot resurrect a zombie entry.
    expect(
      presentOrReclaimKeptHtmlEntry(
        entries,
        target,
        owner,
        { rect: box, visible: true, zIndex: 20, clipPath: null },
        isTargetKeepable(target, closedByThread),
      ),
    ).toHaveLength(0);
    expect(
      presentOrReclaimKeptHtmlEntry(
        entries,
        target,
        owner,
        { rect: box, visible: false, zIndex: 20, clipPath: null },
        isTargetKeepable(target, openByThread),
      ),
    ).toHaveLength(0);

    // Reopening the same path while the slot is still mounted re-claims and presents cleanly.
    entries = presentOrReclaimKeptHtmlEntry(
      entries,
      target,
      owner,
      { rect: box, visible: true, zIndex: 20, clipPath: null },
      isTargetKeepable(target, openByThread),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.visible).toBe(true);
    expect(entries[0]?.owner).toBe(owner);
    expect(entries[0]?.rect).toEqual(box);
  });

  it("resets workspace entry identity when workspaceRoot or absolutePath changes", () => {
    const owner1 = Symbol("owner-1");
    const targetOld = workspaceTarget("env-1", "thread-1", "report.html", "/repos/old");
    const targetNew = workspaceTarget("env-1", "thread-1", "report.html", "/repos/new");
    const box = { x: 100, y: 50, width: 400, height: 500 };

    let entries = claimKeptHtmlEntry([], targetOld, owner1);
    entries = presentOrReclaimKeptHtmlEntry(
      entries,
      targetOld,
      owner1,
      { rect: box, visible: true, zIndex: 20, clipPath: null },
      true,
    );
    entries = presentOrReclaimKeptHtmlEntry(
      entries,
      targetNew,
      owner1,
      { rect: box, visible: true, zIndex: 20, clipPath: null },
      true,
    );
    expect(entries[0]?.target.kind === "workspace" && entries[0].target.workspaceRoot).toBe(
      "/repos/new",
    );
    expect(entries[0]?.activationCount).toBe(0);
  });

  it("prunes closed tabs, deleted threads, and popped-out threads immediately", () => {
    const t1 = workspaceTarget("env-1", "thread-1", "a.html");
    const t2 = attachmentTarget("env-1", "thread-2", "att-1", "widget.html");
    const t3 = workspaceTarget("env-1", "thread-3", "c.html");
    let entries: ReadonlyArray<KeptHtmlPreviewEntry> = [];
    entries = claimKeptHtmlEntry(entries, t1, Symbol("o1"));
    entries = claimKeptHtmlEntry(entries, t2, Symbol("o2"));
    entries = claimKeptHtmlEntry(entries, t3, Symbol("o3"));

    const byThreadKey: Record<string, ThreadRightPanelState> = {
      [t1.threadKey]: panelState([workspaceSurface("a.html")]),
      [t2.threadKey]: panelState([attachmentSurface("att-1", "widget.html", "text/html")]),
      [t3.threadKey]: panelState([workspaceSurface("c.html")], false),
    };

    // Nothing closed: exact same array reference.
    expect(pruneKeptHtmlEntries(entries, byThreadKey)).toBe(entries);

    // Closing t1's tab and popping out t2 leaves only t3 (whose panel is closed, tab still open).
    byThreadKey[t1.threadKey] = panelState([{ id: "diff", kind: "diff" }]);
    const pruned = pruneKeptHtmlEntries(entries, byThreadKey, new Set([t2.threadKey]));
    expect(pruned.map((entry) => entry.target.key)).toEqual([t3.key]);

    // Deleting t3 removes the last entry.
    delete byThreadKey[t3.threadKey];
    expect(pruneKeptHtmlEntries(pruned, byThreadKey)).toEqual([]);
  });

  it("updates live props only for the current owner and resolves active vs parked styles", () => {
    const owner = Symbol("owner");
    const staleOwner = Symbol("stale");
    const target = workspaceTarget("env-1", "thread-1", "live.html");
    const box = { x: 10, y: 20, width: 300, height: 400 };
    let entries = claimKeptHtmlEntry([], target, owner);

    const updated = { ...target, workspaceMutationId: "mut-2" };
    expect(
      presentOrReclaimKeptHtmlEntry(
        entries,
        updated,
        staleOwner,
        { rect: box, visible: true, zIndex: 20, clipPath: null },
        true,
      ),
    ).toBe(entries);
    entries = presentOrReclaimKeptHtmlEntry(
      entries,
      updated,
      owner,
      { rect: box, visible: true, zIndex: 20, clipPath: null },
      true,
    );
    expect(
      entries[0]?.target.kind === "workspace" ? entries[0].target.workspaceMutationId : null,
    ).toBe("mut-2");

    expect(
      resolveKeptHtmlWrapperStyle({
        active: true,
        rect: box,
        zIndex: 47,
        clipPath: "inset(0px 0px 0px 12px)",
      }),
    ).toEqual({
      left: 10,
      top: 20,
      width: 300,
      height: 400,
      zIndex: 47,
      pointerEvents: "auto",
      visibility: "visible",
      clipPath: "inset(0px 0px 0px 12px)",
    });

    expect(
      resolveKeptHtmlWrapperStyle({
        active: false,
        rect: box,
        zIndex: 47,
        clipPath: null,
      }),
    ).toEqual({
      left: -100_000,
      top: -100_000,
      width: 300,
      height: 400,
      zIndex: -1,
      pointerEvents: "none",
      visibility: "hidden",
    });
  });
});

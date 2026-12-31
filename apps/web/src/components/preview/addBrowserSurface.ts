import {
  mapAtomCommandResult,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewSessionSnapshot } from "@t3tools/contracts/preview";

import type { BrowserSettingsReadError, OpenPreviewMutation } from "~/browser/openFileInPreview";
import { findPaneContainingSurface, resolveRightPanelLayout } from "~/rightPanelSplitLayout";
import {
  selectRightPanelFocusedPaneId,
  selectThreadRightPanelState,
  startPanelOpen,
  useRightPanelStore,
} from "~/rightPanelStore";

import { openPreviewSession } from "./openPreviewSession";

export async function addBrowserSurface<E>(input: {
  readonly threadRef: ScopedThreadRef;
  readonly openPreview: OpenPreviewMutation<E>;
  readonly profileId?: string | undefined;
  readonly duplicateFrom?: PreviewSessionSnapshot;
}): Promise<AtomCommandResult<void, E | BrowserSettingsReadError>> {
  const source = input.duplicateFrom;
  const beforeState = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    input.threadRef,
  );
  const sourceSurfaceBefore = source
    ? beforeState.surfaces.find(
        (surface) => surface.kind === "preview" && surface.resourceId === source.tabId,
      )
    : undefined;
  const targetPaneId =
    (sourceSurfaceBefore
      ? findPaneContainingSurface(resolveRightPanelLayout(beforeState).root, sourceSurfaceBefore.id)
          ?.id
      : undefined) ??
    selectRightPanelFocusedPaneId(useRightPanelStore.getState().byThreadKey, input.threadRef);

  const openPanel = startPanelOpen();
  const result = await openPreviewSession({
    openPreview: input.openPreview,
    threadRef: input.threadRef,
    ...(input.profileId === undefined ? {} : { profileId: input.profileId }),
    ...(source === undefined
      ? {}
      : {
          ...(source.navStatus._tag === "Idle" ? {} : { url: source.navStatus.url }),
          ...(source.profileId === undefined ? {} : { profileId: source.profileId }),
          ...(source.viewport === undefined ? {} : { viewport: source.viewport }),
          ...(source.zoomFactor === undefined ? {} : { zoomFactor: source.zoomFactor }),
          ...(source.colorScheme === undefined ? {} : { colorScheme: source.colorScheme }),
          runtime: source.runtime ?? "desktop",
        }),
  });
  return mapAtomCommandResult(result, (snapshot) => {
    openPanel(() =>
      useRightPanelStore.getState().openBrowser(input.threadRef, snapshot.tabId, targetPaneId),
    );
    const panels = useRightPanelStore.getState();
    const threadState = selectThreadRightPanelState(panels.byThreadKey, input.threadRef);
    const created = threadState.surfaces.find(
      (surface) => surface.kind === "preview" && surface.resourceId === snapshot.tabId,
    );
    if (!created) return;
    if (source) {
      const sourceSurface = threadState.surfaces.find(
        (surface) => surface.kind === "preview" && surface.resourceId === source.tabId,
      );
      if (sourceSurface) {
        const sourcePane = findPaneContainingSurface(
          resolveRightPanelLayout(threadState).root,
          sourceSurface.id,
        );
        if (sourcePane) {
          panels.moveSurfacesToPane(
            input.threadRef,
            [created.id],
            sourcePane.id,
            sourceSurface.id,
            "after",
          );
          return;
        }
      }
    }
    // If browser reconciliation added the tab into a different pane while openPreviewSession was in flight,
    // move it back to the pane where the user initiated creation (if that pane still exists).
    const resolved = resolveRightPanelLayout(threadState);
    if (resolved.isSplit && resolved.panes.some((pane) => pane.id === targetPaneId)) {
      const currentPane = findPaneContainingSurface(resolved.root, created.id);
      if (currentPane && currentPane.id !== targetPaneId) {
        panels.moveSurfacesToPane(input.threadRef, [created.id], targetPaneId);
      }
    }
  });
}

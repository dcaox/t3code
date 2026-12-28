import { msg, useMessages } from "gt-react";
import { useState } from "react";
import { useStore } from "zustand";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { useOpenAssetUrlState } from "~/assets/openAssetUrl";

import { BrowserDocumentFrame } from "./BrowserDocumentFrame";
import { FileSurfaceFailure, FileSurfaceLoading } from "./fileSurfaceChrome";
import { leaveKeptHtmlPreview, type KeptHtmlTabDirection } from "./keptHtmlFocus";
import type { KeptHtmlPreviewStore } from "./KeptHtmlPreviewHost";
import {
  keptHtmlElementId,
  resolveKeptHtmlWrapperStyle,
  type KeptAttachmentHtmlTarget,
  type KeptWorkspaceHtmlTarget,
} from "./keptHtmlPreview.logic";
import { PreviewPositionKey } from "./previewPosition";
import { WorkspaceBrowserPreview } from "./WorkspaceBrowserPreview";

export default function KeptHtmlPreviewLayer(props: { readonly store: KeptHtmlPreviewStore }) {
  const entries = useStore(props.store, (state) => state.entries);
  if (entries.length === 0) return null;
  // Ordered by stable key so React never moves surviving iframes when LRU order or membership changes.
  const ordered = entries.toSorted((left, right) =>
    left.target.key < right.target.key ? -1 : left.target.key > right.target.key ? 1 : 0,
  );
  return (
    <>
      {ordered.map((entry) => {
        const active = entry.visible && entry.owner !== null && entry.rect !== null;
        const wrapperStyle = resolveKeptHtmlWrapperStyle({
          active,
          rect: entry.rect,
          zIndex: entry.zIndex,
          clipPath: entry.clipPath,
        });
        return (
          <div
            key={entry.target.key}
            id={keptHtmlElementId(entry.target.key)}
            data-kept-html-preview-host={entry.target.key}
            data-kept-html-preview-active={active ? "true" : "false"}
            // Treated as nested portal content while lifted over a modal RightPanelSheet so
            // Base UI does not treat clicks inside the iframe as outside presses.
            data-base-ui-portal={active && entry.zIndex > 30 ? "" : undefined}
            inert={!active}
            className="fixed flex flex-col overflow-hidden"
            style={wrapperStyle}
          >
            {active ? <KeptHtmlFocusGuard previewKey={entry.target.key} edge={-1} /> : null}
            {entry.target.kind === "workspace" ? (
              <KeptWorkspaceHtmlFrame
                key={`${entry.target.environmentId}:${entry.target.workspaceRoot}:${entry.target.absolutePath}`}
                target={entry.target}
                active={active}
                activationCount={entry.activationCount}
              />
            ) : (
              <KeptAttachmentHtmlFrame
                key={`${entry.target.environmentId}:${entry.target.attachmentId}`}
                target={entry.target}
              />
            )}
            {active ? <KeptHtmlFocusGuard previewKey={entry.target.key} edge={1} /> : null}
          </div>
        );
      })}
    </>
  );
}

/** Invisible tab stop at either edge of a kept HTML host, bridging Tab order with its slot. */
function KeptHtmlFocusGuard(props: {
  readonly previewKey: string;
  readonly edge: KeptHtmlTabDirection;
}) {
  return (
    <span
      aria-hidden
      tabIndex={0}
      className="pointer-events-none fixed top-0 left-0 size-px opacity-0"
      onFocus={(event) => leaveKeptHtmlPreview(event, props.previewKey, props.edge)}
      onBlur={(event) => event.stopPropagation()}
      data-kept-html-guard=""
    />
  );
}

function KeptWorkspaceHtmlFrame(props: {
  readonly target: KeptWorkspaceHtmlTarget;
  readonly active: boolean;
  readonly activationCount: number;
}) {
  const { target, active, activationCount } = props;
  // Hidden previews keep their last shown revisions so background workspace activity never refetches them.
  const [shown, setShown] = useState({
    workspaceMutationId: target.workspaceMutationId,
    refreshRevision: target.refreshRevision,
    checkRevision: activationCount,
  });
  if (
    active &&
    (shown.workspaceMutationId !== target.workspaceMutationId ||
      shown.refreshRevision !== target.refreshRevision ||
      shown.checkRevision !== activationCount)
  ) {
    setShown({
      workspaceMutationId: target.workspaceMutationId,
      refreshRevision: target.refreshRevision,
      checkRevision: activationCount,
    });
  }
  return (
    <PreviewPositionKey value={target.positionKey}>
      <WorkspaceBrowserPreview
        environmentId={target.environmentId}
        threadRef={target.threadRef}
        draft={target.draft}
        absolutePath={target.absolutePath}
        workspaceRoot={target.workspaceRoot}
        title={target.title}
        workspaceMutationId={active ? target.workspaceMutationId : shown.workspaceMutationId}
        refreshRevision={active ? target.refreshRevision : shown.refreshRevision}
        checkRevision={active ? activationCount : shown.checkRevision}
        hideSave={target.hideSave}
        findToggleRequestId={target.findToggleRequestId}
      />
    </PreviewPositionKey>
  );
}

function KeptAttachmentHtmlFrame(props: { readonly target: KeptAttachmentHtmlTarget }) {
  const { target } = props;
  const messages = useMessages();
  const resource = {
    _tag: "attachment" as const,
    attachmentId: target.attachmentId,
    fileName: target.name,
    mimeType: target.mimeType,
    disposition: "inline" as const,
  };
  const [revision, setRevision] = useState(0);
  const { assetUrl, reconnects } = useOpenAssetUrlState(
    target.environmentId,
    resource,
    revision === 0 ? undefined : String(revision),
  );
  const refresh = useAssetUrlRefresh(target.environmentId, resource);
  // Keep the first loaded URL for immutable attachments so periodic signed-URL refreshes do not
  // reload the iframe; only replace on explicit retry or reconnect recovery of an unfinished load.
  const [page, setPage] = useState<{
    readonly src: string;
    readonly revision: number;
    readonly reconnects: number;
  } | null>(null);
  const [completeSrc, setCompleteSrc] = useState<string | null>(null);

  if (
    assetUrl._tag === "Success" &&
    (page === null ||
      page.revision !== revision ||
      (page.reconnects !== reconnects && page.src !== completeSrc))
  ) {
    setPage({ src: assetUrl.url, revision, reconnects });
  }

  if (page === null && assetUrl._tag === "Failure") {
    return (
      <FileSurfaceFailure
        message={messages(msg("The attachment is unavailable."))}
        onRetry={() => {
          setRevision((value) => value + 1);
          void refresh().catch(() => undefined);
        }}
      />
    );
  }
  if (page === null) return <FileSurfaceLoading />;
  const documentKey = `${target.environmentId}:attachment:${target.attachmentId}:${page.revision}:${page.reconnects}`;
  return (
    <BrowserDocumentFrame
      src={page.src}
      documentKey={documentKey}
      title={target.name}
      pdf={false}
      isLocalFile={target.isLocalFile}
      htmlRender={target.htmlRender}
      threadRef={target.threadRef}
      documentId={target.name}
      reconnects={page.reconnects}
      findToggleRequestId={target.findToggleRequestId}
      onComplete={() => setCompleteSrc(page.src)}
    />
  );
}

import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import appCss from "~/index.css?inline";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { deriveTimelineWorking } from "~/components/ChatView.logic";
import { environmentCatalog } from "~/connection/catalog";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { assetEnvironment } from "~/state/assets";
import { environmentThreadDetails } from "~/state/threads";
import {
  composerFileNeedsReattach,
  DraftId,
  readComposerDraftPrompt,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { buildMessageContext } from "~/lib/composerContextRecords";
import {
  forgetVoiceRecording,
  readVoiceRecording,
  saveVoiceRecording,
} from "~/lib/voiceRecordingStore";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  pushThreadEvent,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { trackPendingWorkspaceDefault } from "~/lib/draftWorkspaceDefaults";
import { act, stubGlobal } from "../../test/render";

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  await using _app = await openApp(`/draft/${draftId}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it("a first New worktree send reaches launch while Git status is pending", async () => {
  using _environment = installFakeEnvironment([]);
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  const draftId = DraftId.make("draft-git-status-pending");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-git-status-pending"),
      envMode: "worktree",
      workspaceExplicit: true,
    });
  await using _app = await openApp(`/draft/${draftId}`);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("Start without waiting for status");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  expect(launch.calls[0]?.workspaceStrategy).toEqual({ type: "worktree" });
  const projectCheck = page.getByText("Check project and base branch", { exact: true }).first();
  await expect.element(projectCheck).toBeVisible();
  const setup = page.getByRole("region", { name: "Worktree setup" });
  await expect.element(setup.getByText("Check out files")).toBeVisible();
  await expect.element(setup.getByText("Start agent")).toBeVisible();
  await userEvent.click(setup.getByRole("button", { name: "Details" }));
  await expect.element(setup.getByText("Project", { exact: true })).toBeVisible();
  launch.release();
  await expect.element(projectCheck).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("Start without waiting for status");
});

it("reports a first send that stopped because the user left, and keeps the draft", async () => {
  using _environment = installFakeEnvironment([]);
  const workspace = Promise.withResolvers<{
    envMode: "local" | "worktree";
    startFromOrigin: boolean;
  }>();
  // A worktree launch waits for the project's layout commands.
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  const draftId = DraftId.make("draft-leave-after-send");
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const other = threadWithHistory("leave-after-send-other", 1);
  useComposerDraftStore.getState().setProjectDraftThreadId(projectRef, draftId, {
    threadId: ThreadId.make("thread-leave-after-send"),
    envMode: "local",
  });
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  const launch = vi.fn(() => Effect.never);
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, launch);
  await using app = await openApp(`/draft/${draftId}`);
  trackPendingWorkspaceDefault(
    draftId,
    projectRef,
    { envMode: "local", startFromOrigin: false },
    workspace.promise,
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("send after leaving");
  await userEvent.keyboard("{Enter}");
  await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
  await vi.waitFor(() =>
    expect(app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${other.id}`),
  );
  workspace.resolve({ envMode: "worktree", startFromOrigin: false });
  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Open draft", exact: true }));
  await expect.element(editor).toHaveTextContent("send after leaving");
  expect(launch).not.toHaveBeenCalled();

  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
  await expect.element(page.getByText("Message not sent")).not.toBeInTheDocument();
});

it("a waiting send follows Auto balance to another machine, but not a project switch", async () => {
  const other = EnvironmentId.make("environment-render-other");
  using _environment = installFakeEnvironment([], {
    extraProjects: [{ id: ProjectId.make("project-docs"), title: "docs" }],
    repositoryIdentity: {
      canonicalKey: "github.com/render/render",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/render/render",
      },
    },
  });
  let busy = other;
  let reading: Promise<unknown> = Promise.resolve();
  using _resources = answerRpc(WS_METHODS.serverGetHostResources, (_input, environmentId) =>
    Effect.promise(() => reading).pipe(
      Effect.as({
        sampledAt: 0,
        cpuUtilization: environmentId === busy ? 0.9 : 0.1,
        cpuCount: 8,
        availableMemoryBytes: 8_000,
        totalMemoryBytes: 16_000,
      }),
    ),
  );
  const launchedOn: EnvironmentId[] = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (_input, environmentId) => {
    launchedOn.push(environmentId);
    return Effect.never;
  });
  const draftId = DraftId.make("draft-auto-moves");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-auto-moves"),
      envMode: "local",
      workspaceExplicit: true,
    });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    await runAtomCommand(appAtomRegistry, environmentCatalog.remove, other);
  });
  await using app = await openApp(`/draft/${draftId}`);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    loadBalancingEnabled: true,
  });
  const connectionId = "bearer:other";
  await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.register,
    new BearerConnectionRegistration({
      target: new BearerConnectionTarget({ environmentId: other, label: "Other", connectionId }),
      profile: new BearerConnectionProfile({
        connectionId,
        environmentId: other,
        label: "Other",
        httpBaseUrl: "http://other.test",
        wsBaseUrl: "ws://other.test",
      }),
      credential: new BearerConnectionCredential({ token: "token" }),
    }),
  );
  const draft = () => useComposerDraftStore.getState().getDraftSession(draftId);
  await vi.waitFor(() => expect(draft()?.loadBalancedEnvironmentId).toBe(ENVIRONMENT_ID));
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await insertText("run where there is room");
  busy = ENVIRONMENT_ID;
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launchedOn).toEqual([other]));
  expect(page.getByText("Message not sent").query()).toBeNull();

  using _files = answerRpc(WS_METHODS.projectsReadFile, () =>
    Effect.succeed({
      relativePath: "t3.json",
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    }),
  );
  const projectRef = scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID);
  const store = useComposerDraftStore.getState();
  const changedNotice = page.getByText(/^Draft changed while preparing this message/);
  for (const wait of ["pick", "base"] as const) {
    const switched = DraftId.make(`draft-project-switch-${wait}`);
    const loaded = Promise.withResolvers<void>();
    store.setProjectDraftThreadId(projectRef, switched, {
      threadId: ThreadId.make(`thread-project-switch-${wait}`),
      envMode: "worktree",
      workspaceExplicit: true,
      environmentSelection: "auto",
      loadBalancedEnvironmentId: ENVIRONMENT_ID,
    });
    // A model picked by hand moves along, so the switch itself is no edit.
    store.setModelSelection(
      switched,
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      { explicit: true },
    );
    const listRefs = vi.fn((_input: never, _environmentId: EnvironmentId) =>
      Effect.promise(() => loaded.promise).pipe(Effect.as({ refs: [] })),
    );
    using _refs = answerRpc(WS_METHODS.vcsListRefs, listRefs);
    if (wait === "pick") reading = loaded.promise;
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId: switched } });
    await expect.element(editor).toHaveTextContent("");
    await userEvent.click(editor);
    await insertText("start in the right place");
    await userEvent.keyboard("{Enter}");
    if (wait === "base")
      await vi.waitFor(() => expect(listRefs).toHaveBeenCalledWith(expect.anything(), other));
    await userEvent.click(page.getByRole("combobox", { name: "render" }));
    await userEvent.click(page.getByRole("option", { name: /docs\s*On / }));
    await vi.waitFor(() => expect(store.getDraftSession(switched)?.environmentId).toBe(other));
    loaded.resolve();
    // The message was meant for the first project, so nothing may start in the picked one.
    await expect.element(changedNotice).toBeVisible();
    expect(launchedOn).toEqual([other]);
  }
});

it.each(["image only", "text with an image"] as const)(
  "a failed first send (%s) keeps the new draft and lets the user copy any failed message text",
  async (kind) => {
    using _environment = installFakeEnvironment([]);
    const slug = kind.replaceAll(" ", "-");
    const draftId = DraftId.make(`draft-${slug}-refused`);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make(`thread-${slug}-refused`),
      });
    // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
    using launch = holdRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.fail(new LaunchRefused()),
    );
    await using _app = await openApp(`/draft/${draftId}`);
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    // The send needs the project, which arrives with the shell snapshot.
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    // Each case starts blank, so the pasted image sits beside the text rather than inline.
    expect(editor.element().textContent).toBe("");
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    if (kind === "text with an image") await insertText("Describe this");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
    await userEvent.keyboard("next draft");
    await expect.element(editor).toHaveTextContent("next draft");
    launch.release();

    await expect.element(page.getByText("Message not sent")).toBeVisible();
    await expect.element(editor).toHaveTextContent("next draft");
    if (kind === "image only") {
      // With no text there is nothing to copy.
      expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
      return;
    }

    const copied = new DataTransfer();
    using _copyText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        copied.setData("text/plain", text);
      });
    using _copy = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type.startsWith("image/")) copied.items.add(new File([blob], "shot.png", { type }));
          else copied.setData(type, await blob.text());
        }
      }
    });
    await page.getByRole("button", { name: "Copy message", exact: true }).click();
    await vi.waitFor(() => expect(copied.getData("text/plain")).toContain("Describe this"));
    await editor.click();
    await act(() =>
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: copied, bubbles: true, cancelable: true }),
        ),
    );
    expect(editor.element().textContent).toContain("Describe this");
    await vi.waitFor(() =>
      expect(page.getByRole("img", { name: "shot.png" }).elements()).toHaveLength(1),
    );
  },
);

it.each(["new", "existing"] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    const thread = threadWithHistory(`upload-wait-${kind}`, 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    using _environment = installFakeEnvironment(kind === "existing" ? [thread, other] : [other], {
      acceptCommands: true,
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    await using app = await openApp(
      kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`,
    );
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await userEvent.keyboard("check image{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");

    // Typing disarms the queued send and keeps the edit.
    await userEvent.keyboard(" now");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("check image now");

    // Enter arms again; Esc cancels cleanly.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();

    // Enter arms again; leaving the thread still sends once the image is ready.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();

    compressed.resolve();
    await vi.waitFor(() => {
      if (kind === "new") {
        expect(launch.calls).toHaveLength(1);
      } else {
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
          }),
        );
      }
    });
    launch.release();
  },
);

it("a file picked after the phone composer collapses still attaches", async () => {
  const thread = threadWithHistory("thread-40993", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(390, 844);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();

  // Opening the native picker blurs the editor, which collapses the phone composer.
  (editor.element() as HTMLElement).blur();
  await expect.element(page.getByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
  const files = new DataTransfer();
  files.items.add(new File([PNG], "picked.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("img", { name: "picked.png" })).toBeVisible();
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  await using _app = await openApp(`/draft/${draftId}`);
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

// regression: #52584 "Ask a question" left the caret before the pull request chip, so `/` opened no menu
it("a draft opened with a pull request chip starts with the caret after the chip", async () => {
  using _environment = installFakeEnvironment([]);
  await using app = await openApp("/");
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // Mirrors "Ask a question": open a new draft, then write the handoff once navigation resolves.
  const draftId = DraftId.make("draft-52584");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-52584"),
    });
  await act(async () => {
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId } });
    writeHandoffToComposer(
      draftId,
      buildAskAboutPullRequestHandoff({
        number: 7,
        title: "Change README",
        url: "https://github.com/acme/widgets/pull/7",
        headBranch: "feature",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      }),
    );
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor.getByRole("button", { name: /#7/ })).toBeVisible();
  await expect.element(editor).toHaveFocus();

  await insertText("/");
  // Typed text belongs after the chip; before it, `/` touches the chip's link and reads as a path.
  await vi.waitFor(() => expect(editor.element().textContent?.trimEnd().endsWith("/")).toBe(true));
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it("a send leaves a queued message alone that was opened for an edit before it ended", async () => {
  const history = threadWithHistory("rejected-send-edit", 1);
  const queuedRun = {
    ...history.runs[0]!,
    id: RunId.make("queued-run"),
    ordinal: 2,
    userMessageId: MessageId.make("queued-user"),
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  };
  const thread = { ...history, runs: [...history.runs, queuedRun] };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt");
  // The send waits for this image, so it clears its draft after the edit opened.
  const image = { id: "image", name: "shot.png", file: new File([PNG], "shot.png"), hidden: false };
  const draftKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  addPreparingComposerImages(draftKey, [image]);
  await userEvent.keyboard("{Enter}");
  await userEvent.click(page.getByLabelText("Edit queued message"));
  // The placeholder of a queued run whose message is not loaded.
  await expect.element(editor).toHaveTextContent("Queued message");
  removePreparingComposerImages(draftKey, new Set([image.id]));
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );

  await rejectPendingCommand("The message was refused.");
  await expect.element(page.getByText("The message was refused.")).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queued-run.edit", text: "Queued message" }),
    ),
  );
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("Escape in the empty composer shows Stop as Stopping, like a click", async () => {
  const history = threadWithHistory("stopping", 1);
  const runningRun = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [runningRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: expect.stringMatching(/^(thread\.stop|run\.interrupt)$/) }),
    ),
  );
  // The accepted interrupt's events never arrive, so the run stays active, as it does while
  // the provider is still stopping.
  await expect
    .element(page.getByRole("button", { name: "Stopping" }), { timeout: 2_000 })
    .toBeDisabled();
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("side-attachments", 1);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page.getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await expect.element(sideChatTabs).toHaveLength(openTabs);
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
});

it("/fork from the command menu leaves a draft with an image alone, as sending /fork does", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("fork-attachments", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await insertText("/fork");
  await userEvent.click(page.getByText("/fork", { exact: true }).last());

  await expect
    .poll(() => dispatchedCommands().filter((command) => command.type === "thread.fork"), {
      timeout: 1_000,
    })
    .toHaveLength(0);
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
});

it("/side in a thread pop-out starts nothing and keeps the draft", async () => {
  const thread = threadWithHistory("side-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const prompt = "/side what is this?";
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const send = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(button?.disabled).toBe(false);
    return button!;
  });
  send.click();

  // The text once went to the thread as an ordinary message.
  await vi.waitFor(() =>
    expect(`${document.body.textContent}${popout.body.textContent}`).toContain(
      "Side chat not started",
    ),
  );
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  expect(readComposerDraftPrompt(threadRef)).toBe(prompt);
});

it("returns focus to the pop-out composer when one of its menus closes", async () => {
  const thread = threadWithHistory("menu-focus-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popoutWindow = threadPopoutWindow(threadRef)!;
  const popout = popoutWindow.document;
  const trigger = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[aria-label="GPT-5.4"]');
    expect(button).not.toBeNull();
    return button!;
  });
  // The main window keeps focus on its own field while the user works in the pop-out.
  const mainInput = document.body.appendChild(document.createElement("input"));
  using _mainInput = { [Symbol.dispose]: () => mainInput.remove() };
  mainInput.focus();

  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
  await act(async () => {
    popout.activeElement?.dispatchEvent(
      new PopoutKeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });

  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await vi.waitFor(() =>
    expect(popout.activeElement?.getAttribute("contenteditable")).toBe("true"),
  );
});

it("copies selected Markdown and user context chips in a thread pop-out", async () => {
  const baseThread = threadWithHistory("copy-popout", 1);
  const messageContext = buildMessageContext({
    terminalContexts: [
      {
        id: "term-popout-1",
        threadId: baseThread.id,
        createdAt: "2026-01-01T00:00:00.000Z",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 2,
        text: "echo popout-context-ok",
      },
    ],
    reviewComments: [],
    previewAnnotations: [],
  })!;
  const terminalRecord = messageContext.records[0]!;
  const userMessageText = `Check ${formatComposerContextReference(terminalRecord)} please`;
  const firstUserItem = baseThread.items[0]!;
  const thread = {
    ...baseThread,
    items: [
      firstUserItem.type === "user_message"
        ? { ...firstUserItem, text: userMessageText, context: messageContext }
        : firstUserItem,
      ...baseThread.items.slice(1),
    ],
  };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const answer = `Answer 0 for ${thread.id}.`;
  await expect.element(page.getByText(answer)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const paragraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find((p) => p.textContent === answer);
    expect(match).toBeDefined();
    return match!;
  });
  const range = popout.createRange();
  range.selectNodeContents(paragraph);
  const selection = popout.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const clipboardData = new DataTransfer();
  paragraph.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, clipboardData }));

  // The handler once read the main window's selection and left the copy to the browser.
  expect(clipboardData.getData("text/plain")).toBe(answer);

  // Context chips were dropped because the handler read the main window's empty selection.
  window.getSelection()?.removeAllRanges();
  const userParagraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find(
      (p) => p.textContent?.includes("Check") && p.textContent?.includes("please"),
    );
    expect(match).toBeDefined();
    return match!;
  });
  const userRange = popout.createRange();
  userRange.selectNodeContents(userParagraph);
  selection.removeAllRanges();
  selection.addRange(userRange);
  const userClipboardData = new DataTransfer();
  userParagraph.dispatchEvent(
    new ClipboardEvent("copy", {
      bubbles: true,
      cancelable: true,
      clipboardData: userClipboardData,
    }),
  );

  expect(userClipboardData.getData("text/plain")).toBe(userMessageText);
  // Chips are buttons, which the rich text copy drops as controls.
  const pasted = new DOMParser().parseFromString(
    userClipboardData.getData("text/html"),
    "text/html",
  );
  expect(pasted.body.textContent).toBe(`Check ${terminalRecord.label} please`);
  expect(pasted.querySelector("button, svg")).toBeNull();
  expect(
    decodeComposerContextFragment(userClipboardData.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME))
      ?.records,
  ).toEqual([terminalRecord]);
});

it("accepts a suggested prompt when clicking the Tab hint", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-desktop-suggestion", 1);
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId: thread.runs[0]!.id, text: "Run the checks" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  await page.viewport(1280, 800);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toHaveTextContent("Run the checks");
});

it("shows and accepts a suggested prompt on touch-only iPad and collapsed phone composers", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-touch-suggestion", 1);
  const runId = thread.runs[0]!.id;
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId, text: "Check the touch composer tests" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  const realMatchMedia = window.matchMedia.bind(window);
  using _touchOnly = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query === "(any-pointer: fine)" || query === "(pointer: coarse)") {
      return {
        matches: query === "(pointer: coarse)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as MediaQueryList;
    }
    return realMatchMedia(query);
  });
  await page.viewport(390, 844);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);

  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  // Collapsed phone composer surfaces the suggestion before expanding.
  await expect
    .element(page.getByRole("button", { name: "Expand composer" }))
    .toHaveTextContent("Check the touch composer tests");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));

  // At iPad width with no fine pointer, the expanded composer shows and accepts the suggestion.
  await page.viewport(820, 1180);
  await expect.element(page.getByText(/Check the touch composer tests/)).toBeVisible();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
});

it("pastes oversized local files as path chips in full access and keeps the limit error otherwise", async () => {
  const thread = threadWithHistory("oversized-local-paste", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await insertText("extract this OLD please");
  await userEvent.keyboard(
    "{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}",
  );

  const archive = new File(["x"], "Fight Night Round 3 (USA).7z", {
    type: "application/x-7z-compressed",
  });
  Object.defineProperty(archive, "size", { value: 51 * 1024 * 1024 });
  const dispatchFilePaste = (files: File[]) => {
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        types: ["Files", "text/plain"],
        files,
        items: files.map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        })),
        getData: (format: string) =>
          format === "text/plain" ? files.map((file) => file.name).join("\n") : "",
      },
    });
    editor.element().dispatchEvent(event);
  };

  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }

  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "extract this [Fight Night Round 3 (USA).7z](/tmp/Fight%20Night%20Round%203%20%28USA%29.7z) please",
      }),
    ),
  );

  // Mixed ordinary-file + oversized local paste mid-prompt keeps both chips together at the caret.
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await userEvent.click(editor);
  await insertText("check this please");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}");
  const note = new File(["hello"], "note.txt", { type: "text/plain" });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([note, archive]);
    });
  }
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toMatch(
      /^check this \[note\.txt\]\(t3-context:\/\/v1\/file\/[^)]+\) \[Fight Night Round 3 \(USA\)\.7z\]\(\/tmp\/Fight%20Night%20Round%203%20%28USA%29\.7z\) please$/,
    ),
  );
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
  });

  // On a WSL local backend, Windows paths convert before insertion.
  {
    const toLocalBackendPath = vi.fn(async (_backendId: string, windowsPath: string) =>
      windowsPath.replace(/^C:\\Users\\test\\/, "/mnt/c/Users/test/").replaceAll("\\", "/"),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [{ id: "primary", runningDistro: "Ubuntu" }],
      getPathForFile: (file: File) => `C:\\Users\\test\\${file.name}`,
      toLocalBackendPath,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
    expect(toLocalBackendPath).toHaveBeenCalledWith(
      "primary",
      "C:\\Users\\test\\Fight Night Round 3 (USA).7z",
    );
    await expect
      .element(
        page.getByRole("button", {
          name: "Preview /mnt/c/Users/test/Fight Night Round 3 (USA).7z",
        }),
      )
      .toBeVisible();
  }

  // Outside full access, the same local file still hits the attachment size limit error.
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().setRuntimeMode(threadRef, "approval-required");
  });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }
  await expect.element(page.getByText(/exceeds the .* attachment limit\./)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .not.toBeInTheDocument();
});

it("opening the right panel keeps the chat on screen", async () => {
  const thread = threadWithHistory("thread-panel", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  act(() => useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "diff"));

  // The chat once rendered forever here, and the app's error screen replaced both.
  await vi.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")).toHaveTextContent("Diff"),
  );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

it("leaves a deleted thread's link when the environment has no other threads", async () => {
  const deleted = { ...threadWithHistory("thread-deleted", 1), deleted: true as const };
  using _environment = installFakeEnvironment([deleted]);
  await page.viewport(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const leftDeletedThread = Promise.withResolvers<string>();
  await using _app = await openApp(deletedPath, ({ history }) => {
    const unsubscribe = history.subscribe(() => {
      if (history.location.pathname === deletedPath) return;
      unsubscribe();
      leftDeletedThread.resolve(history.location.pathname);
    });
  });

  expect(await leftDeletedThread.promise).toBe("/");
});

it("a delegated thread names its source by the environment's current name in both places", async () => {
  // The source was renamed after it delegated, and this client is connected to it.
  const delegated = {
    ...threadWithHistory("thread-delegated", 1),
    linkOrigin: { sessionId: "session-source", label: "T3 Code · old-name", access: "full-access" },
    delegatedFrom: {
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("parent"),
      title: "Parent",
    },
  } as const;
  using _environment = installFakeEnvironment([delegated]);
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${delegated.id}`);

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /), { timeout: 5_000 })
    .toHaveTextContent("From Render scenarios");
});

it.each([
  ["its file finishes uploading", true],
  ["the thread's earlier command is answered", false],
])("a sent message keeps its prompt in the saved draft until %s", async (_until, hasFile) => {
  const thread = threadWithHistory(hasFile ? "thread-56383" : "thread-behind-command", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.visit",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // The upload never finishes, as on a slow link when the page reloads.
  using _send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  if (hasFile) {
    const input = document.querySelector<HTMLInputElement>(
      'form[data-chat-composer-form] input[type="file"]',
    );
    const files = new DataTransfer();
    files.items.add(new File(["step 1 took 9s\n"], "build.log", { type: "text/plain" }));
    input!.files = files.files;
    input!.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(page.getByText("build.log").first()).toBeVisible();
    await userEvent.click(editor);
  }
  await insertText("Summarise the slowest steps");
  await userEvent.keyboard("{Enter}");
  // The composer is empty again; a reload must still bring back the unsent prompt.
  await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe(""));
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  expect(readComposerDraftPrompt(threadRef)).toContain("Summarise the slowest steps");
});

it("recovers a saved voice recording from IndexedDB when reloaded mid-upload", async () => {
  const thread = threadWithHistory("thread-voice-reload", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const recording = new File([new Uint8Array(32_044)], "recording-1700000000000.wav", {
    type: "audio/wav",
  });
  saveVoiceRecording(recording);
  using _cleanup = { [Symbol.dispose]: () => forgetVoiceRecording(recording.name) };
  await vi.waitFor(async () =>
    expect(
      await readVoiceRecording({ name: recording.name, sizeBytes: recording.size }),
    ).not.toBeNull(),
  );

  useComposerDraftStore.getState().addFiles(threadRef, [
    {
      type: "file",
      id: "voice-reload-1",
      name: recording.name,
      mimeType: "audio/wav",
      sizeBytes: recording.size,
      file: recording,
    },
  ]);
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  const hydrated = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
  expect(hydrated && composerFileNeedsReattach(hydrated)).toBe(true);

  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  await vi.waitFor(() => {
    const recovered = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
    expect(recovered?.file).toBeInstanceOf(File);
    expect(recovered?.uploadedAttachmentId).toBe("upload-1");
  });
  await expect.element(page.getByText("Attach again")).not.toBeInTheDocument();
});

// regression: #57058 clicking the open thread's sidebar row again left focus on the row
it("clicking the open thread's sidebar row again keeps the composer ready to type", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("refocus-alpha", 1);
  const beta = threadWithHistory("refocus-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${alpha.id}`);
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  await expect.element(betaRow).toBeVisible();

  await userEvent.click(betaRow);
  await vi.waitFor(() => expect(app.router.state.location.pathname).toContain(beta.id));
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
});

it("F2 right after clicking the open thread's sidebar row still starts its rename", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("rename-alpha", 1);
  const beta = threadWithHistory("rename-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${beta.id}`);
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
  const focusedKeys: string[] = [];
  const recordKey = (event: Event) => {
    if (event instanceof KeyboardEvent) focusedKeys.push(event.key);
  };
  editor.element().addEventListener("keydown", recordKey);
  await userEvent.keyboard("{F2}");
  editor.element().removeEventListener("keydown", recordKey);
  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${betaKey}"] input`)).toHaveFocus(),
  );
  // The focused surface (a terminal, when one has focus) must not also receive the F2.
  expect(focusedKeys).toEqual([]);
});

it("a confirmed sidebar rename shows the new title while the server is saving it", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("rename-pending", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.metadata.update",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const threadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  const row = await vi.waitFor(() => {
    const element = document.querySelector<HTMLElement>(
      `[role="button"][data-sidebar-row="${threadKey}"]`,
    );
    expect(element).not.toBeNull();
    return element!;
  });
  await userEvent.click(page.elementLocator(row));
  await userEvent.keyboard("{F2}");
  const input = await vi.waitFor(() => {
    const element = document.querySelector<HTMLInputElement>(
      `[data-sidebar-row="${threadKey}"] input`,
    );
    expect(element).toHaveFocus();
    return element!;
  });
  await userEvent.fill(page.elementLocator(input), "Deployment tasks");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("thread.metadata.update"),
  );

  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${threadKey}"] input`)).toBeNull(),
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).toContain(
    "Deployment tasks",
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).not.toContain(
    thread.title,
  );
});

it("/fork in an embedded side chat forks from its last completed response", async () => {
  await page.viewport(1400, 900);
  const parent = threadWithHistory("parent-fork", 1);
  const sideChat = { ...threadWithHistory("side-fork", 1), sideChatOf: parent.id };
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const sideChatRef = scopeThreadRef(ENVIRONMENT_ID, sideChat.id);
  using _environment = installFakeEnvironment([parent, sideChat], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${parent.id}`);
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));
  await expect.element(page.getByText(`Answer 0 for ${sideChat.id}.`)).toBeVisible();

  const sideEditor = page.getByTestId("side-thread-pane").getByTestId("composer-editor");
  await userEvent.click(sideEditor);
  await insertText("/fork");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(
      dispatchedCommands().find((command) => command.type === "thread.fork"),
      "side chat /fork dispatches thread.fork",
    ).toEqual(
      expect.objectContaining({
        sourceThreadId: sideChat.id,
        sourcePoint: { type: "run", runId: sideChat.runs[0]!.id },
      }),
    );
  });
  await expect
    .element(page.getByRole("textbox", { name: `Message ${sideChat.title} fork`, exact: true }))
    .toBeVisible();
  expect(readComposerDraftPrompt(sideChatRef)).toBe("");
});

it("a model picked for an existing thread reaches the server before any message is sent", async () => {
  const stored = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const thread = { ...threadWithHistory("thread-model-pick", 1), modelSelection: stored };
  const aliasThread = {
    ...threadWithHistory("thread-model-alias", 1),
    modelSelection: { ...stored, model: "gpt-5-codex" },
  };
  using _environment = installFakeEnvironment([thread, aliasThread], { acceptCommands: true });
  await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText("Answer 0 for thread-model-pick.")).toBeVisible();

  const modelSets = () =>
    dispatchedCommands().filter((command) => command.type === "thread.model-selection.set");

  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  await vi.waitFor(() =>
    expect(modelSets()).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      }),
    ]),
  );

  // A thread stored under an alias keeps its options when its canonical model is picked.
  await userEvent.keyboard("{Escape}");
  await app.router.navigate({ href: `/${ENVIRONMENT_ID}/${aliasThread.id}` });
  await expect.element(page.getByText("Answer 0 for thread-model-alias.")).toBeVisible();
  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await vi.waitFor(() =>
    expect(modelSets().at(-1)).toEqual(
      expect.objectContaining({ threadId: aliasThread.id, modelSelection: stored }),
    ),
  );
});

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

/** A Claude thread whose 250k-token context went cold long ago, with its native thread kept for handoff. */
function coldClaudeThread(threadId = "thread-claude") {
  const thread = threadWithHistory(threadId, 3, {
    instanceId: CLAUDE,
    model: "claude-opus-4-6",
  });
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread-claude"),
    driver: CLAUDE_DRIVER,
    providerInstanceId: CLAUDE,
    providerSessionId: null,
    appThreadId: thread.id,
    ownerNodeId: null,
    nativeThreadRef: { driver: CLAUDE_DRIVER, nativeId: "native-claude", strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 3,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: { usedTokens: 250_000, maxTokens: 1_000_000 },
    nativeMetadata: null,
    goal: null,
    createdAt: at,
    updatedAt: at,
  };
  return { ...thread, providerThreads: [providerThread] };
}

it("sends a Codex follow-up on a cold Claude thread without compacting first", async () => {
  const thread = coldClaudeThread();
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CLAUDE_PROVIDER, CODEX_PROVIDER],
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 2 for ${thread.id}.`)).toBeVisible();
  const compactAndSend = page.getByRole("button", { name: "Compact and send" });
  await expect.element(compactAndSend).toBeVisible();

  await page.getByRole("button", { name: "Claude Opus 4.6", exact: true }).click();
  // The picker lists only the active provider's models until you search.
  await userEvent.type(page.getByPlaceholder("Search models..."), "GPT-5.4");
  await page.getByRole("option", { name: "GPT-5.4", exact: false }).click();
  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
  await expect.element(compactAndSend).not.toBeInTheDocument();
  // Picking a model leaves the composer's settings menu open.
  await userEvent.keyboard("{Escape}");

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.type(editor, "keep going");
  await userEvent.keyboard("{Enter}");

  const messages = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch"
        ? [{ text: command.text, instanceId: command.modelSelection?.instanceId }]
        : [],
    );
  const sent = { text: "keep going", instanceId: CODEX_PROVIDER.instanceId };
  await vi.waitFor(() => expect(messages()).toContainEqual(sent));
  expect(messages()).toEqual([sent]);
});

async function openBootstrapThread(codex: Record<string, unknown>) {
  const thread = { ...threadWithHistory("thread-bootstrap", 0), title: "New thread" };
  await using stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment([thread], { providers: [codex, CLAUDE_PROVIDER], acceptCommands: true }),
  );
  stack.use(await openApp(`/${ENVIRONMENT_ID}/${thread.id}`));
  return stack.move();
}

// `t3` in a folder makes one empty thread there on Codex, whether or not Codex is installed.
it("the empty thread the server made on Codex uses the agent that is set up", async () => {
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    message: "Codex CLI (`codex`) is not installed or not on PATH.",
    setup: { canAuthenticate: true, canInstall: true },
  });

  await expect.element(page.getByRole("button", { name: /Opus 4\.6/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "GPT-5.4", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText(/Codex is not set up/)).not.toBeInTheDocument();

  // The first message goes to the agent the composer shows.
  const editor = page.getByTestId("composer-editor");
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("hello{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        modelSelection: expect.objectContaining({ instanceId: CLAUDE_PROVIDER.instanceId }),
      }),
    ),
  );
});

it("keeps Codex while it is still being checked", async () => {
  // The first status before a check reads as not installed, but is not known yet.
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
  });

  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
});

it("folds large logs containing thread links in both focused and redirected pastes", async () => {
  const thread = threadWithHistory("paste-thread-link", 1);
  using _environment = installFakeEnvironment([thread]);
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const log = "retrying build job\n".repeat(2_000);
  const pasteLog = (target: Element, environment: string) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/plain",
      `see https://app.t3.codes/threads/${environment}/${thread.id}\n${log}`,
    );
    target.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
  };
  pasteLog(editor.element(), ENVIRONMENT_ID);
  await expect.element(editor.getByText("pasted-text.txt")).toBeVisible();
  (editor.element() as HTMLElement).blur();
  pasteLog(document.body, "unavailable");
  await expect.element(editor.getByText("pasted-text-2.txt")).toBeVisible();
  expect(editor.element().textContent).not.toContain("retrying build job");
});

// ChatView calls this once per render, so its calls count the screen's renders.
vi.mock(import("~/components/ChatView.logic"), async (original) => {
  const logic = await original();
  return { ...logic, deriveTimelineWorking: vi.fn(logic.deriveTimelineWorking) };
});

it("a tool call's start and finish reach the timeline without rendering the chat screen", async () => {
  const history = threadWithHistory("tools", 1);
  const run = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [run] };
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  const command = (id: string, ordinal: number, status: "running" | "completed") =>
    pushThreadEvent({
      id: EventId.make(`event-${id}-${status}`),
      type: "turn-item.updated",
      threadId: thread.id,
      occurredAt: thread.items[0]!.updatedAt,
      payload: {
        ...thread.items[0]!,
        id: TurnItemId.make(id),
        ordinal,
        status,
        completedAt: status === "completed" ? thread.items[0]!.updatedAt : null,
        type: "command_execution",
        input: id === "warm-up" ? "pwd" : `ls ${id}`,
        output: "",
        exitCode: status === "completed" ? 0 : null,
      } as never,
    } as never);

  const delivered = () =>
    appAtomRegistry
      .get(
        environmentThreadDetails.quietVisibleTurnItemsAtom(
          scopeThreadRef(ENVIRONMENT_ID, thread.id),
        ),
      )
      .map((row) => [row.item.id, row.item.status]);
  // The first tool row releases what the open thread still holds; the count starts after it.
  command("warm-up", 2, "running");
  command("warm-up", 2, "completed");
  await vi.waitFor(() => expect(delivered()).toContainEqual(["warm-up", "completed"]));
  const renders = vi.mocked(deriveTimelineWorking);
  renders.mockClear();

  for (const [index, id] of ["first", "second"].entries()) {
    command(id, index + 3, "running");
    command(id, index + 3, "completed");
  }
  await vi.waitFor(() => expect(delivered()).toContainEqual(["second", "completed"]));
  await expect.element(page.getByText("Ran ls")).toBeVisible();
  expect(renders, "ChatView rendered for a tool status change").not.toHaveBeenCalled();
});

// regression: #65493
it("opening the sidebar sheet with its shortcut closes the composer model picker", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-65493", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(700, 800);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const trigger = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!trigger) throw new Error("composer model picker trigger missing");
  await userEvent.click(trigger);
  const search = page.getByPlaceholder("Search models...");
  await expect.element(search).toBeVisible();

  await userEvent.keyboard("{ControlOrMeta>}b{/ControlOrMeta}");
  await vi.waitFor(() =>
    expect(document.querySelector('[data-mobile="true"][data-open]')).not.toBeNull(),
  );
  await expect.element(search).not.toBeInTheDocument();
});

describe("right panel HTML keep-alive", () => {
  interface HtmlFrameStateReply {
    readonly id: string;
    readonly version: string;
    readonly title: string;
    readonly viewText: string;
    readonly page: string;
    readonly slider: string;
    readonly expanded: boolean;
    readonly scrollY: number;
  }

  function buildInteractiveHtmlUrl(id: string, version = "v1") {
    const html = `<!doctype html>
<html>
<head><style>body { margin: 0; font-family: sans-serif; } .spacer { height: 2000px; }</style></head>
<body>
  <h1 id="title">${id} (${version})</h1>
  <div id="view">Home</div>
  <button id="go-subpage" type="button">Go to Subpage 2</button>
  <details id="accordion"><summary>Toggle details</summary><p>Expanded body</p></details>
  <input id="slider" type="range" min="0" max="100" value="10" aria-label="Level" />
  <div class="spacer"></div>
  <script>
    let currentPage = "Home";
    parent.postMessage({ type: "html-keepalive-boot", id: ${JSON.stringify(id)}, version: ${JSON.stringify(version)} }, "*");
    document.getElementById("go-subpage").addEventListener("click", () => {
      currentPage = "Subpage 2";
      document.getElementById("view").textContent = currentPage;
    });
    window.addEventListener("message", (event) => {
      if (event.data?.type === "set-controls") {
        document.getElementById("slider").value = String(event.data.slider);
        document.getElementById("accordion").open = Boolean(event.data.expanded);
        window.scrollTo(0, Number(event.data.scrollY));
        parent.postMessage({ type: "html-keepalive-controls-set", id: ${JSON.stringify(id)} }, "*");
      }
      if (event.data === "report-state") {
        parent.postMessage({
          type: "html-keepalive-state",
          id: ${JSON.stringify(id)},
          version: ${JSON.stringify(version)},
          title: document.getElementById("title").textContent,
          viewText: document.getElementById("view").textContent,
          page: currentPage,
          slider: document.getElementById("slider").value,
          expanded: document.getElementById("accordion").open,
          scrollY: window.scrollY,
        }, "*");
      }
    });
  </script>
</body>
</html>`;
    // Trailing `#` keeps `?file-revision=...` query suffixes in the fragment instead of the HTML body.
    return `data:text/html;charset=utf-8,${encodeURIComponent(html)}#`;
  }

  function setupHtmlKeepAliveHarness(threadIds: ReadonlyArray<ThreadId>) {
    const prevExplorer = localStorage.getItem("t3code.fileExplorerOpen");
    localStorage.setItem("t3code.fileExplorerOpen", "false");
    const assetsBySuffix = new Map<string, { url: string; fileRevision?: string }>();
    const assetsByAttachmentId = new Map<string, string>();
    const assetRequests: Array<{ threadId?: string; path?: string; attachmentId?: string }> = [];
    const boots: Array<{ id: string; version: string }> = [];
    const states: HtmlFrameStateReply[] = [];
    const controlsAck = new Set<string>();
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "html-keepalive-boot") {
        boots.push({ id: event.data.id, version: event.data.version });
      } else if (event.data?.type === "html-keepalive-state") {
        states.push(event.data as HtmlFrameStateReply);
      } else if (event.data?.type === "html-keepalive-controls-set") {
        controlsAck.add(event.data.id);
      }
    };
    window.addEventListener("message", onMessage);

    const assetsRpc = answerRpc(
      WS_METHODS.assetsCreateUrl,
      (input: {
        resource: { _tag: string; threadId?: string; path?: string; attachmentId?: string };
      }) => {
        assetRequests.push({
          ...(input.resource.threadId !== undefined ? { threadId: input.resource.threadId } : {}),
          ...(input.resource.path !== undefined ? { path: input.resource.path } : {}),
          ...(input.resource.attachmentId !== undefined
            ? { attachmentId: input.resource.attachmentId }
            : {}),
        });
        if (input.resource._tag === "attachment" && input.resource.attachmentId) {
          const url = assetsByAttachmentId.get(input.resource.attachmentId);
          if (url) {
            return Effect.succeed({ relativeUrl: url, expiresAt: Number.MAX_SAFE_INTEGER });
          }
        }
        const path = input.resource.path ?? "";
        for (const [suffix, entry] of assetsBySuffix) {
          if (path.endsWith(suffix)) {
            return Effect.succeed({
              relativeUrl: entry.url,
              expiresAt: Number.MAX_SAFE_INTEGER,
              ...(entry.fileRevision !== undefined ? { fileRevision: entry.fileRevision } : {}),
            });
          }
        }
        return Effect.succeed({
          relativeUrl: "data:text/html,fallback#",
          expiresAt: Number.MAX_SAFE_INTEGER,
          fileRevision: "fallback",
        });
      },
    );

    const readFileRpc = answerRpc(WS_METHODS.projectsReadFile, (input: { relativePath: string }) =>
      Effect.succeed({
        relativePath: input.relativePath,
        contents: `// ${input.relativePath}\n`,
        byteLength: input.relativePath.length + 4,
        truncated: false,
        exists: true,
      }),
    );

    const readFrameState = async (iframe: HTMLIFrameElement, expectedId: string) => {
      const start = states.length;
      iframe.contentWindow!.postMessage("report-state", "*");
      return vi.waitFor(() => {
        const reply = states.slice(start).find((entry) => entry.id === expectedId);
        expect(reply).toBeDefined();
        return reply!;
      });
    };

    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);

    return {
      boots,
      controlsAck,
      assetRequests,
      readFrameState,
      registerFile(suffix: string, id: string, version = "v1", fileRevision = "rev-1") {
        assetsBySuffix.set(suffix, { url: buildInteractiveHtmlUrl(id, version), fileRevision });
      },
      registerAttachment(attachmentId: string, id: string, version = "v1") {
        assetsByAttachmentId.set(attachmentId, buildInteractiveHtmlUrl(id, version));
      },
      [Symbol.dispose]() {
        style.remove();
        window.removeEventListener("message", onMessage);
        assetsRpc[Symbol.dispose]();
        readFileRpc[Symbol.dispose]();
        for (const threadId of threadIds) {
          useRightPanelStore.getState().removeThread(scopeThreadRef(ENVIRONMENT_ID, threadId));
        }
        if (prevExplorer === null) localStorage.removeItem("t3code.fileExplorerOpen");
        else localStorage.setItem("t3code.fileExplorerOpen", prevExplorer);
      },
    };
  }

  it("preserves live HTML iframe state across thread switches (closed panel, empty launcher, different project/worktree, new draft, cold-loading thread, other HTML) without reloading", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await page.viewport(1400, 900);

    const otherProjectId = ProjectId.make("project-other-worktree");
    const threadA = threadWithHistory("html-ka-a", 1);
    const threadB = {
      ...threadWithHistory("html-ka-b", 1),
      projectId: otherProjectId,
      worktreePath: "/tmp/other-worktree",
    };
    const threadC = threadWithHistory("html-ka-c", 1);
    const threadD = threadWithHistory("html-ka-d", 1);
    const draftId = DraftId.make("draft-html-ka-visit");
    const draftThreadId = ThreadId.make("thread-draft-html-ka-visit");
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: draftThreadId,
      });
    using _cleanupDraft = {
      [Symbol.dispose]: () => {
        const store = useComposerDraftStore.getState();
        store.clearProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID));
        store.clearDraftThread(draftId);
      },
    };
    using _environment = installFakeEnvironment([threadA, threadB, threadC, threadD], {
      extraProjects: [{ id: otherProjectId, title: "other-project" }],
    });
    using harness = setupHtmlKeepAliveHarness([threadA.id, threadB.id, threadC.id, threadD.id]);
    harness.registerFile("/report.html", "alpha-report");
    harness.registerFile("/other.html", "delta-other");

    const refA = scopeThreadRef(ENVIRONMENT_ID, threadA.id);
    const refC = scopeThreadRef(ENVIRONMENT_ID, threadC.id);
    const refD = scopeThreadRef(ENVIRONMENT_ID, threadD.id);

    await using app = await openApp(`/${ENVIRONMENT_ID}/${threadA.id}`);
    await expect.element(page.getByText(`Answer 0 for ${threadA.id}.`)).toBeVisible();

    await act(() => {
      const store = useRightPanelStore.getState();
      store.openFile(refA, "report.html");
      // Thread C has the right panel open on the empty launcher (activeSurfaceId = null).
      store.show(refC);
      store.openFile(refD, "other.html");
    });

    await vi.waitFor(() =>
      expect(harness.boots.filter((boot) => boot.id === "alpha-report")).toHaveLength(1),
    );
    const iframeA = document.querySelector<HTMLIFrameElement>('iframe[title="report.html"]')!;
    expect(iframeA).not.toBeNull();
    // Security boundary: sandbox never grants allow-same-origin.
    expect(iframeA.getAttribute("sandbox")).toBe(
      "allow-scripts allow-forms allow-popups allow-downloads",
    );
    expect(iframeA.getAttribute("sandbox")).not.toContain("allow-same-origin");

    await page
      .frameLocator(page.getByTitle("report.html"))
      .getByRole("button", { name: "Go to Subpage 2" })
      .click();
    iframeA.contentWindow!.postMessage(
      { type: "set-controls", slider: 75, expanded: true, scrollY: 600 },
      "*",
    );
    await vi.waitFor(() => expect(harness.controlsAck.has("alpha-report")).toBe(true));

    // 1. Navigate to Thread B (different project/worktree, right panel CLOSED).
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${threadB.id}` });
    await expect.element(page.getByText(`Answer 0 for ${threadB.id}.`)).toBeVisible();
    expect(document.querySelector('iframe[title="report.html"]')).toBe(iframeA);

    // 2. Navigate to a New Draft route (unmounts server ChatView!).
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId } });
    await expect.element(page.getByTestId("composer-editor")).toBeVisible();
    expect(document.querySelector('iframe[title="report.html"]')).toBe(iframeA);

    // 3. Navigate to a cold-loading unlisted server thread route (temporarily removes ChatView!).
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/thread-cold-unlisted-ka` });
    expect(document.querySelector('iframe[title="report.html"]')).toBe(iframeA);

    // 4. Navigate to Thread C (right panel OPEN on empty launcher).
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${threadC.id}` });
    await expect.element(page.getByText("Open a surface")).toBeVisible();
    expect(document.querySelector('iframe[title="report.html"]')).toBe(iframeA);

    // 5. Navigate to Thread D (another HTML preview open concurrently).
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${threadD.id}` });
    await vi.waitFor(() =>
      expect(harness.boots.filter((boot) => boot.id === "delta-other")).toHaveLength(1),
    );
    expect(document.querySelector('iframe[title="report.html"]')).toBe(iframeA);

    // 6. Navigate back to Thread A: exact same iframe DOM node, zero reload, full JS/DOM state intact.
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${threadA.id}` });
    await expect.element(page.getByText(`Answer 0 for ${threadA.id}.`)).toBeVisible();
    expect(document.querySelector('iframe[title="report.html"]')).toBe(iframeA);
    expect(harness.boots.filter((boot) => boot.id === "alpha-report")).toHaveLength(1);
    expect(await harness.readFrameState(iframeA, "alpha-report")).toMatchObject({
      id: "alpha-report",
      page: "Subpage 2",
      viewText: "Subpage 2",
      slider: "75",
      expanded: true,
      scrollY: 600,
    });

    // Closing both open HTML tabs immediately unmounts their iframes.
    await act(() => {
      const store = useRightPanelStore.getState();
      store.closeSurface(refD, "file:other.html");
      store.closeSurface(refA, "file:report.html");
    });
    await vi.waitFor(() => expect(document.querySelectorAll("iframe")).toHaveLength(0));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-preview-panel-mode="inline"]')).toBeNull(),
    );
  });

  it("preserves workspace HTML and HTML attachments across same-thread tab switches without reloading", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await page.viewport(1400, 900);

    const thread = threadWithHistory("html-ka-same", 1);
    const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    using _environment = installFakeEnvironment([thread]);
    using harness = setupHtmlKeepAliveHarness([thread.id]);
    harness.registerFile("/guide.htm", "ws-guide");
    harness.registerAttachment("att-html-1", "att-widget");

    await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

    await act(() => {
      const store = useRightPanelStore.getState();
      store.openFile(ref, "guide.htm");
      store.openAttachment(ref, {
        type: "file",
        id: "att-html-1",
        name: "widget.html",
        mimeType: "text/html",
        sizeBytes: 128,
      });
      store.openFile(ref, "src/index.ts");
      store.open(ref, "diff");
      store.activateSurface(ref, "file:guide.htm");
    });

    await vi.waitFor(() =>
      expect(harness.boots.filter((boot) => boot.id === "ws-guide")).toHaveLength(1),
    );
    const wsIframe = document.querySelector<HTMLIFrameElement>('iframe[title="guide.htm"]')!;
    await page
      .frameLocator(page.getByTitle("guide.htm"))
      .getByRole("button", { name: "Go to Subpage 2" })
      .click();

    await act(() => useRightPanelStore.getState().activateSurface(ref, "attachment:att-html-1"));
    await vi.waitFor(() =>
      expect(harness.boots.filter((boot) => boot.id === "att-widget")).toHaveLength(1),
    );
    // Only the kept host authorizes the attachment URL (no duplicate request from AttachmentFilePreview).
    expect(
      harness.assetRequests.filter((request) => request.attachmentId === "att-html-1"),
    ).toEqual([expect.objectContaining({ attachmentId: "att-html-1" })]);
    const attIframe = document.querySelector<HTMLIFrameElement>('iframe[title="widget.html"]')!;
    await page
      .frameLocator(page.getByTitle("widget.html"))
      .getByRole("button", { name: "Go to Subpage 2" })
      .click();

    // Switch through non-HTML file tab, Diff tab, source-mode toggle, and right panel close/reopen.
    await act(() => useRightPanelStore.getState().activateSurface(ref, "file:src/index.ts"));
    await expect.element(page.getByRole("button", { name: "index.ts", exact: true })).toBeVisible();
    await act(() => useRightPanelStore.getState().activateSurface(ref, "diff"));
    await act(() => useRightPanelStore.getState().close(ref));
    await act(() => useRightPanelStore.getState().show(ref));

    // Return to workspace HTML, toggle to HTML source and back: neither workspace nor attachment HTML reloads.
    await act(() => useRightPanelStore.getState().activateSurface(ref, "file:guide.htm"));
    await userEvent.click(page.getByRole("button", { name: "Show HTML source" }));
    await expect.element(page.getByRole("button", { name: "Show rendered page" })).toBeVisible();
    // Both iframes stay parked (never unmounted) while viewing source.
    expect(document.querySelector('iframe[title="guide.htm"]')).toBe(wsIframe);
    expect(document.querySelector('iframe[title="widget.html"]')).toBe(attIframe);
    await userEvent.click(page.getByRole("button", { name: "Show rendered page" }));

    expect(document.querySelector('iframe[title="guide.htm"]')).toBe(wsIframe);
    expect(harness.boots.filter((boot) => boot.id === "ws-guide")).toHaveLength(1);
    expect(await harness.readFrameState(wsIframe, "ws-guide")).toMatchObject({
      page: "Subpage 2",
      viewText: "Subpage 2",
    });

    await act(() => useRightPanelStore.getState().activateSurface(ref, "attachment:att-html-1"));
    expect(document.querySelector('iframe[title="widget.html"]')).toBe(attIframe);
    expect(harness.boots.filter((boot) => boot.id === "att-widget")).toHaveLength(1);
    expect(await harness.readFrameState(attIframe, "att-widget")).toMatchObject({
      page: "Subpage 2",
      viewText: "Subpage 2",
    });

    // Periodic signed-URL refresh (e.g. 30-min bucket rotation) returning a different URL must not
    // reload or reset the already-loaded immutable HTML attachment iframe.
    harness.registerAttachment("att-html-1", "att-widget", "v1-reissued-bucket");
    await act(() => {
      appAtomRegistry.refresh(
        assetEnvironment.createUrl({
          environmentId: ENVIRONMENT_ID,
          input: {
            resource: {
              _tag: "attachment",
              attachmentId: "att-html-1",
              fileName: "widget.html",
              mimeType: "text/html",
              disposition: "inline",
            },
          },
        }),
      );
    });
    await vi.waitFor(() =>
      expect(
        harness.assetRequests.filter((request) => request.attachmentId === "att-html-1"),
      ).toHaveLength(2),
    );
    expect(document.querySelector('iframe[title="widget.html"]')).toBe(attIframe);
    expect(harness.boots.filter((boot) => boot.id === "att-widget")).toHaveLength(1);
    expect(await harness.readFrameState(attIframe, "att-widget")).toMatchObject({
      page: "Subpage 2",
      viewText: "Subpage 2",
    });
  });

  it("evicts the LRU HTML frame past capacity 5, keeps surviving siblings reload-free, and unmounts background closed tabs or deleted threads immediately", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await page.viewport(1400, 900);

    const threads = Array.from({ length: 6 }, (_, index) =>
      threadWithHistory(`html-ka-lru-${index + 1}`, 1),
    );
    const refs = threads.map((thread) => scopeThreadRef(ENVIRONMENT_ID, thread.id));
    using _environment = installFakeEnvironment(threads);
    using harness = setupHtmlKeepAliveHarness(threads.map((thread) => thread.id));

    for (const [index] of threads.entries()) {
      harness.registerFile(`/page-${index + 1}.html`, `lru-${index + 1}`);
    }

    await using app = await openApp(`/${ENVIRONMENT_ID}/${threads[0]!.id}`);
    await expect.element(page.getByText(`Answer 0 for ${threads[0]!.id}.`)).toBeVisible();

    await act(() => {
      const store = useRightPanelStore.getState();
      for (const [index, ref] of refs.entries()) {
        store.openFile(ref, `page-${index + 1}.html`);
      }
    });

    await vi.waitFor(() =>
      expect(harness.boots.filter((boot) => boot.id === "lru-1")).toHaveLength(1),
    );
    const iframe1 = document.querySelector<HTMLIFrameElement>('iframe[title="page-1.html"]')!;

    for (let i = 1; i < 5; i += 1) {
      await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${threads[i]!.id}` });
      await vi.waitFor(() =>
        expect(harness.boots.filter((boot) => boot.id === `lru-${i + 1}`)).toHaveLength(1),
      );
    }
    expect(document.querySelectorAll('iframe[title^="page-"]')).toHaveLength(5);

    // Re-visit thread 1 so thread 2 is LRU when thread 6 opens.
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${threads[0]!.id}` });
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${threads[5]!.id}` });
    await vi.waitFor(() =>
      expect(harness.boots.filter((boot) => boot.id === "lru-6")).toHaveLength(1),
    );

    expect(document.querySelectorAll('iframe[title^="page-"]')).toHaveLength(5);
    expect(document.querySelector('iframe[title="page-2.html"]')).toBeNull();
    expect(document.querySelector('iframe[title="page-1.html"]')).toBe(iframe1);
    for (const id of ["lru-1", "lru-3", "lru-4", "lru-5", "lru-6"]) {
      expect(harness.boots.filter((boot) => boot.id === id)).toHaveLength(1);
    }

    // Closing a background thread's HTML tab immediately unmounts its iframe.
    await act(() => useRightPanelStore.getState().closeSurface(refs[2]!, "file:page-3.html"));
    await vi.waitFor(() =>
      expect(document.querySelector('iframe[title="page-3.html"]')).toBeNull(),
    );
    expect(document.querySelectorAll('iframe[title^="page-"]')).toHaveLength(4);

    // Deleting a background thread immediately unmounts its iframe.
    await act(() => useRightPanelStore.getState().removeThread(refs[3]!));
    await vi.waitFor(() =>
      expect(document.querySelector('iframe[title="page-4.html"]')).toBeNull(),
    );
    expect(document.querySelectorAll('iframe[title^="page-"]')).toHaveLength(3);
  });

  it("pauses background workspace refetches while hidden, ignores unchanged signed URL renewals, and hot-reloads when the file changes on return", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await page.viewport(1400, 900);

    const threadA = threadWithHistory("html-ka-mut-a", 1);
    const threadB = threadWithHistory("html-ka-mut-b", 1);
    const refA = scopeThreadRef(ENVIRONMENT_ID, threadA.id);
    const refB = scopeThreadRef(ENVIRONMENT_ID, threadB.id);
    using _environment = installFakeEnvironment([threadA, threadB]);
    using harness = setupHtmlKeepAliveHarness([threadA.id, threadB.id]);
    harness.registerFile("/live.html", "live-page", "v1", "rev-1");

    await using app = await openApp(`/${ENVIRONMENT_ID}/${threadA.id}`);
    await expect.element(page.getByText(`Answer 0 for ${threadA.id}.`)).toBeVisible();

    await act(() => useRightPanelStore.getState().openFile(refA, "live.html"));
    await vi.waitFor(() =>
      expect(harness.boots.filter((boot) => boot.id === "live-page")).toHaveLength(1),
    );
    const iframeBefore = document.querySelector<HTMLIFrameElement>('iframe[title="live.html"]')!;
    await page
      .frameLocator(page.getByTitle("live.html"))
      .getByRole("button", { name: "Go to Subpage 2" })
      .click();

    const mutationIdOf = (ref: ReturnType<typeof scopeThreadRef>) =>
      appAtomRegistry.get(environmentThreadDetails.workspaceMutationIdAtom(ref));
    const pushCommandComplete = (thread: typeof threadA, id: string, ordinal: number) =>
      pushThreadEvent({
        id: EventId.make(`event-${id}`),
        type: "turn-item.updated",
        threadId: thread.id,
        occurredAt: thread.items[0]!.updatedAt,
        payload: {
          ...thread.items[0]!,
          id: TurnItemId.make(id),
          ordinal,
          status: "completed",
          completedAt: thread.items[0]!.updatedAt,
          type: "command_execution",
          input: `echo ${id}`,
          output: "",
          exitCode: 0,
        } as never,
      } as never);

    // Switch to Thread B and complete commands there; Thread A's hidden preview must not refetch.
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${threadB.id}` });
    await expect.element(page.getByText(`Answer 0 for ${threadB.id}.`)).toBeVisible();
    const requestCountBefore = harness.assetRequests.filter(
      (request) => request.threadId === threadA.id,
    ).length;
    const mutationB0 = mutationIdOf(refB);
    pushCommandComplete(threadB, "cmd-b-1", 3);
    pushCommandComplete(threadB, "cmd-b-2", 4);
    await vi.waitFor(() => expect(mutationIdOf(refB)).not.toBe(mutationB0));
    expect(harness.assetRequests.filter((request) => request.threadId === threadA.id).length).toBe(
      requestCountBefore,
    );

    // Return to Thread A and advance its workspaceMutationId while fileRevision stays "rev-1"
    // (simulating a signed URL renewal on an unchanged HTML file): must NOT reload the iframe.
    harness.registerFile("/live.html", "live-page", "v1-renewed", "rev-1");
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${threadA.id}` });
    await expect.element(page.getByText(`Answer 0 for ${threadA.id}.`)).toBeVisible();
    const mutationA0 = mutationIdOf(refA);
    const requestCountBeforeUnchanged = harness.assetRequests.filter(
      (request) => request.threadId === threadA.id,
    ).length;
    pushCommandComplete(threadA, "cmd-a-unchanged", 3);
    await vi.waitFor(() => expect(mutationIdOf(refA)).not.toBe(mutationA0));
    await vi.waitFor(() =>
      expect(
        harness.assetRequests.filter((request) => request.threadId === threadA.id).length,
      ).toBeGreaterThan(requestCountBeforeUnchanged),
    );
    expect(document.querySelector('iframe[title="live.html"]')).toBe(iframeBefore);
    expect(harness.boots.filter((boot) => boot.id === "live-page")).toHaveLength(1);
    expect(await harness.readFrameState(iframeBefore, "live-page")).toMatchObject({
      page: "Subpage 2",
      viewText: "Subpage 2",
    });

    // Now another thread sharing the same workspace modifies the HTML file on disk (fileRevision
    // advances "rev-1" -> "rev-2") with ZERO commands or Git commits on Thread A.
    // While hidden on Thread B, no v2 boot happens; returning to Thread A rechecks fileRevision
    // and hot-reloads to v2.
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${threadB.id}` });
    await expect.element(page.getByText(`Answer 0 for ${threadB.id}.`)).toBeVisible();
    harness.registerFile("/live.html", "live-page", "v2", "rev-2");
    pushCommandComplete(threadB, "cmd-b-shared-edit", 5);
    // Still hidden: no v2 boot until we switch back to Thread A.
    expect(harness.boots.some((boot) => boot.version === "v2")).toBe(false);

    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${threadA.id}` });
    await vi.waitFor(() =>
      expect(harness.boots.some((boot) => boot.id === "live-page" && boot.version === "v2")).toBe(
        true,
      ),
    );
    const activeIframeAfter = await vi.waitFor(() => {
      const frames = document.querySelectorAll<HTMLIFrameElement>('iframe[title="live.html"]');
      expect(frames).toHaveLength(1);
      return frames[0]!;
    });
    expect(await harness.readFrameState(activeIframeAfter, "live-page")).toMatchObject({
      version: "v2",
      title: "live-page (v2)",
    });
  });

  it("keeps live HTML iframe state across narrow-viewport sheet <-> maximized inline transitions and default open file explorer", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await page.viewport(760, 840);

    const threadA = threadWithHistory("html-ka-narrow-a", 1);
    const threadB = threadWithHistory("html-ka-narrow-b", 1);
    const refA = scopeThreadRef(ENVIRONMENT_ID, threadA.id);
    using _environment = installFakeEnvironment([threadA, threadB]);
    using harness = setupHtmlKeepAliveHarness([threadA.id, threadB.id]);
    // Override harness default to test with the default open file explorer enabled.
    localStorage.setItem("t3code.fileExplorerOpen", "true");
    harness.registerFile("/narrow.html", "narrow-page");

    await using app = await openApp(`/${ENVIRONMENT_ID}/${threadA.id}`);
    await expect.element(page.getByText(`Answer 0 for ${threadA.id}.`)).toBeVisible();

    await act(() => useRightPanelStore.getState().openFile(refA, "narrow.html"));
    await vi.waitFor(() =>
      expect(harness.boots.filter((boot) => boot.id === "narrow-page")).toHaveLength(1),
    );
    const iframe = document.querySelector<HTMLIFrameElement>('iframe[title="narrow.html"]')!;
    expect(iframe).not.toBeNull();
    // In narrow viewport, RightPanelSheet hosts the slot and lifts the kept HTML layer above the sheet.
    const slot = document.querySelector<HTMLElement>("[data-kept-html-preview-slot]")!;
    expect(slot).not.toBeNull();
    const sheetViewport = slot.closest<HTMLElement>('[data-slot="sheet-viewport"]');
    expect(sheetViewport).not.toBeNull();
    const host = document.querySelector<HTMLElement>("[data-kept-html-preview-host]")!;
    expect(host.dataset.keptHtmlPreviewActive).toBe("true");
    expect(Number(host.style.zIndex)).toBeGreaterThan(
      Number(getComputedStyle(sheetViewport!).zIndex),
    );
    expect(slot.getAttribute("aria-owns")).toBe(host.id);
    expect(host.getBoundingClientRect().width).toBeGreaterThan(0);

    // Clicking inside the lifted iframe works without dismissing the modal sheet.
    await page
      .frameLocator(page.getByTitle("narrow.html"))
      .getByRole("button", { name: "Go to Subpage 2" })
      .click();
    expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(refA)]?.isOpen).toBe(true);
    expect(await harness.readFrameState(iframe, "narrow-page")).toMatchObject({
      page: "Subpage 2",
      viewText: "Subpage 2",
    });

    // Keyboard Tab from the toolbar control before the slot enters the lifted iframe, and Shift+Tab exits cleanly back into the sheet.
    const sheetPopup = slot.closest<HTMLElement>('[data-slot="sheet-popup"]')!;
    expect(sheetPopup).not.toBeNull();
    const showSourceButton = page.getByRole("button", { name: "Show HTML source" }).element();
    expect(showSourceButton).toBeInstanceOf(HTMLElement);
    // Focus the last tabbable control immediately before the slot inside the sheet.
    const beforeSlotControls = Array.from(
      sheetPopup.querySelectorAll<HTMLElement>(
        'button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex="-1"]):not([data-base-ui-focus-guard])',
      ),
    ).filter(
      (node) =>
        Boolean(node.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING) &&
        node.checkVisibility({ visibilityProperty: true }),
    );
    const prevControl = beforeSlotControls.at(-1)!;
    expect(prevControl).toBeDefined();
    prevControl.focus();
    expect(document.activeElement).toBe(prevControl);

    await userEvent.tab();
    await vi.waitFor(() => expect(document.activeElement).toBe(iframe));
    await userEvent.tab({ shift: true });
    await vi.waitFor(() => expect(document.activeElement).toBe(prevControl));
    expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(refA)]?.isOpen).toBe(true);

    // Maximize switches from RightPanelSheet -> inline RightPanelTabs.
    await act(() => useRightPanelStore.getState().setMaximized(refA, true));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-preview-panel-mode="inline"]')).not.toBeNull(),
    );
    expect(document.querySelector('iframe[title="narrow.html"]')).toBe(iframe);
    expect(host.dataset.keptHtmlPreviewActive).toBe("true");
    expect(host.getBoundingClientRect().width).toBeGreaterThan(0);

    // Switch to another thread (unmaximized, panel closed) and back, then restore sheet mode.
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${threadB.id}` });
    await expect.element(page.getByText(`Answer 0 for ${threadB.id}.`)).toBeVisible();
    expect(document.querySelector('iframe[title="narrow.html"]')).toBe(iframe);
    expect(host.dataset.keptHtmlPreviewActive).toBe("false");

    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${threadA.id}` });
    // Returning to thread A restores its maximized inline preview before unmaximizing back to sheet mode.
    await vi.waitFor(() => {
      expect(document.querySelector('[data-preview-panel-mode="inline"]')).not.toBeNull();
      expect(host.dataset.keptHtmlPreviewActive).toBe("true");
    });
    await act(() => useRightPanelStore.getState().setMaximized(refA, false));
    await vi.waitFor(() =>
      expect(
        document
          .querySelector("[data-kept-html-preview-slot]")
          ?.closest('[data-slot="sheet-viewport"]'),
      ).not.toBeNull(),
    );

    expect(document.querySelector('iframe[title="narrow.html"]')).toBe(iframe);
    expect(host.dataset.keptHtmlPreviewActive).toBe("true");
    expect(host.getBoundingClientRect().width).toBeGreaterThan(0);

    // Closing and reopening the narrow sheet hides the lifted layer immediately and restores it without reloading.
    await act(() => useRightPanelStore.getState().close(refA));
    await vi.waitFor(() => expect(host.dataset.keptHtmlPreviewActive).toBe("false"));
    expect(document.querySelector('iframe[title="narrow.html"]')).toBe(iframe);

    await act(() => useRightPanelStore.getState().show(refA));
    await vi.waitFor(() => expect(host.dataset.keptHtmlPreviewActive).toBe("true"));
    expect(document.querySelector('iframe[title="narrow.html"]')).toBe(iframe);
    expect(host.getBoundingClientRect().width).toBeGreaterThan(0);
    expect(harness.boots.filter((boot) => boot.id === "narrow-page")).toHaveLength(1);
    expect(await harness.readFrameState(iframe, "narrow-page")).toMatchObject({
      page: "Subpage 2",
      viewText: "Subpage 2",
    });
  });

  it("re-claims and renders cleanly when closing the last HTML tab and reopening it during panel exit animation", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await page.viewport(1400, 900);

    const thread = threadWithHistory("html-ka-reopen", 1);
    const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
    using _environment = installFakeEnvironment([thread]);
    using harness = setupHtmlKeepAliveHarness([thread.id]);
    harness.registerFile("/reopen.html", "reopen-page");

    await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`, () => {
      __setClientSettingsForTests({
        ...DEFAULT_CLIENT_SETTINGS,
        onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
        panelAnimationDurationMs: 250,
      });
    });
    await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
    // Wait until AppSidebarLayout lifts its initial route paint suppression so exit animations are active.
    await vi.waitFor(() =>
      expect(document.querySelector('[data-panel-animations="true"]')).not.toBeNull(),
    );

    await act(() => useRightPanelStore.getState().openFile(ref, "reopen.html"));
    await vi.waitFor(() =>
      expect(harness.boots.filter((boot) => boot.id === "reopen-page")).toHaveLength(1),
    );
    const originalSlot = document.querySelector<HTMLElement>("[data-kept-html-preview-slot]")!;
    expect(originalSlot).not.toBeNull();
    const firstIframe = document.querySelector<HTMLIFrameElement>('iframe[title="reopen.html"]')!;
    expect(firstIframe).not.toBeNull();

    // Close the last HTML tab: kept host prunes immediately while the exit animation keeps the original slot mounted.
    await act(() => useRightPanelStore.getState().closeSurface(ref, "file:reopen.html"));
    await vi.waitFor(() =>
      expect(document.querySelector("[data-kept-html-preview-host]")).toBeNull(),
    );
    expect(originalSlot.isConnected).toBe(true);

    // Reopen the same path before the exit timer unmounts the retained slot: same slot must reclaim ownership cleanly.
    await act(() => useRightPanelStore.getState().openFile(ref, "reopen.html"));
    await vi.waitFor(() =>
      expect(harness.boots.filter((boot) => boot.id === "reopen-page")).toHaveLength(2),
    );
    expect(document.querySelector("[data-kept-html-preview-slot]")).toBe(originalSlot);
    const reopenedHost = document.querySelector<HTMLElement>("[data-kept-html-preview-host]")!;
    expect(reopenedHost).not.toBeNull();
    expect(reopenedHost.dataset.keptHtmlPreviewActive).toBe("true");
    expect(reopenedHost.getBoundingClientRect().width).toBeGreaterThan(0);

    const reopenedIframe = document.querySelector<HTMLIFrameElement>(
      'iframe[title="reopen.html"]',
    )!;
    expect(reopenedIframe).not.toBeNull();
    expect(reopenedIframe).not.toBe(firstIframe);
    await page
      .frameLocator(page.getByTitle("reopen.html"))
      .getByRole("button", { name: "Go to Subpage 2" })
      .click();
    expect(await harness.readFrameState(reopenedIframe, "reopen-page")).toMatchObject({
      page: "Subpage 2",
      viewText: "Subpage 2",
    });
  });
});

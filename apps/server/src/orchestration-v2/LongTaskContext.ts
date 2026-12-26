import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import type { ProjectionStoreV2Error } from "./ProjectionStore.ts";
import { MCP_APP_MODEL_CONTEXT_MAX_BYTES } from "../mcpApps/McpAppModelContext.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import {
  parseLeadingRuntimePromptMarker,
  resolveRuntimePromptSlot,
  shouldLogRuntimePromptWarning,
  type RuntimePromptSlot,
} from "./RuntimePrompts.ts";

export type LongTaskThread = Pick<
  OrchestrationV2AppThread,
  "id" | "guestShare" | "workflowRun" | "delegatedFrom" | "delegatedRole" | "linkOrigin" | "lineage"
>;

type Prompt = Pick<
  ProviderAdapter.ProviderAdapterSteerInput,
  "threadId" | "message" | "appContext"
> & {
  readonly providerThread: Pick<
    ProviderAdapter.ProviderAdapterTurnInput["providerThread"],
    "pendingBackgroundTasks"
  >;
  readonly runOrdinal?: number;
  readonly inlineContextLength?: number;
  readonly resume?: boolean;
};
type Note = NonNullable<Prompt["appContext"]>[number];
type Store = {
  readonly getThread: (id: ThreadId) => Effect.Effect<LongTaskThread, ProjectionStoreV2Error>;
  readonly findThread: (
    id: ThreadId,
  ) => Effect.Effect<LongTaskThread | null, ProjectionStoreV2Error>;
  readonly getThreadShell?: (
    id: ThreadId,
  ) => Effect.Effect<
    Pick<OrchestrationV2ThreadShell, "latestUserAuthoredMessageAt" | "status"> | null,
    ProjectionStoreV2Error
  >;
  readonly listAppOwnedChildThreadIds?: (
    parentThreadId: ThreadId,
  ) => Effect.Effect<ReadonlySet<ThreadId>, ProjectionStoreV2Error>;
  readonly getThreadRecords?: (
    threadId: ThreadId,
    fields: ReadonlyArray<"messages">,
    filter?: { readonly messageRoles?: ReadonlyArray<"user"> },
  ) => Effect.Effect<
    { readonly messages: ReadonlyArray<{ readonly text: string }> },
    ProjectionStoreV2Error
  >;
};

const CODEX_SINGLE_NOTE_MAX_BYTES = 4000;
const ROLE_INIT_KEY = "t3_role_init";
const SOURCE_ANCHOR_KEY = "t3_task_source";
const SIGNAL_KEY = "t3_task_signal";
const HUMAN_TURN_KEY = "t3_human_turn";
const MAX_ROLE_INIT_BYTES = MCP_APP_MODEL_CONTEXT_MAX_BYTES - 1024;
const LEADING_SENDER_NOTE_RE = /^(\[T3 Code: [^\n]*\.\]\n\n)([\s\S]*)$/;
const TEXT_ONLY_DRIVERS: ReadonlySet<string> = new Set(["opencode", "pi"]);
const RENDERING_DRIVERS: ReadonlySet<string> = new Set([
  "codex",
  "claudeAgent",
  "antigravity",
  "acpRegistry",
  ...TEXT_ONLY_DRIVERS,
]);

export function isLongTaskContextRenderingDriver(driver: string): boolean {
  return RENDERING_DRIVERS.has(driver);
}

function splitLeadingSenderNote(body: string): {
  readonly senderNotePrefix: string;
  readonly body: string;
} {
  const match = LEADING_SENDER_NOTE_RE.exec(body);
  if (match === null) {
    return { senderNotePrefix: "", body };
  }
  return { senderNotePrefix: match[1]!, body: match[2]! };
}

export function isLocallyIsolatedThread(thread: LongTaskThread, expectedId: ThreadId): boolean {
  return (
    thread.id === expectedId &&
    thread.guestShare == null &&
    thread.workflowRun == null &&
    thread.delegatedFrom == null &&
    !(thread.linkOrigin && !thread.linkOrigin.adopted)
  );
}

/**
 * Walks up to 2 verified local subagent hops from `thread` (`reviewer -> owner -> coordinator`),
 * returning locally isolated ancestors ordered root-most first.
 */
export const resolveVerifiedAncestorsWithinTwoHops = Effect.fn(
  "LongTaskContext.resolveVerifiedAncestorsWithinTwoHops",
)(function* (input: {
  readonly store: Pick<Store, "findThread">;
  readonly thread: LongTaskThread;
}): Effect.fn.Return<ReadonlyArray<LongTaskThread>> {
  const { thread } = input;
  if (!isLocallyIsolatedThread(thread, thread.id)) return [];
  if (
    thread.lineage.relationshipToParent !== "subagent" ||
    thread.lineage.parentThreadId === null ||
    thread.lineage.parentThreadId === thread.id
  ) {
    return [];
  }
  const parentId = thread.lineage.parentThreadId;
  const parentThread = yield* input.store
    .findThread(parentId)
    .pipe(Effect.orElseSucceed(() => null));
  if (parentThread === null || !isLocallyIsolatedThread(parentThread, parentId)) {
    return [];
  }
  if (
    parentThread.lineage.relationshipToParent === "subagent" &&
    parentThread.lineage.parentThreadId !== null &&
    parentThread.lineage.parentThreadId !== parentId &&
    parentThread.lineage.parentThreadId !== thread.id
  ) {
    const grandparentId = parentThread.lineage.parentThreadId;
    const grandparentThread = yield* input.store
      .findThread(grandparentId)
      .pipe(Effect.orElseSucceed(() => null));
    if (grandparentThread !== null && isLocallyIsolatedThread(grandparentThread, grandparentId)) {
      return [grandparentThread, parentThread];
    }
  }
  return [parentThread];
});

function escapeNoteXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function isDirectHumanMessage(message: Prompt["message"]): boolean {
  return (
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId == null &&
    message.senderThreadId == null &&
    message.delegatedCompletion !== true
  );
}

function splitIntoChunkNotes(
  escapedText: string,
  delivery: Note["delivery"],
  keyForIndex: (index: number) => string,
): ReadonlyArray<Note> {
  if (Buffer.byteLength(escapedText) <= CODEX_SINGLE_NOTE_MAX_BYTES) {
    return [{ key: keyForIndex(0), text: escapedText, delivery }];
  }
  const chunks: Array<string> = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of escapedText) {
    const chBytes = Buffer.byteLength(ch);
    if (currentBytes + chBytes > CODEX_SINGLE_NOTE_MAX_BYTES && current.length > 0) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks.map((text, index) => ({ key: keyForIndex(index), text, delivery }));
}

function signalNotes(signalText: string, maxBytes: number): ReadonlyArray<Note> {
  const escaped = escapeNoteXml(signalText);
  if (Buffer.byteLength(escaped) > maxBytes || maxBytes <= 0) {
    return [];
  }
  return splitIntoChunkNotes(escaped, "current", (index) =>
    index === 0 ? SIGNAL_KEY : `${SIGNAL_KEY}_${index}`,
  );
}

/**
 * Thin runtime-prompt & verified-lineage context injector.
 *
 * Host responsibilities only:
 * 1. Hot-reload role/event anchors from `~/.agents/skills/global/runtime-prompts.md`
 *    (provider adapters handle `key+text` deduplication and post-compaction replay).
 * 2. Supply a 1-line verified local coordinator pointer to non-blind local subagents
 *    so they can call `t3_thread_read(threadId, humanOnly: true)` on demand.
 *
 * Zero disk scanning, zero Python subprocesses, zero state.md parsing or message truncation.
 */
export function makeLongTaskContext(
  store: Store,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const home = env.HOME;
  const enabled = env.T3CODE_LONG_TASK_CONTEXT?.trim() === "1" && home?.startsWith("/");
  const roleAnchorSlotByThread = new Map<ThreadId, RuntimePromptSlot | "none">();

  const loadSlot = (slot: RuntimePromptSlot) =>
    Effect.promise(() => resolveRuntimePromptSlot(slot, env)).pipe(
      Effect.tap((resolved) =>
        shouldLogRuntimePromptWarning(resolved.path, resolved.warning)
          ? Effect.logWarning(resolved.warning)
          : Effect.void,
      ),
    );

  type RoleInitBodyTransform =
    | { readonly kind: "replace_body"; readonly body: string }
    | { readonly kind: "strip_prefix"; readonly prefix: string };

  const resolveRoleInitAnchor = Effect.fn("LongTaskContext.resolveRoleInitAnchor")(function* (
    thread: LongTaskThread,
    bodyAfterSenderNote: string,
    isInitialTurn: boolean,
  ): Effect.fn.Return<{
    readonly notes: ReadonlyArray<Note>;
    readonly usedBytes: number;
    readonly bodyTransform?: RoleInitBodyTransform;
    readonly explicitDisabled?: boolean;
  }> {
    if (thread.lineage.relationshipToParent !== "subagent") {
      return { notes: [], usedBytes: 0 };
    }

    let slot: RuntimePromptSlot | "none" | undefined = roleAnchorSlotByThread.get(thread.id);
    let markerRemainder: string | undefined;

    if (slot === undefined) {
      let initialBody = "";
      if (isInitialTurn) {
        initialBody = bodyAfterSenderNote;
      } else if (store.getThreadRecords !== undefined) {
        const records = yield* store
          .getThreadRecords(thread.id, ["messages"], { messageRoles: ["user"] })
          .pipe(Effect.orElseSucceed(() => ({ messages: [] })));
        const firstUserMessage = records.messages[0]?.text;
        if (firstUserMessage !== undefined) {
          initialBody = splitLeadingSenderNote(firstUserMessage).body;
        }
      }

      const parsedMarker = parseLeadingRuntimePromptMarker(initialBody);
      if (parsedMarker.matched) {
        slot = parsedMarker.slot;
        if (isInitialTurn && parsedMarker.remainder.length > 0) {
          markerRemainder = parsedMarker.remainder;
        }
      } else {
        const trimmedInitial = initialBody.trimStart();
        for (const candidate of ["cold_audit_observer", "review_init", "writer_init"] as const) {
          const candidateSlot = yield* loadSlot(candidate);
          if (candidateSlot.text !== undefined && trimmedInitial.startsWith(candidateSlot.text)) {
            slot = candidate;
            break;
          }
        }
        if (slot === undefined) {
          if (thread.delegatedRole === "review") {
            slot = "review_init";
          } else if (thread.delegatedRole === "research") {
            slot = "none";
          } else {
            slot = "writer_init";
          }
        }
      }
      roleAnchorSlotByThread.set(thread.id, slot);
    } else if (isInitialTurn) {
      const parsedMarker = parseLeadingRuntimePromptMarker(bodyAfterSenderNote);
      if (parsedMarker.matched && parsedMarker.remainder.length > 0) {
        markerRemainder = parsedMarker.remainder;
      }
    }

    if (slot === "none") {
      return { notes: [], usedBytes: 0 };
    }

    const resolved = yield* loadSlot(slot);
    if (resolved.text === undefined) {
      return {
        notes: [],
        usedBytes: 0,
        explicitDisabled: true,
        ...(markerRemainder !== undefined
          ? { bodyTransform: { kind: "replace_body" as const, body: markerRemainder } }
          : {}),
      };
    }
    const escaped = escapeNoteXml(resolved.text);
    const notes = splitIntoChunkNotes(escaped, "anchor", (index) =>
      index === 0 ? ROLE_INIT_KEY : `${ROLE_INIT_KEY}_${index}`,
    );
    const bodyTransform: RoleInitBodyTransform | undefined =
      markerRemainder !== undefined
        ? { kind: "replace_body", body: markerRemainder }
        : isInitialTurn
          ? { kind: "strip_prefix", prefix: resolved.text }
          : undefined;
    return {
      notes,
      usedBytes: Buffer.byteLength(escaped),
      ...(bodyTransform === undefined ? {} : { bodyTransform }),
    };
  });

  const resolveCoordinatorAnchor = Effect.fn("LongTaskContext.resolveCoordinatorAnchor")(function* (
    thread: LongTaskThread,
  ): Effect.fn.Return<{
    readonly notes: ReadonlyArray<Note>;
    readonly coordinatorId: ThreadId | null;
  }> {
    if (thread.lineage.relationshipToParent !== "subagent") {
      return { notes: [], coordinatorId: null };
    }
    const ancestors = yield* resolveVerifiedAncestorsWithinTwoHops({ store, thread });
    const coordinator = ancestors[0];
    if (coordinator === undefined || coordinator.lineage.relationshipToParent === "subagent") {
      return { notes: [], coordinatorId: null };
    }
    const pointer = escapeNoteXml(
      `原始用户会话：${coordinator.id}（核对用户原话、引用批注或问答可按需调用 t3_thread_read 的 humanOnly / query）。`,
    );
    return {
      notes: [{ key: SOURCE_ANCHOR_KEY, text: pointer, delivery: "anchor" }],
      coordinatorId: coordinator.id,
    };
  });

  const formatDirectChildrenSignal = Effect.fn("LongTaskContext.formatDirectChildrenSignal")(
    function* (coordinatorId: ThreadId, excludeThreadId: ThreadId): Effect.fn.Return<string | null> {
      if (store.listAppOwnedChildThreadIds === undefined) return null;
      const childIds = yield* store
        .listAppOwnedChildThreadIds(coordinatorId)
        .pipe(Effect.orElseSucceed(() => new Set<ThreadId>()));
      const entries: Array<string> = [];
      for (const childId of childIds) {
        if (childId === excludeThreadId) continue;
        const childThread = yield* store
          .findThread(childId)
          .pipe(Effect.orElseSucceed(() => null));
        if (childThread === null || !isLocallyIsolatedThread(childThread, childId)) continue;
        const shell =
          store.getThreadShell === undefined
            ? null
            : yield* store.getThreadShell(childId).pipe(Effect.orElseSucceed(() => null));
        const role = childThread.delegatedRole ?? "subagent";
        const status = shell?.status ?? "unknown";
        entries.push(`${childId} (${role}, ${status})`);
        // Include direct review children of writers so patrol & cold audit see active/completed reviews.
        if (role === "implementation" || role === "general") {
          const grandIds = yield* store
            .listAppOwnedChildThreadIds(childId)
            .pipe(Effect.orElseSucceed(() => new Set<ThreadId>()));
          for (const grandId of grandIds) {
            if (grandId === excludeThreadId) continue;
            const grandThread = yield* store
              .findThread(grandId)
              .pipe(Effect.orElseSucceed(() => null));
            if (grandThread === null || !isLocallyIsolatedThread(grandThread, grandId)) continue;
            if (grandThread.delegatedRole !== "review") continue;
            const grandShell =
              store.getThreadShell === undefined
                ? null
                : yield* store.getThreadShell(grandId).pipe(Effect.orElseSucceed(() => null));
            entries.push(`${grandId} (review of ${childId}, ${grandShell?.status ?? "unknown"})`);
          }
        }
      }
      if (entries.length === 0) return "本机当前无在途或已建直属子线程。";
      return `本机实时子线程：${entries.join(" | ")}`;
    },
  );

  const prepare = <T extends Prompt>(driver: string, input: T): Effect.Effect<T> => {
    if (!enabled || input.resume || !RENDERING_DRIVERS.has(driver)) {
      return Effect.succeed(input);
    }
    const taskRequest = input.message.taskContextRequest;
    const hasTaskContextRequest = taskRequest !== undefined;
    const prefixLen = input.inlineContextLength ?? 0;
    const inlineHead = input.message.text.slice(0, prefixLen);
    const text = input.message.text.slice(prefixLen);
    if (
      !hasTaskContextRequest &&
      (isSlashCommandMessage({ role: "user", text, taskContextRequest: taskRequest }) ||
        (!text.trim() && !input.message.attachments.length))
    ) {
      return Effect.succeed(input);
    }
    const id = input.threadId;
    const isTextOnlyDriver = TEXT_ONLY_DRIVERS.has(driver);
    const isInitialTurn = input.runOrdinal === 1;
    const directHuman = isDirectHumanMessage(input.message);
    const { senderNotePrefix, body: textBody } = directHuman
      ? { senderNotePrefix: "", body: text }
      : splitLeadingSenderNote(text);

    const applyBodyTransform = (
      body: string,
      transform: RoleInitBodyTransform | undefined,
    ): string => {
      if (transform === undefined) return body;
      if (transform.kind === "replace_body") {
        return transform.body;
      }
      if (transform.prefix.length === 0) return body;
      const trimmedStartOffset = body.length - body.trimStart().length;
      const trimmedBody = body.slice(trimmedStartOffset);
      if (trimmedBody.startsWith(`${transform.prefix}\n\n`)) {
        return trimmedBody.slice(transform.prefix.length + 2);
      }
      return body;
    };

    const attach = (notes: ReadonlyArray<Note>, bodyTransform?: RoleInitBodyTransform): T => {
      const nextBody = applyBodyTransform(textBody, bodyTransform);
      const reassembledText = senderNotePrefix + nextBody;
      const textChanged = reassembledText !== text;
      if (notes.length === 0 && !textChanged) return input;
      if (isTextOnlyDriver) {
        const rendered = notes
          .map((note) => `<external_${note.key}>${note.text}</external_${note.key}>`)
          .join("\n\n");
        const nextRenderedText =
          rendered.length > 0
            ? reassembledText.length > 0
              ? `${rendered}\n\n${reassembledText}`
              : rendered
            : reassembledText;
        return {
          ...input,
          message: {
            ...input.message,
            text: inlineHead + nextRenderedText,
          },
        };
      }
      return {
        ...input,
        ...(textChanged
          ? {
              message: {
                ...input.message,
                text: inlineHead + reassembledText,
              },
            }
          : {}),
        ...(notes.length > 0 ? { appContext: [...(input.appContext ?? []), ...notes] } : {}),
      };
    };

    // Text-only drivers (opencode/pi) have no structured anchor deduplication; avoid repeating
    // persistent anchors on ordinary follow-up turns.
    const includePersistentAnchors = !isTextOnlyDriver || isInitialTurn || hasTaskContextRequest;

    if (directHuman && !hasTaskContextRequest) {
      return Effect.gen(function* () {
        const thread = yield* store.getThread(id);
        if (!isLocallyIsolatedThread(thread, id)) return input;
        const roleInit = yield* resolveRoleInitAnchor(thread, textBody, isInitialTurn);
        const fitRoleNotes =
          includePersistentAnchors && roleInit.usedBytes <= MAX_ROLE_INIT_BYTES
            ? roleInit.notes
            : [];
        const humanTurnSlot = yield* loadSlot("human_turn");
        const humanNotes: ReadonlyArray<Note> =
          humanTurnSlot.text === undefined
            ? []
            : [
                {
                  key: HUMAN_TURN_KEY,
                  text: escapeNoteXml(humanTurnSlot.text),
                  delivery: "current",
                },
              ];
        const effectiveTransform =
          fitRoleNotes.length > 0 || roleInit.explicitDisabled ? roleInit.bodyTransform : undefined;
        return attach([...fitRoleNotes, ...humanNotes], effectiveTransform);
      }).pipe(Effect.orElseSucceed(() => input));
    }

    if (hasTaskContextRequest) {
      return Effect.gen(function* () {
        const thread = yield* store.getThread(id);
        if (!isLocallyIsolatedThread(thread, id)) return input;
        const roleInit = yield* resolveRoleInitAnchor(thread, textBody, isInitialTurn);
        const fitRoleNotes = roleInit.usedBytes <= MAX_ROLE_INIT_BYTES ? roleInit.notes : [];
        const observer = roleAnchorSlotByThread.get(id) === "cold_audit_observer";
        if (thread.delegatedRole === "research" && !observer) {
          return attach(fitRoleNotes, roleInit.bodyTransform);
        }
        const { notes: sourceAnchor } = yield* resolveCoordinatorAnchor(thread);
        const taskResumeSlot = yield* loadSlot("task_resume");
        const signalParts = [
          taskRequest.action === "inspect" ? "只读查看，不启动或修改业务工作。" : undefined,
          taskResumeSlot.text,
          (input.providerThread.pendingBackgroundTasks?.length ?? 0) > 0
            ? "宿主仍登记有后台工作，核对作业与产物后再决定下一步。"
            : undefined,
        ].filter((line): line is string => line !== undefined);
        const usedBytes = [...fitRoleNotes, ...sourceAnchor].reduce(
          (sum, n) => sum + Buffer.byteLength(n.text),
          0,
        );
        const signals =
          signalParts.length > 0
            ? signalNotes(
                signalParts.join("\n"),
                Math.max(0, MCP_APP_MODEL_CONTEXT_MAX_BYTES - usedBytes),
              )
            : [];
        return attach([...fitRoleNotes, ...sourceAnchor, ...signals], roleInit.bodyTransform);
      }).pipe(Effect.orElseSucceed(() => input));
    }

    // Non-direct-human turns (delegated writers, formal reviewers, scheduled patrols, cold audits).
    return Effect.gen(function* () {
      const thread = yield* store.getThread(id);
      if (!isLocallyIsolatedThread(thread, id)) return input;
      const roleInit = yield* resolveRoleInitAnchor(thread, textBody, isInitialTurn);
      const observer = roleAnchorSlotByThread.get(id) === "cold_audit_observer";
      const scheduledObserver = input.message.scheduledTaskId != null && observer;
      const fitRoleNotes =
        !scheduledObserver && includePersistentAnchors && roleInit.usedBytes <= MAX_ROLE_INIT_BYTES
          ? roleInit.notes
          : [];
      const effectiveTransform =
        fitRoleNotes.length > 0 || roleInit.explicitDisabled ? roleInit.bodyTransform : undefined;

      // Blind/unmarked research subagents must remain completely isolated from parent task context.
      if (thread.delegatedRole === "research" && !observer) {
        return attach(fitRoleNotes, effectiveTransform);
      }

      const coordResolved = yield* resolveCoordinatorAnchor(thread);
      const sourceAnchor = includePersistentAnchors ? coordResolved.notes : [];
      const isCoordinatorPatrol =
        input.message.scheduledTaskId != null && thread.lineage.relationshipToParent !== "subagent";
      const childrenCoordId = isCoordinatorPatrol
        ? id
        : observer
          ? coordResolved.coordinatorId
          : null;
      const liveChildrenLine =
        childrenCoordId === null ? null : yield* formatDirectChildrenSignal(childrenCoordId, id);
      const dynamicLines = [
        liveChildrenLine ?? undefined,
        (input.providerThread.pendingBackgroundTasks?.length ?? 0) > 0
          ? "宿主仍登记有后台工作，核对作业与产物后再决定下一步。"
          : undefined,
      ].filter((line): line is string => line !== undefined);
      const bgSignal =
        dynamicLines.length > 0
          ? signalNotes(
              dynamicLines.join("\n"),
              Math.max(
                0,
                MCP_APP_MODEL_CONTEXT_MAX_BYTES -
                  [...fitRoleNotes, ...sourceAnchor].reduce(
                    (sum, n) => sum + Buffer.byteLength(n.text),
                    0,
                  ),
              ),
            )
          : [];
      return attach([...fitRoleNotes, ...sourceAnchor, ...bgSignal], effectiveTransform);
    }).pipe(Effect.orElseSucceed(() => input));
  };

  return prepare;
}

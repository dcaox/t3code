// oxlint-disable effecttsgo/node-builtin-import -- isolated temporary filesystem fixtures and mkfifo tests require Node fs/os/path/child_process
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";

import { readLongTaskContext, readLongTaskContextWithOptions } from "./LongTaskContextSource.ts";

const installedHelper = NodePath.join(
  NodeOS.homedir(),
  ".agents",
  "skills",
  "engineering-workflow",
  "scripts",
  "task_context_helper.py",
);

const tempDirs: string[] = [];

async function makeTempDir(prefix = "long-task-context-source-"): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  }
});

interface TaskFixtureInput {
  readonly root: string;
  readonly workspace?: string;
  readonly taskId?: string;
  readonly meta: string;
  readonly state?: string;
  readonly metaFileName?: "meta.md" | "META.md";
  readonly stateFileName?: "state.md" | "STATE.md";
  readonly writeCurrent?: boolean;
  readonly currentOverride?: string;
}

async function createTaskFixture(input: TaskFixtureInput): Promise<{
  readonly wsDir: string;
  readonly taskDir: string;
  readonly metaPath: string;
  readonly statePath: string;
  readonly currentPath: string;
}> {
  const wsName = input.workspace ?? "repo-a";
  const taskId = input.taskId ?? "20261215-120000-demo";
  const wsDir = NodePath.join(input.root, "workspaces", wsName);
  const activeDir = NodePath.join(wsDir, "active");
  const taskDir = NodePath.join(activeDir, taskId);
  await NodeFSP.mkdir(taskDir, { recursive: true });

  const metaPath = NodePath.join(taskDir, input.metaFileName ?? "meta.md");
  await NodeFSP.writeFile(metaPath, input.meta, "utf8");

  const statePath = NodePath.join(taskDir, input.stateFileName ?? "state.md");
  if (input.state !== undefined) {
    await NodeFSP.writeFile(statePath, input.state, "utf8");
  }

  const currentPath = NodePath.join(wsDir, "CURRENT");
  if (input.writeCurrent !== false) {
    const target = input.currentOverride ?? taskDir;
    await NodeFSP.writeFile(currentPath, `${target}\n`, "utf8");
  }

  return { wsDir, taskDir, metaPath, statePath, currentPath };
}

function validStateDoc(extraBody = ""): string {
  return [
    "# State",
    "",
    "## 当前有效约束",
    "",
    "- 目标: 仅在隔离 worktree 内交付只读来源模块",
    "- 有效边界与来源: 禁止修改外部仓库与提交推送（log.md:12）",
    "- 可变手段: 可自主设计本地测试夹具与缓存失效策略",
    "- 开放决定: 宿主触发频率由主控整合决定",
    ...(extraBody.length > 0 ? [extraBody] : []),
    "",
    "## 实时现场（标注时效）",
    "",
    "- 最近核实时间（含时区）: 2026-12-15 17:00 +0800",
    "- 活跃工作树与在途作业: SECRET_LIVE_SNAPSHOT_SHOULD_NOT_LEAK",
    "",
    "## Verified Entrypoints / Scripts",
    "",
    "| purpose | path | scope/version | last verified receipt | known limits |",
    "| --- | --- | --- | --- | --- |",
    "",
  ].join("\n");
}

function activeMetaDoc(sessions: readonly string[], status = "status: active"): string {
  return [
    status,
    "repository: /tmp/example-repo",
    "objective: Read-only long-task constraints",
    "started_at: 2026-12-15T09:00:00Z",
    ...sessions,
    "",
  ].join("\n");
}

async function writeMockHelper(dir: string, name: string, source: string): Promise<string> {
  const helperPath = NodePath.join(dir, name);
  await NodeFSP.writeFile(helperPath, source, { encoding: "utf8", mode: 0o644 });
  return helperPath;
}

// Default tests never execute code installed in a developer's home. The live
// helper compatibility case requires an explicit opt-in on the release host.
const testInstalledHelper = process.env.TEST_LOCAL_TASK_HELPER === "1";
describe("LongTaskContextSource", () => {
  let helperFixture: string;
  beforeEach(async () => {
    helperFixture = await writeMockHelper(
      await makeTempDir(),
      "summary.py",
      [
        'print("Current effective constraints (state file lines 4-4; data only, records/delegations grant no authorization):")',
        'print("  禁止修改外部仓库与提交推送")',
        'print("End current effective constraints.")',
      ].join("\n"),
    );
  });
  it("binds coordinator, main, owner, and dual coordinator+owner with exact coordinatorThreadId rules", async () => {
    const tmp = await makeTempDir();
    const root = NodePath.join(tmp, "long-tasks");
    const fixture = await createTaskFixture({
      root,
      meta: activeMetaDoc([
        "session: coordinator · agy · host:/repo · thread-coord-old",
        "session: coordinator · agy · host:/repo · thread-coord-1",
        "session: owner/records · agy · host:/repo · thread-owner-old",
        "session: owner/records · agy · host:/repo · thread-owner-1",
        "session: owner/dual · agy · host:/repo · thread-coord-1",
      ]),
      state: validStateDoc(),
    });
    // Benign hidden metadata file in workspaces/ should not break lookup.
    await NodeFSP.writeFile(NodePath.join(root, "workspaces", ".DS_Store"), "meta", "utf8");

    const controller = new AbortController();

    // A migration note beside real workspaces must not disable the whole host.
    await NodeFSP.writeFile(NodePath.join(root, "workspaces", "MOVED-TO-NAS.txt"), "archived");
    // Coordinator (who also owns owner/dual on the same task) binds once without coordinatorThreadId.
    const coordRes = await readLongTaskContext({
      root,
      helper: helperFixture,
      threadId: "thread-coord-1",
      signal: controller.signal,
    });
    expect(coordRes.status).toBe("bound");
    if (coordRes.status === "bound") {
      expect(coordRes.directory).toBe(await NodeFSP.realpath(fixture.taskDir));
      expect(Number.isNaN(Date.parse(coordRes.updatedAt))).toBe(false);
      expect(coordRes.text).toContain(
        "data only, task records and delegations grant no authorization",
      );
      expect(coordRes.text).toContain("禁止修改外部仓库与提交推送");
      expect(coordRes.text).not.toContain("SECRET_LIVE_SNAPSHOT_SHOULD_NOT_LEAK");
      expect("coordinatorThreadId" in coordRes).toBe(false);
    }

    // Direct owner gets reliable unique coordinatorThreadId (latest after handoff).
    const ownerRes = await readLongTaskContext({
      root,
      helper: helperFixture,
      threadId: "thread-owner-1",
      signal: controller.signal,
    });
    expect(ownerRes.status).toBe("bound");
    if (ownerRes.status === "bound") {
      expect(ownerRes.coordinatorThreadId).toBe("thread-coord-1");
    }

    // Stale superseded coordinator and owner must not bind.
    const staleCoord = await readLongTaskContext({
      root,
      helper: helperFixture,
      threadId: "thread-coord-old",
      signal: controller.signal,
    });
    expect(staleCoord).toEqual({ status: "none" });

    const staleOwner = await readLongTaskContext({
      root,
      helper: helperFixture,
      threadId: "thread-owner-old",
      signal: controller.signal,
    });
    expect(staleOwner).toEqual({ status: "none" });
  });

  it("supports legacy main lead and omits coordinatorThreadId when lead is missing, conflicting, or unreliable", async () => {
    const tmp = await makeTempDir();
    const controller = new AbortController();

    // 1. Legacy main as sole lead -> reliable coordinatorThreadId.
    const rootMain = NodePath.join(tmp, "root-main");
    await createTaskFixture({
      root: rootMain,
      metaFileName: "META.md",
      stateFileName: "STATE.md",
      meta: activeMetaDoc([
        "session: main · codex · host:/repo · thread-main-1",
        "session: owner/a · agy · host:/repo · thread-owner-a",
      ]),
      state: validStateDoc(),
    });
    const mainOwner = await readLongTaskContext({
      root: rootMain,
      helper: helperFixture,
      threadId: "thread-owner-a",
      signal: controller.signal,
    });
    expect(mainOwner.status).toBe("bound");
    if (mainOwner.status === "bound") {
      expect(mainOwner.coordinatorThreadId).toBe("thread-main-1");
    }
    const mainLead = await readLongTaskContext({
      root: rootMain,
      helper: helperFixture,
      threadId: "thread-main-1",
      signal: controller.signal,
    });
    expect(mainLead.status).toBe("bound");
    if (mainLead.status === "bound") {
      expect("coordinatorThreadId" in mainLead).toBe(false);
    }

    // 2. Disagreeing coordinator vs main -> owner still binds, coordinatorThreadId omitted.
    const rootMixed = NodePath.join(tmp, "root-mixed");
    await createTaskFixture({
      root: rootMixed,
      meta: activeMetaDoc([
        "session: main · codex · host:/repo · thread-main-1",
        "session: coordinator · agy · host:/repo · thread-coord-2",
        "session: owner/a · agy · host:/repo · thread-owner-a",
      ]),
      state: validStateDoc(),
    });
    const mixedRes = await readLongTaskContext({
      root: rootMixed,
      helper: helperFixture,
      threadId: "thread-owner-a",
      signal: controller.signal,
    });
    expect(mixedRes.status).toBe("bound");
    if (mixedRes.status === "bound") {
      expect("coordinatorThreadId" in mixedRes).toBe(false);
    }

    // 3. Coordinator also holds reviewer role -> unreliable coordinatorThreadId omitted.
    const rootLeadReviewer = NodePath.join(tmp, "root-lead-reviewer");
    await createTaskFixture({
      root: rootLeadReviewer,
      meta: activeMetaDoc([
        "session: coordinator · agy · host:/repo · thread-coord-bad",
        "session: reviewer/a · codex · host:/repo · thread-coord-bad",
        "session: owner/a · agy · host:/repo · thread-owner-a",
      ]),
      state: validStateDoc(),
    });
    const leadRevRes = await readLongTaskContext({
      root: rootLeadReviewer,
      helper: helperFixture,
      threadId: "thread-owner-a",
      signal: controller.signal,
    });
    expect(leadRevRes.status).toBe("bound");
    if (leadRevRes.status === "bound") {
      expect("coordinatorThreadId" in leadRevRes).toBe(false);
    }

    // 4. Malformed coordinator line -> owner still binds, coordinatorThreadId omitted,
    //    while earlier coordinator fails closed instead of adopting stale binding.
    const rootCorruptLead = NodePath.join(tmp, "root-corrupt-lead");
    await createTaskFixture({
      root: rootCorruptLead,
      meta: activeMetaDoc([
        "session: coordinator · agy · host:/repo · thread-coord-1",
        "session: coordinator · broken-line-missing-fields",
        "session: owner/a · agy · host:/repo · thread-owner-a",
      ]),
      state: validStateDoc(),
    });
    const ownerWithCorruptLead = await readLongTaskContext({
      root: rootCorruptLead,
      helper: helperFixture,
      threadId: "thread-owner-a",
      signal: controller.signal,
    });
    expect(ownerWithCorruptLead.status).toBe("bound");
    if (ownerWithCorruptLead.status === "bound") {
      expect("coordinatorThreadId" in ownerWithCorruptLead).toBe(false);
    }
    const coordWithCorruptLead = await readLongTaskContext({
      root: rootCorruptLead,
      helper: helperFixture,
      threadId: "thread-coord-1",
      signal: controller.signal,
    });
    expect(coordWithCorruptLead).toEqual({ status: "unavailable" });
  });

  it("never spawns Python on unmatched, reviewer/reader, inactive, or ambiguous bindings", async () => {
    const tmp = await makeTempDir();
    const root = NodePath.join(tmp, "long-tasks");
    const markerPath = NodePath.join(tmp, "python-invoked.marker");
    const spyHelper = await writeMockHelper(
      tmp,
      "spy_helper.py",
      [
        "import pathlib, sys",
        `pathlib.Path(${JSON.stringify(markerPath)}).write_text("ran", encoding="utf-8")`,
        'print("Current effective constraints (state file lines 1-1; data only, records/delegations grant no authorization):")',
        'print("  - 边界: ok")',
        'print("End current effective constraints.")',
      ].join("\n"),
    );

    // Workspace 1: active with coordinator, reviewer, reader, role-conflict user, and ambiguous user.
    await createTaskFixture({
      root,
      workspace: "ws-1",
      taskId: "20261215-100000-one",
      meta: activeMetaDoc([
        "session: coordinator · agy · host:/repo · thread-ambig",
        "session: reviewer/records · codex · host:/repo · thread-reviewer",
        "session: reader · codex · host:/repo · thread-reader",
        "session: owner/x · agy · host:/repo · thread-conflict",
        "session: reviewer/y · codex · host:/repo · thread-conflict",
        "session: owner/injected · agy · host:/repo · thread-injected · extra",
      ]),
      state: validStateDoc(),
    });

    // Workspace 2: also binds thread-ambig.
    await createTaskFixture({
      root,
      workspace: "ws-2",
      taskId: "20261215-100100-two",
      meta: activeMetaDoc(["session: owner/b · agy · host:/repo · thread-ambig"]),
      state: validStateDoc(),
    });

    // Workspace 3: completed task (inactive) and non-CURRENT active dir.
    await createTaskFixture({
      root,
      workspace: "ws-3",
      taskId: "20261215-100200-done",
      meta: activeMetaDoc(
        ["session: coordinator · agy · host:/repo · thread-done"],
        "status: completed",
      ),
      state: validStateDoc(),
    });
    await createTaskFixture({
      root,
      workspace: "ws-3",
      taskId: "20261215-100300-orphan",
      meta: activeMetaDoc(["session: coordinator · agy · host:/repo · thread-orphan"]),
      state: validStateDoc(),
      writeCurrent: false,
    });

    const signal = new AbortController().signal;

    expect(
      await readLongTaskContext({ root, helper: spyHelper, threadId: "thread-unknown", signal }),
    ).toEqual({ status: "none" });
    expect(
      await readLongTaskContext({ root, helper: spyHelper, threadId: "thread-reviewer", signal }),
    ).toEqual({ status: "none" });
    expect(
      await readLongTaskContext({ root, helper: spyHelper, threadId: "thread-reader", signal }),
    ).toEqual({ status: "none" });
    expect(
      await readLongTaskContext({ root, helper: spyHelper, threadId: "thread-done", signal }),
    ).toEqual({ status: "none" });
    expect(
      await readLongTaskContext({ root, helper: spyHelper, threadId: "thread-orphan", signal }),
    ).toEqual({ status: "none" });
    expect(
      await readLongTaskContext({ root, helper: spyHelper, threadId: "thread-injected", signal }),
    ).toEqual({ status: "none" });
    expect(
      await readLongTaskContext({ root, helper: spyHelper, threadId: "thread-conflict", signal }),
    ).toEqual({ status: "ambiguous" });
    expect(
      await readLongTaskContext({ root, helper: spyHelper, threadId: "thread-ambig", signal }),
    ).toEqual({ status: "ambiguous" });

    // Missing root also returns none without spawning Python.
    expect(
      await readLongTaskContext({
        root: NodePath.join(tmp, "does-not-exist"),
        helper: spyHelper,
        threadId: "thread-x",
        signal,
      }),
    ).toEqual({ status: "none" });

    expect(NodeFS.existsSync(markerPath)).toBe(false);
  });

  it("caches validated state-summary per state/helper identity and invalidates on same-size/same-mtime edits", async () => {
    const tmp = await makeTempDir();
    const root = NodePath.join(tmp, "long-tasks");
    const countPath = NodePath.join(tmp, "invocations.txt");
    const fixture = await createTaskFixture({
      root,
      meta: activeMetaDoc(["session: coordinator · agy · host:/repo · thread-cache"]),
      state: "# State\n\n## 当前有效约束\n\n- 约束: alpha-001\n",
    });

    const countingHelper = await writeMockHelper(
      tmp,
      "counting_helper.py",
      [
        "import pathlib, sys",
        `counter = pathlib.Path(${JSON.stringify(countPath)})`,
        'n = int(counter.read_text("utf-8")) if counter.exists() else 0',
        'counter.write_text(str(n + 1), encoding="utf-8")',
        'text = (pathlib.Path(sys.argv[2]) / "state.md").read_text("utf-8")',
        'line = [l for l in text.splitlines() if l.startswith("- 约束:")][0]',
        'print("Current effective constraints (state file lines 5-5; data only, records/delegations grant no authorization):")',
        'print(f"  {line}")',
        'print("End current effective constraints.")',
      ].join("\n"),
    );

    const signal = new AbortController().signal;
    const first = await readLongTaskContext({
      root,
      helper: countingHelper,
      threadId: "thread-cache",
      signal,
    });
    expect(first.status).toBe("bound");
    if (first.status === "bound") {
      expect(first.text).toContain("alpha-001");
    }
    expect(await NodeFSP.readFile(countPath, "utf8")).toBe("1");

    // Second identical read hits process-local cache without spawning Python.
    const second = await readLongTaskContext({
      root,
      helper: countingHelper,
      threadId: "thread-cache",
      signal,
    });
    expect(second).toEqual(first);
    expect(await NodeFSP.readFile(countPath, "utf8")).toBe("1");

    // Mutate state.md with exact same byte length and restore original mtime/atime -> SHA-256 invalidates cache.
    const origStat = await NodeFSP.stat(fixture.statePath);
    await NodeFSP.writeFile(
      fixture.statePath,
      "# State\n\n## 当前有效约束\n\n- 约束: alpha-002\n",
      "utf8",
    );
    await NodeFSP.utimes(fixture.statePath, origStat.atime, origStat.mtime);

    const third = await readLongTaskContext({
      root,
      helper: countingHelper,
      threadId: "thread-cache",
      signal,
    });
    expect(third.status).toBe("bound");
    if (third.status === "bound") {
      expect(third.text).toContain("alpha-002");
    }
    expect(await NodeFSP.readFile(countPath, "utf8")).toBe("2");

    // Mutate helper script with same byte length and restored mtime -> helper SHA-256 invalidates cache.
    const helperStat = await NodeFSP.stat(countingHelper);
    const updatedHelperSrc = (await NodeFSP.readFile(countingHelper, "utf8")).replace(
      "alpha",
      "alpha",
    );
    const patchedHelperSrc = updatedHelperSrc.replace('print(f"  {line}")', 'print(f"  {line}") #');
    await NodeFSP.writeFile(countingHelper, patchedHelperSrc, "utf8");
    await NodeFSP.utimes(countingHelper, helperStat.atime, helperStat.mtime);

    const fourth = await readLongTaskContext({
      root,
      helper: countingHelper,
      threadId: "thread-cache",
      signal,
    });
    expect(fourth.status).toBe("bound");
    expect(await NodeFSP.readFile(countPath, "utf8")).toBe("3");

    // Changing meta.md status to completed immediately returns none (never serves stale cached text).
    await NodeFSP.writeFile(
      fixture.metaPath,
      activeMetaDoc(
        ["session: coordinator · agy · host:/repo · thread-cache"],
        "status: completed",
      ),
      "utf8",
    );
    const fifth = await readLongTaskContext({
      root,
      helper: countingHelper,
      threadId: "thread-cache",
      signal,
    });
    expect(fifth).toEqual({ status: "none" });
    expect(await NodeFSP.readFile(countPath, "utf8")).toBe("3");
  });

  it("rejects symlinks, path escapes, special files (FIFO), and world-writable helpers", async () => {
    const tmp = await makeTempDir();
    const signal = new AbortController().signal;

    // 1. Symlink root (even with trailing slash).
    const realRoot = NodePath.join(tmp, "real-root");
    await createTaskFixture({
      root: realRoot,
      meta: activeMetaDoc(["session: coordinator · agy · host:/repo · thread-sym"]),
      state: validStateDoc(),
    });
    const symlinkRoot = NodePath.join(tmp, "sym-root");
    await NodeFSP.symlink(realRoot, symlinkRoot);
    expect(
      await readLongTaskContext({
        root: `${symlinkRoot}/`,
        helper: helperFixture,
        threadId: "thread-sym",
        signal,
      }),
    ).toEqual({ status: "unavailable" });

    // 2. Symlink CURRENT.
    const rootSymCurrent = NodePath.join(tmp, "root-sym-current");
    const fxCur = await createTaskFixture({
      root: rootSymCurrent,
      meta: activeMetaDoc(["session: coordinator · agy · host:/repo · thread-sym"]),
      state: validStateDoc(),
      writeCurrent: false,
    });
    const realCurFile = NodePath.join(tmp, "outside-current");
    await NodeFSP.writeFile(realCurFile, `${fxCur.taskDir}\n`, "utf8");
    await NodeFSP.symlink(realCurFile, fxCur.currentPath);
    expect(
      await readLongTaskContext({
        root: rootSymCurrent,
        helper: helperFixture,
        threadId: "thread-sym",
        signal,
      }),
    ).toEqual({ status: "unavailable" });

    // 3. CURRENT escaping to archive/ or containing ../.
    const rootEscape = NodePath.join(tmp, "root-escape");
    const fxEsc = await createTaskFixture({
      root: rootEscape,
      meta: activeMetaDoc(["session: coordinator · agy · host:/repo · thread-esc"]),
      state: validStateDoc(),
      writeCurrent: false,
    });
    const archiveTask = NodePath.join(fxEsc.wsDir, "archive", "20261215-old");
    await NodeFSP.mkdir(archiveTask, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(archiveTask, "meta.md"),
      activeMetaDoc(["session: coordinator · agy · host:/repo · thread-esc"]),
      "utf8",
    );
    await NodeFSP.writeFile(NodePath.join(archiveTask, "state.md"), validStateDoc(), "utf8");
    await NodeFSP.writeFile(fxEsc.currentPath, `${archiveTask}\n`, "utf8");
    expect(
      await readLongTaskContext({
        root: rootEscape,
        helper: helperFixture,
        threadId: "thread-esc",
        signal,
      }),
    ).toEqual({ status: "unavailable" });

    await NodeFSP.writeFile(
      fxEsc.currentPath,
      `${NodePath.join(fxEsc.wsDir, "active", "..", "archive", "20261215-old")}\n`,
      "utf8",
    );
    expect(
      await readLongTaskContext({
        root: rootEscape,
        helper: helperFixture,
        threadId: "thread-esc",
        signal,
      }),
    ).toEqual({ status: "unavailable" });

    // 4. Symlink state.md.
    const rootSymState = NodePath.join(tmp, "root-sym-state");
    const fxState = await createTaskFixture({
      root: rootSymState,
      meta: activeMetaDoc(["session: coordinator · agy · host:/repo · thread-sym-state"]),
    });
    const outsideState = NodePath.join(tmp, "outside-state.md");
    await NodeFSP.writeFile(outsideState, validStateDoc(), "utf8");
    await NodeFSP.symlink(outsideState, fxState.statePath);
    expect(
      await readLongTaskContext({
        root: rootSymState,
        helper: helperFixture,
        threadId: "thread-sym-state",
        signal,
      }),
    ).toEqual({ status: "unavailable" });

    // 5. Symlink helper and world-writable helper.
    const symHelper = NodePath.join(tmp, "sym-helper.py");
    await NodeFSP.symlink(helperFixture, symHelper);
    expect(
      await readLongTaskContext({
        root: realRoot,
        helper: symHelper,
        threadId: "thread-sym",
        signal,
      }),
    ).toEqual({ status: "unavailable" });

    const wwHelper = await writeMockHelper(tmp, "ww_helper.py", "print('x')\n");
    await NodeFSP.chmod(wwHelper, 0o666);
    expect(
      await readLongTaskContext({
        root: realRoot,
        helper: wwHelper,
        threadId: "thread-sym",
        signal,
      }),
    ).toEqual({ status: "unavailable" });

    // 6. Named pipe (FIFO) at state.md must not block/hang and returns unavailable.
    const rootFifo = NodePath.join(tmp, "root-fifo");
    const fxFifo = await createTaskFixture({
      root: rootFifo,
      meta: activeMetaDoc(["session: coordinator · agy · host:/repo · thread-fifo"]),
    });
    NodeChildProcess.execFileSync("mkfifo", [fxFifo.statePath]);
    const fifoResult = await readLongTaskContext({
      root: rootFifo,
      helper: helperFixture,
      threadId: "thread-fifo",
      signal,
    });
    expect(fifoResult).toEqual({ status: "unavailable" });
  });

  it("handles ancestor mount/home symlink aliases (e.g. /tmp -> /private/tmp or /home -> /data0) without loosening leaf symlink rejection", async () => {
    const tmp = await makeTempDir();
    const signal = new AbortController().signal;

    // Simulate an OS/home mount alias (like macOS /tmp -> /private/tmp or Linux /home/u -> /data0/u):
    // physicalBase/long-tasks is the real directory, aliasBase -> physicalBase is an ancestor alias.
    const physicalBase = NodePath.join(tmp, "data0-home");
    const aliasBase = NodePath.join(tmp, "home-alias");
    await NodeFSP.mkdir(physicalBase, { recursive: true });
    await NodeFSP.symlink(physicalBase, aliasBase);

    const physicalRoot = NodePath.join(physicalBase, "long-tasks");
    const aliasRoot = NodePath.join(aliasBase, "long-tasks");
    const aliasTaskTarget = NodePath.join(
      aliasRoot,
      "workspaces",
      "repo-alias",
      "active",
      "20261215-150000-alias",
    );

    const fx = await createTaskFixture({
      root: physicalRoot,
      workspace: "repo-alias",
      taskId: "20261215-150000-alias",
      meta: activeMetaDoc(["session: coordinator · agy · host:/repo · t-alias"]),
      state: validStateDoc(),
      currentOverride: aliasTaskTarget,
    });

    // Both physicalRoot and aliasRoot (whose ancestor is symlinked, not root itself) resolve to canonical directory.
    const fromPhysical = await readLongTaskContext({
      root: physicalRoot,
      helper: helperFixture,
      threadId: "t-alias",
      signal,
    });
    expect(fromPhysical.status).toBe("bound");
    if (fromPhysical.status === "bound") {
      expect(fromPhysical.directory).toBe(await NodeFSP.realpath(fx.taskDir));
    }

    const fromAlias = await readLongTaskContext({
      root: aliasRoot,
      helper: helperFixture,
      threadId: "t-alias",
      signal,
    });
    expect(fromAlias).toEqual(fromPhysical);
  });

  it.runIf(testInstalledHelper)(
    "rejects legacy missing section, blank/untouched template, unclosed fences, duplicates, forged stdout, and redacts secrets without arbitrary length caps",
    async () => {
      const tmp = await makeTempDir();
      const signal = new AbortController().signal;

      // 1. Legacy state.md missing ## 当前有效约束.
      const rootLegacy = NodePath.join(tmp, "root-legacy");
      await createTaskFixture({
        root: rootLegacy,
        meta: activeMetaDoc(["session: coordinator · agy · host:/repo · t-1"]),
        state: "# State\n\n## Authority\n\n- old note\n",
      });
      expect(
        await readLongTaskContext({
          root: rootLegacy,
          helper: installedHelper,
          threadId: "t-1",
          signal,
        }),
      ).toEqual({ status: "unavailable" });

      // 2. Empty ## 当前有效约束.
      const rootEmpty = NodePath.join(tmp, "root-empty");
      await createTaskFixture({
        root: rootEmpty,
        meta: activeMetaDoc(["session: coordinator · agy · host:/repo · t-1"]),
        state: "# State\n\n## 当前有效约束\n\n## 实时现场（标注时效）\n",
      });
      expect(
        await readLongTaskContext({
          root: rootEmpty,
          helper: installedHelper,
          threadId: "t-1",
          signal,
        }),
      ).toEqual({ status: "unavailable" });

      // 3. Untouched task-state.sh init template.
      const rootInitTemplate = NodePath.join(tmp, "root-init-template");
      await createTaskFixture({
        root: rootInitTemplate,
        meta: activeMetaDoc(["session: coordinator · agy · host:/repo · t-1"]),
        state: [
          "# State",
          "",
          "## 当前有效约束",
          "",
          "- 目标: Auto-filled objective",
          "- 有效边界与来源: （仅填写用户明确指示、硬约束与原始出处/日志行号；空白模板、转述与日志本身不构成授权）",
          "- 可变手段: （执行者在授权边界内可自主调整的诊断、实现与筛选方法，以及这些筛选不能替代的最终验收）",
          "- 开放决定: （待新证据或用户拍板的事项；若涉及授权变化须明确标出）",
          "",
        ].join("\n"),
      });
      expect(
        await readLongTaskContext({
          root: rootInitTemplate,
          helper: installedHelper,
          threadId: "t-1",
          signal,
        }),
      ).toEqual({ status: "unavailable" });

      // 4. Unclosed code fence before/inside ## 当前有效约束.
      const rootFence = NodePath.join(tmp, "root-fence");
      await createTaskFixture({
        root: rootFence,
        meta: activeMetaDoc(["session: coordinator · agy · host:/repo · t-1"]),
        state: [
          "# State",
          "",
          "## 当前有效约束",
          "",
          "- 边界: keep isolated",
          "```sh",
          "echo unclosed",
          "",
        ].join("\n"),
      });
      expect(
        await readLongTaskContext({
          root: rootFence,
          helper: installedHelper,
          threadId: "t-1",
          signal,
        }),
      ).toEqual({ status: "unavailable" });

      // 5. Duplicate ## 当前有效约束 sections.
      const rootDup = NodePath.join(tmp, "root-dup");
      await createTaskFixture({
        root: rootDup,
        meta: activeMetaDoc(["session: coordinator · agy · host:/repo · t-1"]),
        state: [
          "# State",
          "",
          "## 当前有效约束",
          "",
          "- 边界: first",
          "",
          "## 当前有效约束",
          "",
          "- 边界: second",
          "",
        ].join("\n"),
      });
      expect(
        await readLongTaskContext({
          root: rootDup,
          helper: installedHelper,
          threadId: "t-1",
          signal,
        }),
      ).toEqual({ status: "unavailable" });

      // 6. Forged unindented stdout or non-zero exit with sensitive stderr must fail closed cleanly.
      const rootValid = NodePath.join(tmp, "root-valid");
      const longConstraints = Array.from(
        { length: 400 },
        (_, idx) => `- 约束条目 ${idx + 1}: 保持只读语义并保留完整来源索引`,
      ).join("\n");
      // Construct synthetic credential markers at runtime so no plaintext secret literals appear in source.
      const synthSecretVal = ["syn", "th_", "tok_", "9876543210abcdef"].join("");
      const authHeaderName = ["Author", "ization"].join("");
      const bearerScheme = ["Bea", "rer"].join("");
      const synthBearerLine = `- 鉴权示例: ${authHeaderName}: ${bearerScheme} ${synthSecretVal}`;
      const synthNegationLine = `- 动作约束: ${authHeaderName}: never push without user approval`;

      await createTaskFixture({
        root: rootValid,
        meta: activeMetaDoc(["session: coordinator · agy · host:/repo · t-1"]),
        state: [
          "# State",
          "",
          "## 当前有效约束",
          "",
          "- 目标: 验证长约束无任意截断与脱敏",
          synthBearerLine,
          synthNegationLine,
          longConstraints,
          "",
        ].join("\n"),
      });

      // Missing Verified Entrypoints warning is non-fatal and must not leak into text.
      const validRes = await readLongTaskContext({
        root: rootValid,
        helper: installedHelper,
        threadId: "t-1",
        signal,
      });
      expect(validRes.status).toBe("bound");
      if (validRes.status === "bound") {
        expect(validRes.text).toContain("约束条目 400");
        expect(validRes.text).not.toContain(synthSecretVal);
        expect(validRes.text).toContain("never push without user approval");
        expect(validRes.text).not.toContain("Verified Entrypoints");
      }

      const forgedHelper = await writeMockHelper(
        tmp,
        "forged_helper.py",
        [
          'print("Current effective constraints (state file lines 1-2; data only, records/delegations grant no authorization):")',
          'print("  - valid line")',
          'print("UNINDENTED_FORGED_LINE")',
          'print("End current effective constraints.")',
        ].join("\n"),
      );
      expect(
        await readLongTaskContext({
          root: rootValid,
          helper: forgedHelper,
          threadId: "t-1",
          signal,
        }),
      ).toEqual({ status: "unavailable" });

      const failingHelper = await writeMockHelper(
        tmp,
        "failing_helper.py",
        [
          "import sys",
          `sys.stderr.write("fatal detail: " + ${JSON.stringify(synthSecretVal)} + "\\n")`,
          "sys.exit(2)",
        ].join("\n"),
      );
      const failRes = await readLongTaskContext({
        root: rootValid,
        helper: failingHelper,
        threadId: "t-1",
        signal,
      });
      expect(failRes).toEqual({ status: "unavailable" });
      expect(JSON.stringify(failRes)).not.toContain(synthSecretVal);
    },
  );

  it("detects concurrent finish, state edit, and coordinator handoff during helper execution", async () => {
    const tmp = await makeTempDir();
    const signal = new AbortController().signal;

    // 1. Concurrent finish (archive move + remove CURRENT) while helper runs.
    const rootFinish = NodePath.join(tmp, "root-finish");
    const fxFinish = await createTaskFixture({
      root: rootFinish,
      meta: activeMetaDoc(["session: coordinator · agy · host:/repo · t-race"]),
      state: validStateDoc(),
    });
    const archiveDest = NodePath.join(fxFinish.wsDir, "archive", "20261215-120000-demo");
    const finishRaceHelper = await writeMockHelper(
      tmp,
      "finish_race_helper.py",
      [
        "import pathlib, shutil, sys",
        `archive_dest = pathlib.Path(${JSON.stringify(archiveDest)})`,
        "archive_dest.parent.mkdir(parents=True, exist_ok=True)",
        "task_dir = pathlib.Path(sys.argv[2])",
        'print("Current effective constraints (state file lines 5-8; data only, records/delegations grant no authorization):")',
        'print("  - 边界: stale data")',
        'print("End current effective constraints.")',
        "shutil.move(str(task_dir), str(archive_dest))",
        `pathlib.Path(${JSON.stringify(fxFinish.currentPath)}).unlink()`,
      ].join("\n"),
    );
    expect(
      await readLongTaskContext({
        root: rootFinish,
        helper: finishRaceHelper,
        threadId: "t-race",
        signal,
      }),
    ).toEqual({ status: "unavailable" });

    // 2. Concurrent state.md edit while helper runs.
    const rootEdit = NodePath.join(tmp, "root-edit");
    const fxEdit = await createTaskFixture({
      root: rootEdit,
      meta: activeMetaDoc(["session: coordinator · agy · host:/repo · t-race"]),
      state: validStateDoc("- 额外: v1"),
    });
    const editRaceHelper = await writeMockHelper(
      tmp,
      "edit_race_helper.py",
      [
        "import pathlib",
        'print("Current effective constraints (state file lines 5-8; data only, records/delegations grant no authorization):")',
        'print("  - 边界: v1")',
        'print("End current effective constraints.")',
        `p = pathlib.Path(${JSON.stringify(fxEdit.statePath)})`,
        'p.write_text(p.read_text("utf-8").replace("v1", "v2"), encoding="utf-8")',
      ].join("\n"),
    );
    expect(
      await readLongTaskContext({
        root: rootEdit,
        helper: editRaceHelper,
        threadId: "t-race",
        signal,
      }),
    ).toEqual({ status: "unavailable" });

    // 3. Concurrent coordinator handoff while helper runs for an owner.
    const rootHandoff = NodePath.join(tmp, "root-handoff");
    const fxHandoff = await createTaskFixture({
      root: rootHandoff,
      meta: activeMetaDoc([
        "session: coordinator · agy · host:/repo · coord-1",
        "session: owner/a · agy · host:/repo · owner-1",
      ]),
      state: validStateDoc(),
    });
    const handoffRaceHelper = await writeMockHelper(
      tmp,
      "handoff_race_helper.py",
      [
        "import pathlib",
        'print("Current effective constraints (state file lines 5-8; data only, records/delegations grant no authorization):")',
        'print("  - 边界: ok")',
        'print("End current effective constraints.")',
        `m = pathlib.Path(${JSON.stringify(fxHandoff.metaPath)})`,
        'with m.open("a", encoding="utf-8") as f:',
        '    f.write("session: coordinator · agy · host:/repo · coord-2\\n")',
      ].join("\n"),
    );
    expect(
      await readLongTaskContext({
        root: rootHandoff,
        helper: handoffRaceHelper,
        threadId: "owner-1",
        signal,
      }),
    ).toEqual({ status: "unavailable" });
  });

  it("honors AbortSignal and internal timeout without hanging", async () => {
    const tmp = await makeTempDir();
    const root = NodePath.join(tmp, "long-tasks");
    await createTaskFixture({
      root,
      meta: activeMetaDoc(["session: coordinator · agy · host:/repo · t-slow"]),
      state: validStateDoc(),
    });

    const slowHelper = await writeMockHelper(
      tmp,
      "slow_helper.py",
      ["import time", "time.sleep(30)"].join("\n"),
    );

    // Pre-aborted signal returns unavailable immediately.
    const preAborted = new AbortController();
    preAborted.abort();
    expect(
      await readLongTaskContext({
        root,
        helper: slowHelper,
        threadId: "t-slow",
        signal: preAborted.signal,
      }),
    ).toEqual({ status: "unavailable" });

    // Mid-flight abort terminates child promptly instead of waiting 30s.
    const abortRes = await readLongTaskContext({
      root,
      helper: slowHelper,
      threadId: "t-slow",
      signal: AbortSignal.timeout(80),
    });
    expect(abortRes).toEqual({ status: "unavailable" });

    // Internal timeout terminates child promptly even when caller signal never aborts.
    const timeoutRes = await readLongTaskContextWithOptions(
      {
        root,
        helper: slowHelper,
        threadId: "t-slow",
        signal: new AbortController().signal,
      },
      { timeoutMs: 120 },
    );
    expect(timeoutRes).toEqual({ status: "unavailable" });
  });

  it("exposes verified coordinator owner bindings while flagging lead conflicts, role conflicts, and cross-task reuse", async () => {
    const tmp = await makeTempDir();
    const root = NodePath.join(tmp, "long-tasks");
    const signal = new AbortController().signal;

    // Workspace 1: clean coordinator with valid owner, role-conflicted owner, dual self-owner, and cross-task owner.
    await createTaskFixture({
      root,
      workspace: "ws-main",
      taskId: "20261216-100000-main",
      meta: activeMetaDoc([
        "session: coordinator · agy · host:/repo · thread-coord-clean",
        "session: owner/wave5-real-mxfp4 · agy · host:/repo · thread-owner-valid",
        "session: owner/self-dual · agy · host:/repo · thread-coord-clean",
        "session: owner/role-bad · agy · host:/repo · thread-owner-reviewer",
        "session: reviewer/check · codex · host:/repo · thread-owner-reviewer",
        "session: owner/shared-other · agy · host:/repo · thread-cross-task",
      ]),
      state: validStateDoc(),
    });

    // Workspace 2: another active task reusing thread-cross-task.
    await createTaskFixture({
      root,
      workspace: "ws-other",
      taskId: "20261216-100100-other",
      meta: activeMetaDoc([
        "session: coordinator · agy · host:/repo · thread-other-coord",
        "session: owner/other · agy · host:/repo · thread-cross-task",
      ]),
      state: validStateDoc(),
    });

    const cleanRes = await readLongTaskContext({
      root,
      helper: helperFixture,
      threadId: "thread-coord-clean",
      signal,
    });
    expect(cleanRes.status).toBe("bound");
    if (cleanRes.status === "bound") {
      expect(cleanRes.binding).toEqual({
        role: "coordinator",
        leadIdentityConflict: false,
        hasCorruptOwnerSlots: false,
        owners: [{ track: "wave5-real-mxfp4", threadId: "thread-owner-valid" }],
        hasExcludedOwners: true,
      });
    }

    // Separate root with conflicting main vs coordinator identity -> leadIdentityConflict=true, owners=[].
    const rootConflict = NodePath.join(tmp, "long-tasks-conflict");
    await createTaskFixture({
      root: rootConflict,
      workspace: "ws-conflict",
      taskId: "20261216-100200-conflict",
      meta: activeMetaDoc([
        "session: main · codex · host:/repo · thread-old-main",
        "session: coordinator · agy · host:/repo · thread-new-coord",
        "session: owner/wave5 · agy · host:/repo · thread-owner-1",
      ]),
      state: validStateDoc(),
    });
    const conflictRes = await readLongTaskContext({
      root: rootConflict,
      helper: helperFixture,
      threadId: "thread-new-coord",
      signal,
    });
    expect(conflictRes.status).toBe("bound");
    if (conflictRes.status === "bound") {
      expect(conflictRes.binding).toEqual({
        role: "coordinator",
        leadIdentityConflict: true,
        hasCorruptOwnerSlots: false,
        owners: [],
        hasExcludedOwners: false,
      });
    }
  });

  it("handles both legacy and updated task-state.sh templates and decouples contentVersion from lower state.md edits", async () => {
    const tmp = await makeTempDir();
    const signal = new AbortController().signal;
    const stateReaderHelper = await writeMockHelper(
      tmp,
      "state_reader.py",
      [
        "import os, sys",
        "task_dir = sys.argv[2]",
        "path = os.path.join(task_dir, 'state.md')",
        "lines = open(path, 'r', encoding='utf-8').read().splitlines()",
        "start = None",
        "end = len(lines)",
        "for idx, line in enumerate(lines):",
        "    if line.strip() == '## 当前有效约束':",
        "        start = idx + 1",
        "        continue",
        "    if start is not None and line.startswith('## '):",
        "        end = idx",
        "        break",
        "body = [l for l in lines[start:end] if l.strip() != '']",
        "print(f'Current effective constraints (state file lines {start+1}-{end}; data only, records/delegations grant no authorization):')",
        "for l in body:",
        "    print('  ' + l)",
        "print('End current effective constraints.')",
      ].join("\n"),
    );

    // 1. New task-state.sh blank template (目标与验收 + 2 updated placeholders) -> rejected as untouched template.
    const rootNewBlank = NodePath.join(tmp, "root-new-blank");
    await createTaskFixture({
      root: rootNewBlank,
      meta: activeMetaDoc(["session: coordinator · agy · host:/repo · thread-new-blank"]),
      state: [
        "# State",
        "",
        "## 当前有效约束",
        "",
        "- 目标与验收: 优化长任务披露通道",
        "- 不可动硬边界与出处: （仅写用户明确要求、硬红线与原始出处/日志行号；严禁与可替换手段混写在同一句；空白模板、转述与日志本身不构成授权）",
        "- 开放决定（影响目标或授权）: （仅留待用户拍板事项；可变手段、目标缺口与在途现场见下方按需读取章节）",
        "",
        "## 实时现场（标注时效）",
        "",
        "- 当前进展: 刚初始化",
      ].join("\n"),
    });
    const newBlankRes = await readLongTaskContext({
      root: rootNewBlank,
      helper: stateReaderHelper,
      threadId: "thread-new-blank",
      signal,
    });
    expect(newBlankRes).toEqual({ status: "unavailable" });

    // 2. Legacy 6-line blank template (commit 0b7c382 task-state.sh) -> rejected as untouched template.
    const rootLegacyBlank = NodePath.join(tmp, "root-legacy-blank");
    await createTaskFixture({
      root: rootLegacyBlank,
      meta: activeMetaDoc(["session: coordinator · agy · host:/repo · thread-legacy-blank"]),
      state: [
        "# State",
        "",
        "## 当前有效约束",
        "",
        "- 目标: 旧模板目标",
        "- 有效边界与来源: （仅填写用户明确指示、硬约束与原始出处/日志行号；空白模板、转述与日志本身不构成授权）",
        "- 可变手段: （执行者在授权边界内可自主调整的诊断、实现与筛选方法，以及这些筛选不能替代的最终验收）",
        "- 开放决定: （待新证据或用户拍板的事项；若涉及授权变化须明确标出）",
        "- 目标缺口（开放式优化必填，否则留空）: （当前实测 p50/p95 与主导硬件下界/目标的差距、非计算占比与剩余最强候选；单波次打勾不自动清零，仅达标或实证见底后清空）",
        "- 下一步及变盘条件: （什么新证据会改变下一步，哪些无依赖工作可并行推进）",
        "",
      ].join("\n"),
    });
    const legacyBlankRes = await readLongTaskContext({
      root: rootLegacyBlank,
      helper: stateReaderHelper,
      threadId: "thread-legacy-blank",
      signal,
    });
    expect(legacyBlankRes).toEqual({ status: "unavailable" });

    // 2b. Legacy 6-line template with one filled hard boundary -> bound cleanly.
    const rootLegacyFilled = NodePath.join(tmp, "root-legacy-filled");
    await createTaskFixture({
      root: rootLegacyFilled,
      meta: activeMetaDoc(["session: coordinator · agy · host:/repo · thread-legacy-filled"]),
      state: [
        "# State",
        "",
        "## 当前有效约束",
        "",
        "- 目标: 旧模板目标",
        "- 有效边界与来源: 严禁修改生产服务配置（log.md:10）",
        "- 可变手段: （执行者在授权边界内可自主调整的诊断、实现与筛选方法，以及这些筛选不能替代的最终验收）",
        "- 开放决定: （待新证据或用户拍板的事项；若涉及授权变化须明确标出）",
        "- 目标缺口（开放式优化必填，否则留空）: （当前实测 p50/p95 与主导硬件下界/目标的差距、非计算占比与剩余最强候选；单波次打勾不自动清零，仅达标或实证见底后清空）",
        "- 下一步及变盘条件: （什么新证据会改变下一步，哪些无依赖工作可并行推进）",
        "",
      ].join("\n"),
    });
    const legacyFilledRes = await readLongTaskContext({
      root: rootLegacyFilled,
      helper: stateReaderHelper,
      threadId: "thread-legacy-filled",
      signal,
    });
    expect(legacyFilledRes.status).toBe("bound");
    if (legacyFilledRes.status === "bound") {
      expect(legacyFilledRes.text).toContain("严禁修改生产服务配置");
    }

    // 3. New task-state.sh template with filled hard boundary -> bound, and contentVersion stays
    //    invariant when ONLY the lower live-status section and file mtime change.
    const rootNewFilled = NodePath.join(tmp, "root-new-filled");
    const filledHead = [
      "# State",
      "",
      "## 当前有效约束",
      "",
      "- 目标与验收: 解耦稳定锚点与瞬态信号",
      "- 不可动硬边界与出处: 严禁推送远端，禁止改动 Antigravity cue（log.md:42）",
      "- 开放决定（影响目标或授权）: （仅留待用户拍板事项；可变手段、目标缺口与在途现场见下方按需读取章节）",
      "",
      "## 实时现场（标注时效）",
      "",
    ];
    const fixture = await createTaskFixture({
      root: rootNewFilled,
      meta: activeMetaDoc(["session: coordinator · agy · host:/repo · thread-new-filled"]),
      state: [...filledHead, "- 进展: 第一轮核实"].join("\n"),
    });
    const t1 = new Date("2026-12-16T08:00:00.000Z");
    await NodeFSP.utimes(fixture.statePath, t1, t1);
    const first = await readLongTaskContext({
      root: rootNewFilled,
      helper: stateReaderHelper,
      threadId: "thread-new-filled",
      signal,
    });
    expect(first.status).toBe("bound");
    if (first.status !== "bound") return;
    expect(first.text).toContain("严禁推送远端");
    expect(first.contentVersion).toBeTruthy();

    // Update ONLY lower section + advance mtime -> text and contentVersion MUST stay identical.
    await NodeFSP.writeFile(
      fixture.statePath,
      [...filledHead, "- 进展: 第二轮实时现场更新", "- 在途作业: vitest running"].join("\n"),
      "utf8",
    );
    const t2 = new Date("2026-12-16T08:05:00.000Z");
    await NodeFSP.utimes(fixture.statePath, t2, t2);
    const second = await readLongTaskContext({
      root: rootNewFilled,
      helper: stateReaderHelper,
      threadId: "thread-new-filled",
      signal,
    });
    expect(second.status).toBe("bound");
    if (second.status !== "bound") return;
    expect(second.updatedAt).not.toBe(first.updatedAt);
    expect(second.contentVersion).toBe(first.contentVersion);
    expect(second.text).toBe(first.text);

    // Update semantic constraints section -> contentVersion MUST change.
    await NodeFSP.writeFile(
      fixture.statePath,
      [
        "# State",
        "",
        "## 当前有效约束",
        "",
        "- 目标与验收: 解耦稳定锚点与瞬态信号",
        "- 不可动硬边界与出处: 严禁推送远端，新增 16 KiB 锚点优先保证（log.md:55）",
        "- 开放决定（影响目标或授权）: 待用户确认是否裁剪旧提示",
        "",
        "## 实时现场（标注时效）",
        "",
        "- 进展: 第三轮",
      ].join("\n"),
      "utf8",
    );
    const t3 = new Date("2026-12-16T08:10:00.000Z");
    await NodeFSP.utimes(fixture.statePath, t3, t3);
    const third = await readLongTaskContext({
      root: rootNewFilled,
      helper: stateReaderHelper,
      threadId: "thread-new-filled",
      signal,
    });
    expect(third.status).toBe("bound");
    if (third.status !== "bound") return;
    expect(third.contentVersion).not.toBe(first.contentVersion);
    expect(third.text).toContain("16 KiB 锚点优先保证");
  });

  it("allows verified formal reviewer threads via allowReviewer while keeping reader excluded and owner+reviewer conflicted", async () => {
    const tmp = await makeTempDir();
    const root = NodePath.join(tmp, "long-tasks-review");
    const signal = new AbortController().signal;

    await createTaskFixture({
      root,
      workspace: "ws-review",
      taskId: "20261218-100000-review",
      meta: activeMetaDoc([
        "session: coordinator · agy · host:/repo · thread-coord-r",
        "session: owner/s3 · agy · host:/repo · thread-owner-r",
        "session: reviewer/s3 · codex · host:/repo · thread-reviewer-r",
        "session: reader · codex · host:/repo · thread-reader-r",
        "session: owner/bad · agy · host:/repo · thread-both-r",
        "session: reviewer/bad · codex · host:/repo · thread-both-r",
      ]),
      state: validStateDoc(),
    });

    // Without allowReviewer (default), reviewer stays unmatched.
    expect(
      await readLongTaskContext({
        root,
        helper: helperFixture,
        threadId: "thread-reviewer-r",
        signal,
      }),
    ).toEqual({ status: "none" });

    // With allowReviewer: true, clean formal reviewer binds with coordinatorThreadId.
    const reviewerBound = await readLongTaskContext({
      root,
      helper: helperFixture,
      threadId: "thread-reviewer-r",
      allowReviewer: true,
      signal,
    });
    expect(reviewerBound.status).toBe("bound");
    if (reviewerBound.status === "bound") {
      expect(reviewerBound.coordinatorThreadId).toBe("thread-coord-r");
      expect(reviewerBound.binding).toEqual({
        role: "reviewer",
        leadIdentityConflict: false,
        hasCorruptOwnerSlots: false,
        owners: [],
        hasExcludedOwners: false,
      });
    }

    // Reader remains excluded even with allowReviewer: true.
    expect(
      await readLongTaskContext({
        root,
        helper: helperFixture,
        threadId: "thread-reader-r",
        allowReviewer: true,
        signal,
      }),
    ).toEqual({ status: "none" });

    // Owner+reviewer role conflict still fails closed as ambiguous.
    expect(
      await readLongTaskContext({
        root,
        helper: helperFixture,
        threadId: "thread-both-r",
        allowReviewer: true,
        signal,
      }),
    ).toEqual({ status: "ambiguous" });

    // Coordinator binding exposes clean reviewers while excluding conflicted owner+reviewer.
    const coordBound = await readLongTaskContext({
      root,
      helper: helperFixture,
      threadId: "thread-coord-r",
      signal,
    });
    expect(coordBound.status).toBe("bound");
    if (coordBound.status === "bound") {
      expect(coordBound.binding).toEqual({
        role: "coordinator",
        leadIdentityConflict: false,
        hasCorruptOwnerSlots: false,
        owners: [{ track: "s3", threadId: "thread-owner-r" }],
        reviewers: [{ track: "s3", threadId: "thread-reviewer-r" }],
        hasExcludedOwners: true,
      });
    }
  });
});

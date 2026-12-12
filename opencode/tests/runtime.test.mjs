import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { TaskStore } from "../scripts/task.mjs";
import { TaskWorker } from "../scripts/task-worker.mjs";
import { readyTask } from "./task-fixture.mjs";

const require = createRequire(new URL("../scripts/package.json", import.meta.url));
const { createSharedAcpRuntime, createAgentRegistry } = await import(pathToFileURL(require.resolve("acpx/runtime")));

test("pinned runtime: closeStream retains result and journal, and immediate turn.cancel prevents prompting", { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pinned-thin-")); fs.chmodSync(base, 0o700);
  const previous = { ...process.env }; process.env.HOME = base; process.env.TASK_FIXTURE_LOG = path.join(base, "executions");
  const store = new TaskStore(base), runtimes = [], handles = [];
  const create = () => {
    const runtime = createSharedAcpRuntime({ cwd: base, permissionMode: "deny-all", nonInteractivePermissions: "deny", authPolicy: "skip", ttlMs: 10000,
      agentRegistry: createAgentRegistry({ overrides: { opencode: [process.execPath, fileURLToPath(new URL("./acp.fixture.mjs", import.meta.url))] } }) });
    runtimes.push(runtime); return runtime;
  };
  let closes = 0;
  try {
    for (const [key, prompt, expected] of [["first", "produce final answer", "Pinned ACP result"], ["slow", "long tool", "Slow tool completed"], ["failed", "provider failed", null]]) {
      const task = readyTask(store, { key, prompt }), runtime = create(), start = runtime.startTurn.bind(runtime);
      runtime.startTurn = (input) => {
        const turn = start(input), close = turn.closeStream.bind(turn);
        turn.closeStream = async () => { closes++; await close(); assert.equal((await turn.events[Symbol.asyncIterator]().next()).done, true); };
        return turn;
      };
      const worker = new TaskWorker(store, { runtime, pollMs: 20 });
      const before = Date.now(); await worker.run(task, { deliver: false }); handles.push(task.handle);
      assert.ok(Date.now() - before < 9000); assert.equal(task.phase, "finished");
      const result = store.summary(task, { output: true });
      assert.equal(result.result_status, expected ? "success" : "error"); assert.equal(result.output_incomplete, false);
      if (expected) assert.equal(result.output, expected);
      else { assert.equal(result.execution_error.reason, "QUEUE_RUNTIME_PROMPT_FAILED"); assert.equal(JSON.stringify(task).includes("provider.internal"), false); }
    }
    assert.equal(closes, 3);
    const observer = create(), handle = handles[0], events = [];
    for await (const event of observer.watchSession({ handle, signal: AbortSignal.timeout(3000) })) {
      events.push(event.type); if (event.type === "turn_result") break;
    }
    assert.ok(events.includes("message")); assert.ok(events.includes("turn_started"));
    await assert.rejects(async () => {
      for await (const event of observer.watchSession({ handle, cursor: "invalid", signal: AbortSignal.timeout(1000) })) void event;
    }, (error) => error.code === "WATCH_CURSOR_INVALID");
    const turn = observer.startTurn({ handle, text: "must never prompt", mode: "prompt", requestId: "cancel-immediately" });
    assert.equal(turn.requestId, "cancel-immediately");
    await turn.closeStream();
    await turn.cancel();
    assert.equal((await turn.result).status, "cancelled");
    assert.equal(fs.readFileSync(process.env.TASK_FIXTURE_LOG, "utf8").trim().split("\n").length, 3);
  } finally {
    const cleanup = create(); for (const handle of handles) await cleanup.close({ handle, reason: "fixture cleanup" }).catch(() => {});
    await Promise.all(runtimes.map((runtime) => runtime.shutdown()));
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]; Object.assign(process.env, previous);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

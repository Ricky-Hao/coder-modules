import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { TaskStore } from "../scripts/task.mjs";
import { readyTask } from "./task-fixture.mjs";
import { stopFixtureProcesses, finishFixture, recordFixtureSpawns, fixtureProcessSnapshot, processBirth } from "./cli-fixture.mjs";

const scripts = fileURLToPath(new URL("../scripts/", import.meta.url));
const quote = (value) => `'${value.replaceAll("'", "'\"'\"'")}'`;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("real wrapper/CLI: one control, durable launch, explicit recover, exact outbox, late canonical and request cancel isolation",
  { timeout: 120000 }, async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "module-cli-"));
    const root = path.join(base, "toolset"), version = path.join(root, "versions/fixture");
    fs.mkdirSync(version, { recursive: true, mode: 0o700 });
    for (const name of ["runtime.py", "agent_config.py", "git_ssh.py", "diagnostics.py", "safety.py", "profiles.py", "profile-env.json", "task.mjs", "task-worker.mjs", "task-launch.mjs", "task-cli.mjs", "task-acp.mjs", "task_activity.py"])
      fs.copyFileSync(path.join(scripts, name), path.join(version, name));
    const copiedCli = path.join(version, "task-cli.mjs");
    fs.writeFileSync(copiedCli, recordFixtureSpawns(fs.readFileSync(copiedCli, "utf8"), path.join(base, "drivers.ndjson")));
    fs.mkdirSync(path.join(version, "node/bin"), { recursive: true, mode: 0o700 });
    fs.copyFileSync(process.execPath, path.join(version, "node/bin/node"));
    fs.cpSync(fs.realpathSync(path.join(scripts, "node_modules")), path.join(version, "node_modules"), { recursive: true, verbatimSymlinks: true });
    for (const name of ["bin", "runtime", ...["home", "config", "data", "cache", "state", "tmp"].map((n) => `runtime/${n}`)])
      fs.mkdirSync(path.join(root, name), { mode: 0o700 });
    const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
    write(path.join(root, "owner.json"), { schema: 1, uid: process.getuid(), workspace_id: "cli-fixture" });
    write(path.join(version, "settings.json"), { install_root: root, workspace_id: "cli-fixture", runtime_profile: "env" });
    const seed = spawnSync("python3", ["-B", fileURLToPath(new URL("./agent_config_fixture.py", import.meta.url)), root, version, "cli-fixture"], { encoding: "utf8" });
    assert.equal(seed.status, 0, seed.stderr);
    const configFixture = JSON.parse(seed.stdout);
    fs.symlinkSync("versions/fixture", path.join(root, "active"));
    for (const tool of ["opencode", "opencode-task"])
      fs.writeFileSync(path.join(root, "bin", tool), `#!/usr/bin/env bash\nexec python3 -B ${quote(path.join(root, "active/runtime.py"))} ${tool} "$@"\n`, { mode: 0o700 });
    fs.writeFileSync(path.join(version, "opencode"), `#!/usr/bin/env bash\nexec ${quote(path.join(version, "node/bin/node"))} ${quote(fileURLToPath(new URL("./acp.fixture.mjs", import.meta.url)))} "$@"\n`, { mode: 0o700 });
    fs.mkdirSync(path.join(root, "runtime/home/.acpx"), { mode: 0o700 });
    write(path.join(root, "runtime/home/.acpx/config.json"), { defaultAgent: "opencode", defaultPermissions: "deny-all", nonInteractivePermissions: "deny", authPolicy: "skip",
      agents: { opencode: { argv: [path.join(root, "bin/opencode"), "acp"] } } });
    const progress = path.join(base, "progress-control"); fs.mkdirSync(progress, { mode: 0o700 });
    const env = { PATH: configFixture.path + ':' + process.env.PATH, HOME: base, CODEX_BASE_URL: "http://127.0.0.1:1/v1", CODEX_API_KEY: "synthetic-codex",
      COPILOT_BASE_URL: "http://127.0.0.1:1/v1", COPILOT_API_KEY: "synthetic-copilot", CODER_AGENT_TOKEN: "synthetic-agent-identity",
      TASK_FIXTURE_LOG: path.join(base, "executions"), TASK_FIXTURE_PROCESS_LOG: path.join(base, "processes"),
      TASK_FIXTURE_EVENT_LOG: path.join(base, "events.ndjson"), TASK_FIXTURE_PROGRESS_CONTROL: progress,
      TASK_FIXTURE_CONTROL_LOG: path.join(base, "model-controls"),
      LC_TASK_CALLBACK_URL: "private-protocol-field", UNLISTED_CALLBACK_BEARER: `tcb_${"e".repeat(43)}` };
    const cli = (args) => spawnSync(path.join(root, "bin/opencode-task"), args, { cwd: base, env, encoding: "utf8", timeout: 15000 });
    const checked = (args) => { const result = cli(args); assert.equal(result.status, 0, result.stderr); return JSON.parse(result.stdout); };
    const lines = (file) => fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
    const until = async (predicate, label, ms = 15000) => {
      const end = performance.now() + ms;
      while (!predicate()) { if (performance.now() > end) throw new Error(`fixture timeout: ${label}; root=${base}`); await pause(30); }
    };
    const seen = [], activity = [], receipts = new Map(); let drop = true;
    const webhook = http.createServer((req, res) => {
      let body = ""; req.on("data", (data) => { body += data; }); req.on("end", () => {
        if (req.method === "PATCH") {
          assert.equal(req.url, "/api/v2/workspaceagents/me/app-status");
          assert.equal(req.headers["coder-session-token"], env.CODER_AGENT_TOKEN);
          const value = JSON.parse(body); assert.equal(value.app_slug, "opencode-tasks");
          activity.push(value.state); res.writeHead(200); res.end(); return;
        }
        seen.push(body); const id = JSON.parse(body).callback_id;
        if (!receipts.has(id)) receipts.set(id, body);
        assert.equal(body, receipts.get(id));
        if (drop) { drop = false; req.socket.destroy(); }
        else { res.writeHead(202); res.end(JSON.stringify({ version: 1, receipt_id: "durable-fixture", accepted_at: new Date().toISOString() })); }
      });
    });
    await new Promise((resolve) => webhook.listen(0, "127.0.0.1", resolve));
    write(path.join(version, "settings.json"), { install_root: root, workspace_id: "cli-fixture", runtime_profile: "env",
      task_activity: { url: `http://127.0.0.1:${webhook.address().port}`, app_slug: "opencode-tasks" } });
    const git = (cwd, ...args) => {
      const result = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
    };
    const repo = path.join(base, "repo"), origin = path.join(base, "origin"); fs.mkdirSync(repo); fs.mkdirSync(origin);
    git(origin, "init", "--bare", "--initial-branch=main"); git(repo, "init", "--initial-branch=main");
    git(repo, "config", "user.name", "Fixture"); git(repo, "config", "user.email", "fixture@example.invalid");
    fs.writeFileSync(path.join(repo, "tracked"), "base\n"); git(repo, "add", "tracked"); git(repo, "commit", "-m", "base");
    git(repo, "remote", "add", "origin", origin); git(repo, "push", "origin", "main");
    git(repo, "push", "origin", "HEAD:refs/heads/rickyhao/stable");
    const baseSha = git(repo, "rev-parse", "HEAD");
    const callback = (letter) => ({ callback_id: `tcb_${letter.repeat(43)}`, callback_url: `http://127.0.0.1:${webhook.address().port}/api/agents/task-callbacks` });
    const input = (key, prompt, letter, extra = {}) => ({ schema_version: 1, key, prompt, callback: callback(letter),
      repo_path: repo, branch: `fixture/${key}`, worktree: `work-${key}`, ...extra });
    const inputFile = (value) => { const file = path.join(base, value.key + ".json"); write(file, value); return file; };
    const launch = (value, from) => checked(["launch", "--input-file", inputFile(value), ...(from ? ["--continue-from", from] : [])]);
    const load = (id) => JSON.parse(fs.readFileSync(path.join(root, "runtime/tasks-v3", id, "task.json"), "utf8"));
    const cancel = (id) => {
      const response = checked(["cancel", id]);
      assert.equal(fs.existsSync(path.join(root, "runtime/tasks-v3", id, "cancel.request")), true);
      assert.equal(response.cancel_requested, true);
      assert.equal(response.request_id, load(id).requestId);
      return response;
    };
    const box = (id) => { try { return JSON.parse(fs.readFileSync(path.join(root, "runtime/tasks-v3", id, "outbox.json"), "utf8")); } catch (error) { if (error.code !== "ENOENT") throw error; } };
    const controls = (id) => fixtureProcessSnapshot(base).filter((proof) => proof.role === "_run" && proof.taskId === id && proof.same_birth && !["Z", "X"].includes(proof.state));
    const killControl = async (id) => {
      const proofs = controls(id); assert.equal(proofs.length, 1); const proof = proofs[0];
      assert.equal(processBirth(proof.pid)?.ticks, proof.ticks); process.kill(proof.pid, "SIGKILL");
      await until(() => !controls(id).length, "control stopped");
    };
    let primaryError;
    try {
      assert.equal(JSON.parse(cli(["list"]).stderr).error.code, "TASK_STORE_MISSING");
      // This partial mock installation has no installed inventory for doctor.
      assert.equal(cli(["doctor"]).status, 1); await pause(250);
      assert.deepEqual(activity, []);
      const firstInput = input("first", "model selection", "a", { base: "rickyhao/stable" }), first = launch(firstInput);
      assert.equal(first.base_sha, baseSha); assert.equal(first.accepted, true);
      assert.equal(first.base, "rickyhao/stable");
      await until(() => box(first.task_id)?.attempts === 1, "lost receipt persisted");
      await until(() => load(first.task_id).coderActivity?.reported_state === "idle", "first final activity");
      assert.deepEqual(activity, ["working", "idle"]);
      const exact = box(first.task_id).body; await killControl(first.task_id);
      const activityCount = activity.length;
      const attempts = seen.length; await pause(300); assert.equal(seen.length, attempts);
      checked(["recover", first.task_id]);
      await until(() => box(first.task_id)?.state === "delivered", "explicit outbox recover");
      assert.equal(box(first.task_id).body, exact);
      const selected = JSON.parse(checked(["result", first.task_id]).output);
      assert.equal(selected.model, "codex/gpt-6.3-astra"); assert.equal(selected.effort, "high");
      assert.equal(selected.title.variant, "medium");
      assert.deepEqual(fs.readFileSync(env.TASK_FIXTURE_CONTROL_LOG, "utf8").trim().split("\n"), ["model"]);
      fs.writeFileSync(path.join(configFixture.source, "AGENTS.md"), "Rules updated before duplicate launch\n");
      git(configFixture.source, "add", "."); git(configFixture.source, "commit", "-m", "update rules");
      assert.equal(launch(firstInput).request_id, first.request_id);
      checked(["status", first.task_id]); checked(["list"]); assert.equal(cli(["doctor"]).status, 1);
      await pause(250); assert.equal(activity.length, activityCount);
      assert.equal(fs.readFileSync(path.join(root, "runtime/config/opencode/AGENTS.md"), "utf8"), "Rules updated before duplicate launch\n");
      const follow = launch({ schema_version: 1, key: "follow", prompt: "continuity", callback: callback("b") }, first.task_id);
      assert.equal(follow.base, first.base); assert.equal(follow.base_sha, first.base_sha);
      await until(() => box(follow.task_id)?.state === "delivered", "trusted followup");
      assert.equal(checked(["result", follow.task_id]).output, "Session turn 2");
      assert.equal(load(follow.task_id).handle.backendSessionId, load(first.task_id).handle.backendSessionId);

      let prior = follow.task_id;
      for (const [key, letter, permissions, allowed] of [
        ["deny-write", "k", { mode: "deny-all" }, false],
        ["policy-write", "l", { mode: "approve-all", policy: { autoDeny: ["edit"] } }, false],
        ["allow-write", "m", { mode: "approve-all", policy: {} }, true],
      ]) {
        const selected = launch({ schema_version: 1, key, prompt: "write fixture", callback: callback(letter),
          ...(permissions ? { permissions } : {}) }, prior);
        await until(() => box(selected.task_id)?.state === "delivered", "per-turn permissions");
        assert.match(checked(["result", selected.task_id]).output, allowed ? /Write permitted/ : /Write denied/);
        assert.equal(fs.existsSync(path.join(follow.worktree, "authorized-write.txt")), allowed);
        prior = selected.task_id;
      }

      const waiting = launch(input("waiting", "controlled task", "c"));
      await until(() => load(waiting.task_id).startedAt, "waiting started");
      await until(() => load(waiting.task_id).coderActivity?.reported_state === "working", "running activity");
      const waitingSession = load(waiting.task_id).handle.backendSessionId;
      await until(() => lines(env.TASK_FIXTURE_EVENT_LOG).some((event) => event.type === "prompt_received" &&
        event.sessionId === waitingSession), "original prompt received");
      fs.writeFileSync(path.join(progress, waitingSession + ".stall"), "stall");
      assert.equal(controls(waiting.task_id).length, 1);
      for (const name of ["monitor.lock", "worker.lock", "monitor.json", "worker.json"])
        assert.equal(fs.existsSync(path.join(root, "runtime/tasks-v3", waiting.task_id, name)), false);
      await killControl(waiting.task_id);
      const requestId = load(waiting.task_id).requestId;
      const executionCount = fs.readFileSync(env.TASK_FIXTURE_LOG, "utf8").trim().split("\n").length;
      assert.equal(cancel(waiting.task_id).cancel_status, "unconfirmed");
      await pause(350); assert.equal(controls(waiting.task_id).length, 0);
      checked(["recover", waiting.task_id]);
      await until(() => controls(waiting.task_id).length === 1, "original observer recovered");
      const observer = controls(waiting.task_id)[0];
      checked(["recover", waiting.task_id]);
      await until(() => controls(waiting.task_id).length === 1, "duplicate recover exits without lock");
      assert.equal(controls(waiting.task_id).length, 1);
      assert.equal(controls(waiting.task_id)[0].pid, observer.pid);
      assert.equal(cancel(waiting.task_id).cancel_status, "unconfirmed");
      assert.equal(checked(["status", waiting.task_id]).result_status, null);
      fs.writeFileSync(path.join(progress, waitingSession + ".finish"), "finish");
      await until(() => box(waiting.task_id)?.state === "delivered", "recovered original result delivered");
      const observed = checked(["result", waiting.task_id]);
      assert.equal(observed.result_status, "success"); assert.equal(observed.terminal_source, "watchSession.turn_result");
      assert.equal(observed.output, "Controlled result"); assert.equal(observed.cancel_status, "unconfirmed");
      assert.equal(load(waiting.task_id).requestId, requestId);
      assert.equal(fs.readFileSync(env.TASK_FIXTURE_LOG, "utf8").trim().split("\n").length, executionCount);
      assert.equal(lines(env.TASK_FIXTURE_EVENT_LOG).some((event) => event.type === "cancel" && event.sessionId === waitingSession), false);
      assert.equal(seen.filter((post) => JSON.parse(post).callback_id === callback("c").callback_id).length, 1);

      const late = launch(input("late", "controlled task", "d", { no_progress_timeout_seconds: 2 }));
      await until(() => load(late.task_id).startedAt, "controlled started");
      const sessionId = load(late.task_id).handle.backendSessionId;
      fs.writeFileSync(path.join(progress, sessionId + ".stall"), "stall");
      await until(() => box(late.task_id)?.state === "delivered", "one unknown callback");
      await until(() => load(late.task_id).coderActivity?.reported_state === "working", "unknown stays working");
      const body = box(late.task_id).body, posts = seen.length;
      assert.equal(checked(["status", late.task_id]).result_status, null);
      const busy = cli(["launch", "--input-file", inputFile({ schema_version: 1, key: "busy", prompt: "next", callback: callback("f") }), "--continue-from", late.task_id]);
      assert.equal(JSON.parse(busy.stdout).error.code, "CONTINUE_BUSY_OR_UNKNOWN");
      fs.writeFileSync(path.join(progress, sessionId + ".finish"), "finish");
      await until(() => load(late.task_id).result?.status === "success", "late canonical");
      assert.equal(checked(["result", late.task_id]).output, "Controlled result");
      assert.equal(box(late.task_id).body, body); assert.equal(seen.length, posts);
      await until(() => load(late.task_id).coderActivity?.reported_state === "idle", "late final activity");

      // 同一 session 的请求级 queued cancel；另一条 queued 请求继续执行。
      const source = load(late.task_id);
      const store = new TaskStore(path.join(root, "runtime/tasks-v3"));
      const internal = (key, prompt, letter) => readyTask(store, { key, prompt, callback: callback(letter) },
        { cwd: source.cwd, sessionKey: source.sessionKey,
          ...Object.fromEntries(["model", "modelConfig", "modelProfile"].map((name) => [name, source[name]])),
          continueFrom: source.id, handle: source.handle, noProgressMs: 15000 }).id;
      const active = internal("active", "wait for cancellation", "g");
      // 只此隔离测试通过内部原语派发排队请求，公开 submit 始终删除。
      const runInternal = (id) => {
        const child = spawn(path.join(root, "bin/opencode-task"), ["_run", id], { env, cwd: base, stdio: "ignore" });
        fs.appendFileSync(path.join(base, "drivers.ndjson"), JSON.stringify({ pid: child.pid, ticks: processBirth(child.pid).ticks, role: "_run", taskId: id }) + "\n");
        return child;
      };
      runInternal(active); await until(() => load(active).startedAt, "active original");
      await until(() => load(active).coderActivity?.reported_state === "working", "concurrent active activity");
      const concurrentActivity = activity.length;
      const inThisSession = () => lines(env.TASK_FIXTURE_EVENT_LOG).filter((event) => event.sessionId === sessionId);
      const activeCount = inThisSession().filter((event) => event.type === "prompt_received").length;
      const cancelled = internal("queued-cancel", "must never prompt in queue", "h"), survivor = internal("queued-survivor", "continuity", "i");
      runInternal(cancelled); runInternal(survivor);
      await until(() => load(cancelled).dispatchedAt && load(survivor).dispatchedAt, "two requests queued");
      assert.equal(controls(cancelled).length, 1);
      cancel(cancelled);
      await until(() => load(cancelled).result?.status === "cancelled", "queued canonical cancel");
      assert.equal(checked(["status", cancelled]).cancel_status, "confirmed");
      assert.equal(load(cancelled).startedAt, undefined);
      assert.equal(inThisSession().filter((event) => event.type === "prompt_received").length, activeCount);
      assert.equal(inThisSession().filter((event) => event.type === "cancel").length, 0);
      await until(() => load(cancelled).coderActivity?.reported_state === "working", "other tasks still working");
      assert.equal(load(active).result, undefined); assert.equal(load(survivor).result, undefined);
      assert.equal(activity.slice(concurrentActivity).includes("idle"), false);
      cancel(active);
      await until(() => load(survivor).result?.status === "success", "other queued survived");
      assert.equal(checked(["status", active]).cancel_status, "confirmed");
      assert.equal(inThisSession().filter((event) => event.type === "prompt_received").length, activeCount + 1);
      assert.equal(inThisSession().filter((event) => event.type === "cancel").length, 1);
      await until(() => activity.at(-1) === "idle", "last concurrent task idle");

      // 两个公开 launch 竞争同一 key；整个准备/提交链只有一个提交者。
      const concurrent = input("concurrent", "continuity", "j", { base: "rickyhao/stable" }), file = inputFile(concurrent);
      const call = () => new Promise((resolve, reject) => {
        const child = spawn(path.join(root, "bin/opencode-task"), ["launch", "--input-file", file], { cwd: base, env });
        let out = "", err = ""; child.stdout.on("data", (data) => { out += data; }); child.stderr.on("data", (data) => { err += data; });
        child.once("error", reject); child.once("close", (status) => {
          const value = JSON.parse(out);
          if (status) assert.equal(value.error.code, "PREPARATION_INCOMPLETE", err);
          resolve(value);
        });
      });
      const results = await Promise.all([call(), call()]);
      assert.equal(results.filter((result) => !result.error).length >= 1, true);
      const accepted = results.find((result) => !result.error);
      assert.equal(launch(concurrent).request_id, accepted.request_id);
      await until(() => load(accepted.task_id).result, "concurrent completed");
      await until(() => load(accepted.task_id).coderActivity?.reported_state === "idle", "final task activity");
      assert.equal(lines(env.TASK_FIXTURE_EVENT_LOG).filter((event) => event.type === "prompt_received" &&
        event.sessionId === load(accepted.task_id).handle.backendSessionId).length, 1);
      for (const command of ["submit", "resolve", "inspect"]) assert.equal(cli([command]).status, 1);
      const unknown = path.join(root, "runtime/tasks", "task_" + "f".repeat(64)); fs.mkdirSync(unknown, { recursive: true, mode: 0o700 });
      write(path.join(unknown, "task.json"), { version: 1, id: path.basename(unknown) });
      const old = fs.readFileSync(path.join(unknown, "task.json"));
      checked(["recover"]); // 旧 namespace 不扫描，也不生成兼容报告。
      assert.deepEqual(fs.readFileSync(path.join(unknown, "task.json")), old);
      t.diagnostic(JSON.stringify({ launches: results.length, stable_custom_controls_per_task: 1, callbacks: receipts.size,
        late_callback_body_unchanged: true, recover_replayed_prompts: 0, recovered_cancel_unconfirmed: true,
        cancel_queued_isolated: true, activity_requests: activity.length }));
    } catch (error) { primaryError = error; t.diagnostic(`retained fixture: ${base}`); }
    await finishFixture(primaryError, async () => {
      await stopFixtureProcesses(base, version); webhook.closeAllConnections(); await new Promise((resolve) => webhook.close(resolve));
      if (!primaryError) fs.rmSync(base, { recursive: true });
    }, (value) => t.diagnostic(JSON.stringify(value)));
  });

test("CLI recovery errors stay safe; cancel saves intent without loading the adapter", { timeout: 15000 }, async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "module-cli-errors-")); fs.chmodSync(base, 0o700);
  const root = path.join(base, "toolset"), version = path.join(root, "versions/fixture"), tasks = path.join(root, "runtime/tasks-v3");
  for (const directory of [version, tasks]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const name of ["task-cli.mjs", "task.mjs"])
    fs.copyFileSync(path.join(scripts, name), path.join(version, name));
  const cliFile = path.join(version, "task-cli.mjs");
  fs.writeFileSync(cliFile, recordFixtureSpawns(fs.readFileSync(cliFile, "utf8"), path.join(base, "drivers.ndjson")));
  fs.writeFileSync(path.join(version, "settings.json"), JSON.stringify({ install_root: root }), { mode: 0o600 });
  const store = new TaskStore(tasks);
  const ids = ["first", "second"].map((key) => readyTask(store, { key }).id).sort();
  fs.writeFileSync(path.join(version, "runtime.py"), `import os, sys
if sys.argv[3] == ${JSON.stringify(ids[1])}:
    print('PTC_TOOL_FAILED 502 EAGAIN PRIVATE-STDERR', file=sys.stderr)
    sys.exit(1)
os.write(3, b'{"accepted":true}\\n')
`);
  const call = (...args) => spawnSync(process.execPath, [cliFile, ...args], { cwd: base, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 10000 });
  let primaryError;
  try {
    const recovering = call("recover"), value = JSON.parse(recovering.stderr);
    assert.equal(recovering.status, 1); assert.equal(value.error.code, "CONTROL_ACK_UNKNOWN");
    assert.equal(value.error.reason, "process_exit"); assert.equal(value.error.stage, "control"); assert.equal(value.error.field, "control_ack");
    assert.equal(recovering.stderr.includes("PRIVATE-"), false);
    const record = store.load(ids[1]); record.phase = "dispatched"; record.dispatchedAt = 1;
    record.handle = { backend: "acpx-shared", cwd: record.cwd, sessionKey: record.sessionKey, acpxRecordId: "fixture-record", backendSessionId: "fixture-session" }; store.write(record);
    fs.writeFileSync(path.join(version, "task-acp.mjs"), 'throw new Error("PRIVATE-SETUP provider auth policy denied");\n');
    const cancelled = call("cancel", ids[1]);
    assert.equal(cancelled.status, 0, cancelled.stderr);
    assert.equal(JSON.parse(cancelled.stdout).cancel_status, "unconfirmed");
    assert.deepEqual(JSON.parse(fs.readFileSync(store.filename(ids[1], "cancel.request"))), { requested: true });
    assert.equal(cancelled.stderr.includes("PRIVATE-"), false); assert.equal(store.summary(store.load(ids[1])).result_status, null);
  } catch (error) { primaryError = error; t.diagnostic(`retained fixture: ${base}`); }
  await finishFixture(primaryError, async () => { await stopFixtureProcesses(base, version); if (!primaryError) fs.rmSync(base, { recursive: true }); },
    (value) => t.diagnostic(JSON.stringify(value)));
});

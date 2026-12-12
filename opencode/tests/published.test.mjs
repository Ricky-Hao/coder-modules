/** Opt-in: isolated published binary, synthetic Responses and callbacks only. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { createTaskRuntime } from "../scripts/task-acp.mjs";
import { TaskStore } from "../scripts/task.mjs";
import { TaskWorker } from "../scripts/task-worker.mjs";
import { processBirth } from "./cli-fixture.mjs";
import { readyTask } from "./task-fixture.mjs";

const scripts = fileURLToPath(new URL("../scripts/", import.meta.url));
const quote = (value) => `'${value.replaceAll("'", "'\"'\"'")}'`;
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
const until = async (predicate, description) => {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    if (await predicate()) return;
    await pause(50);
  }
  assert.fail(`Timed out waiting for ${description}`);
};

function moduleFixture(base, endpoint, legacy) {
  const root = path.join(base, "toolset"), version = path.join(root, "versions/official"), cwd = path.join(base, "project");
  for (const dir of [version, cwd, path.join(root, "bin"), ...["home", "config", "data", "cache", "state", "tmp", "tasks-v3"]
    .map((name) => path.join(root, "runtime", name))]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of ["runtime.py", "profiles.py", "profile-env.json", "agent_config.py", "safety.py", "git_ssh.py", "task-cli.mjs", "task.mjs"])
    fs.copyFileSync(path.join(scripts, name), path.join(version, name));
  const settings = { install_root: root, workspace_id: "published-fixture", runtime_profile: "env" };
  write(path.join(version, "settings.json"), settings);
  const activate = (name) => {
    fs.symlinkSync(`versions/${name}`, path.join(root, ".next"));
    fs.renameSync(path.join(root, ".next"), path.join(root, "active"));
  };
  activate("official");
  fs.writeFileSync(path.join(root, "bin/opencode"), `#!/bin/bash\nexec python3 -B ${quote(path.join(root, "active/runtime.py"))} opencode "$@"\n`, { mode: 0o700 });
  const launches = path.join(base, "launches.log"), legacyParent = path.join(base, "legacy-parent.stat");
  const binary = (dir, executable, name) => fs.writeFileSync(path.join(dir, "opencode"),
    `#!/bin/bash\necho ${name} >> ${quote(launches)}\n${name === "legacy" ? `cat /proc/$PPID/stat > ${quote(legacyParent)}\n` : ""}exec ${quote(executable)} "$@"\n`, { mode: 0o700 });
  binary(version, process.env.OPENCODE_FIXTURE_BINARY, "official");
  let legacyAdapter;
  if (legacy) {
    const retired = path.join(root, "versions/legacy");
    fs.cpSync(version, retired, { recursive: true });
    for (const name of ["runtime.py", "profiles.py", "profile-env.json", "task-acp.mjs", "task.mjs"]) {
      const original = spawnSync("git", ["-C", scripts, "show", `61d6272543dd6a6c5849d73d83eada7e752f3553:opencode/scripts/${name}`], {
        env: { PATH: "/usr/bin:/bin", HOME: base, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
      assert.equal(original.status, 0, original.stderr.toString());
      fs.writeFileSync(path.join(retired, name), original.stdout, { mode: 0o600 });
    }
    assert.ok(process.env.OPENCODE_FIXTURE_LEGACY_ACPX, "provide legacy node_modules installed from the baseline npm lock");
    const dependencies = fs.realpathSync(process.env.OPENCODE_FIXTURE_LEGACY_ACPX);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dependencies, "acpx/package.json"), "utf8")).version, "0.21.1");
    fs.symlinkSync(dependencies, path.join(retired, "node_modules"));
    legacyAdapter = pathToFileURL(path.join(retired, "task-acp.mjs"));
    binary(retired, process.env.OPENCODE_FIXTURE_LEGACY_BINARY, "legacy");
    activate("legacy");
  }
  const seed = spawnSync("python3", ["-B", fileURLToPath(new URL("./agent_config_fixture.py", import.meta.url)), root, version, settings.workspace_id], {
    encoding: "utf8", env: { PATH: "/usr/bin:/bin", TMPDIR: path.join(root, "runtime/tmp") }, timeout: 10000 });
  assert.equal(seed.status, 0, seed.stderr);
  const env = { PATH: `${JSON.parse(seed.stdout).path}:${path.dirname(process.execPath)}`, HOME: path.join(root, "runtime/home"),
    TMPDIR: path.join(root, "runtime/tmp"), OPENCODE_DISABLE_MODELS_FETCH: "true", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    CODEX_BASE_URL: endpoint + "/codex/v1", CODEX_API_KEY: "synthetic-codex",
    COPILOT_BASE_URL: endpoint + "/copilot/v1", COPILOT_API_KEY: "synthetic-copilot" };
  const select = (request, extraEnv = {}) => {
    const selected = spawnSync("python3", ["-B", "-c", `import json,sys,runtime
print(json.dumps(runtime.launch_selection(json.load(open('settings.json')),json.load(sys.stdin))))`], {
      cwd: path.join(root, "active"), input: JSON.stringify(request), encoding: "utf8", env: { ...env, ...extraEnv }, timeout: 10000 });
    assert.equal(selected.status, 0, selected.stderr);
    return JSON.parse(selected.stdout);
  };
  return { root, cwd, env, select, activate, legacyAdapter, launches, legacyParent, store: new TaskStore(path.join(root, "runtime/tasks-v3")) };
}

const scenarios = [
  ...["codex", "copilot"].flatMap((provider) => [false, true].map((rejectUpgrade) =>
    ({ provider, rejectUpgrade, model: "gpt-6.3-astra", variant: "high", routing: false }))),
  ...["codex", "copilot"].flatMap((provider) => ["gpt-6.2-sol", "gpt-6.2-astra"].map((model) =>
    ({ provider, rejectUpgrade: false, model, variant: "xhigh", routing: true }))),
  { provider: "codex", rejectUpgrade: false, model: "gpt-6.2-sol", variant: "medium", routing: true },
  { provider: "codex", rejectUpgrade: false, model: "gpt-6.2-sol", variant: "max", routing: true },
  { provider: "codex", rejectUpgrade: false, model: "gpt-6.3-astra", variant: "high", routing: true },
  { provider: "copilot", rejectUpgrade: false, model: "gpt-6.3-astra", variant: "high", routing: true, omitVariant: true },
  ...["codex", "copilot"].flatMap((provider) => [
    { provider, model: "gpt-6.3-astra", variant: "medium", single: true },
    { provider, model: "gpt-6.2-sol", variant: "max", single: true, omitVariant: true },
    { provider, model: "gpt-6.2-astra", variant: "medium", single: true, omitVariant: true },
  ]),
  { provider: "codex", model: "gpt-6.3-astra", variant: "high", single: true, unavailable: true },
  { provider: "copilot", model: "gpt-6.2-sol", variant: "xhigh", single: true, legacy: true },
  { provider: "codex", model: "gpt-6.3-astra", variant: "high", single: true, cancel: true },
];
for (const { provider, rejectUpgrade, model, variant, routing, omitVariant, single, unavailable, legacy, cancel } of scenarios) test(`published OpenCode ${provider}/${model}/${variant}${rejectUpgrade ? " fallback" : ""}: ${legacy ? "cold legacy session upgrade" : cancel ? "pre-dispatch and silent WebSocket request cancel" : unavailable ? "unavailable model" : single ? "first business request" : routing ? "native agent routing" : "transport, native compaction, failure and same session"}`,
  { skip: !process.env.OPENCODE_FIXTURE_BINARY || (legacy && !process.env.OPENCODE_FIXTURE_LEGACY_BINARY), timeout: 150000 }, async () => {
    const base = fs.mkdtempSync(path.join(process.env.OPENCODE_EVIDENCE_DIR || os.tmpdir(), `published-${provider}-`));
    fs.chmodSync(base, 0o700);
    const prior = { ...process.env };
    const priorDirectory = process.cwd();
    let failing = !routing && !single;
    let routeStep = 0;
    const overrideProvider = provider === "codex" ? "copilot" : "codex";
    const calls = [];
    const upgrades = [];
    const notifications = [];
    const journalEvents = [];
    let toolSent = false;
    let toolResponse, silentRequest;
    const reference = path.join(base, "reference.txt");
    const checkpoint = "synthetic-encrypted-checkpoint";
    fs.writeFileSync(reference, "Synthetic WebSocket tool continuation\n", { mode: 0o600 });
    const respond = (body, transport, send, requestPath) => {
      assert.equal(JSON.stringify(body).includes("tcb_"), false);
      if (process.env.OPENCODE_EVIDENCE_DIR)
        fs.appendFileSync(path.join(base, "requests.jsonl"), JSON.stringify({ transport, body }) + "\n", { mode: 0o600 });
      const event = (value) => {
        if (process.env.OPENCODE_EVIDENCE_DIR)
          fs.appendFileSync(path.join(base, "responses.jsonl"), JSON.stringify({ transport, event: value }) + "\n", { mode: 0o600 });
        send(value);
      };
      const compact = body.input?.some((item) => item.type === "compaction_trigger");
      const userText = JSON.stringify(body.input?.filter((item) => item.role === "user"));
      const role = !body.tools?.length ? "title" : ["explore", "general", "override"].find((name) => userText.includes(`FIXTURE_CHILD_${name}`)) || "main";
      calls.push({ role, provider: requestPath.split("/")[1], model: body.model, effort: body.reasoning?.effort, transport, type: body.type, previous: body.previous_response_id,
        compact, checkpoint: body.input?.some((item) => item.type === "compaction" && item.encrypted_content === checkpoint),
        oldToolCall: body.input?.some((item) => item.type === "function_call" && item.call_id === "call_read"),
        toolOutput: body.input?.some((item) => item.type === "function_call_output" && item.output.includes("Synthetic WebSocket tool continuation")),
        ...(legacy && { priorPrompt: userText.includes("legacy-first"), followup: userText.includes("legacy-followup") }) });
      if (transport === "websocket") {
        assert.equal(body.type, "response.create"); assert.equal(body.stream, undefined);
      }
      const id = `resp_${randomUUID()}`;
      if (cancel && role === "main" && calls.filter((call) => call.role === "main").length === 1) {
        assert.ok(userText.includes("cancel-in-flight"));
        assert.equal(transport, "websocket");
        silentRequest = performance.now();
        return;
      }
      if (compact) {
        assert.equal(body.input.at(-1).type, "compaction_trigger");
        assert.ok(calls.at(-1).toolOutput);
        assert.equal(typeof toolResponse, "string");
        // The native WebSocket channel can reference the completed tool response; HTTP replays the full window.
        if (transport === "websocket") assert.equal(body.previous_response_id, toolResponse);
        else {
          assert.equal(body.previous_response_id, undefined);
          assert.ok(calls.at(-1).oldToolCall);
          assert.ok(body.input.some((item) => item.role === "user"));
        }
        const item = { type: "compaction", id: "cmp_fixture", encrypted_content: checkpoint };
        event({ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } });
        event({ type: "response.output_item.done", output_index: 0, item });
        event({ type: "response.completed", response: { id, object: "response", status: "completed", output: [item],
          usage: { input_tokens: 258400, output_tokens: 4, total_tokens: 258404 } } });
        return;
      }
      if (failing && role !== "title") {
        event({ type: "response.failed", response: { id, object: "response", status: "failed",
          error: { type: "invalid_request_error", code: "invalid_request", message: "Synthetic response stream failure" } } });
        return;
      }
      const child = routing && role === "main" && routeStep < 3 ? ["explore", "general", "override"][routeStep++] : undefined;
      const tool = !!child || (!routing && !single && !toolSent && role !== "title");
      if (tool) { toolSent = true; toolResponse = id; }
      const item = tool ? { id: `fc_${child || "fixture"}`, type: "function_call", call_id: child ? `call_${child}` : "call_read", name: child ? "subagent" : "read",
        arguments: JSON.stringify(child ? { agent: child === "general" ? "general" : "explore", description: "Synthetic routing check",
          prompt: `FIXTURE_CHILD_${child}: answer one short sentence.`,
          ...(child === "override" ? { model: `${overrideProvider}/gpt-6.2-astra#high` } : {}) } : { path: reference }), status: "completed" } :
        { id: "msg_fixture", type: "message", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: "Published loopback result", annotations: [] }] };
      event({ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } });
      event({ type: "response.output_item.added", output_index: 0, item: tool ? { ...item, arguments: "", status: "in_progress" } :
        { ...item, status: "in_progress", content: [] } });
      if (tool) {
        event({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments });
        event({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments });
      } else {
        event({ type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0,
          part: { type: "output_text", text: "", annotations: [] } });
        event({ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "Published loopback result" });
        event({ type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text: "Published loopback result" });
      }
      event({ type: "response.output_item.done", output_index: 0, item });
      // A measured full input window makes the pinned runner compact automatically before its next step.
      const inputTokens = tool && !routing ? 258400 : 10;
      event({ type: "response.completed", response: { id, object: "response", status: "completed", output: [item],
        usage: { input_tokens: inputTokens, output_tokens: 4, total_tokens: inputTokens + 4 } } });
    };
    const server = http.createServer((request, response) => {
      let input = "";
      request.on("data", (chunk) => { input += chunk; });
      request.on("end", () => {
        if (request.url === "/api/agents/task-callbacks") {
          notifications.push(JSON.parse(input));
          response.writeHead(202, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ version: 1, receipt_id: "published-fixture", accepted_at: new Date().toISOString() }));
          return;
        }
        assert.ok(request.url.endsWith("/responses"));
        const body = JSON.parse(input);
        const event = (value) => response.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`);
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        respond(body, "http", event, request.url);
        response.end();
      });
    });
    const { WebSocketServer } = createRequire(import.meta.url)(process.env.OPENCODE_FIXTURE_WS || "ws");
    const sockets = new WebSocketServer({ noServer: true });
    server.on("upgrade", (request, socket, head) => {
      upgrades.push({ path: request.url, beta: request.headers["openai-beta"] });
      if (rejectUpgrade) { socket.end("HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n"); return; }
      sockets.handleUpgrade(request, socket, head, (ws) => ws.on("message", (data) => {
        respond(JSON.parse(data), "websocket", (value) => ws.send(JSON.stringify(value)), request.url);
      }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    let cleanup;
    try {
      const { root, cwd, env, select, activate, legacyAdapter, launches, legacyParent, store } = moduleFixture(base, endpoint, legacy);
      const request = routing || single ? { provider, model, variant: omitVariant ? undefined : variant } : provider === "copilot" ? { provider } : {};
      let selection = select(request);
      if (unavailable) {
        const config = JSON.parse(fs.readFileSync(selection.modelConfig, "utf8"));
        config.providers[provider].models[model].disabled = true;
        const external = path.join(base, "unavailable.json");
        write(external, config);
        selection = select(request, { OPENCODE_MODULE_CONFIG: external });
      }
      assert.deepEqual(selection.model, { id: `${provider}/${model}`, variant });
      for (const key of Object.keys(process.env)) delete process.env[key];
      Object.assign(process.env, env, { OPENCODE_EVIDENCE_DIR: prior.OPENCODE_EVIDENCE_DIR ?? "" });
      process.chdir(cwd);
      const submit = (key, letter, previous) => readyTask(store, { key, prompt: `Synthetic fixture ${key}: answer one short sentence.`,
        callback: { callback_id: `tcb_${letter.repeat(43)}`, callback_url: endpoint + "/api/agents/task-callbacks" } },
        { cwd, sessionKey: "original", noProgressMs: 30000, ...selection,
          ...(previous && { continueFrom: previous.id, handle: previous.handle }) });
      const worker = async (task, create = createTaskRuntime) => {
        const runtime = create(root, task);
        const watch = runtime.watchSession.bind(runtime);
        runtime.watchSession = async function* (options) {
          for await (const event of watch(options)) {
            journalEvents.push({ requestId: event.requestId, type: event.type, update: event.message?.params?.update?.sessionUpdate });
            yield event;
          }
        };
        await new TaskWorker(store, { runtime, pollMs: 100 }).run(task);
        if (task.handle) cleanup = async () => {
          const client = create(root, task);
          try { await client.close({ handle: task.handle, reason: "published fixture cleanup" }); }
          finally { await client.shutdown(); }
        };
      };
      if (legacy) {
        const first = submit("legacy-first", "a");
        const snapshot = fs.readFileSync(selection.modelConfig);
        assert.equal(JSON.parse(snapshot).providers[provider].models[model].settings.reasoningEffort, "max");
        await worker(first, (await import(legacyAdapter.href)).createTaskRuntime);
        assert.equal(store.summary(first).result_status, "success", JSON.stringify({ calls, journalEvents }));
        assert.deepEqual(calls.filter((call) => call.role === "main").map((call) => call.effort), [variant]);
        const record = fs.readFileSync(store.filename(first.id));
        // The legacy ACP launcher records its own parent so the fixture can force a cold restart.
        const parent = fs.readFileSync(legacyParent, "utf8"), pid = Number(parent.split(" ", 1)[0]);
        const ticks = parent.split(") ").at(-1).trim().split(/\s+/)[19];
        assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid);
        assert.equal(fs.realpathSync(`/proc/${pid}/exe`), fs.realpathSync(process.execPath));
        assert.equal(fs.realpathSync(`/proc/${pid}/cwd`), cwd);
        assert.equal(processBirth(pid)?.ticks, ticks);
        process.kill(pid, "SIGTERM");
        await until(() => {
          const current = processBirth(pid);
          return current?.ticks !== ticks || current.state === "Z";
        }, "old isolated owner to stop");
        cleanup = undefined;
        const oldLaunches = fs.readFileSync(launches, "utf8").trim().split("\n");
        assert.ok(oldLaunches.length && oldLaunches.every((name) => name === "legacy"));
        const database = path.join(root, "runtime/data/opencode");
        assert.ok(fs.existsSync(path.join(database, "opencode-ricky.db")));
        activate("official");
        assert.deepEqual(select({ saved: selection }), selection);
        const followup = submit("legacy-followup", "b", first);
        await worker(followup);
        assert.equal(store.summary(followup).result_status, "success", JSON.stringify({ summary: store.summary(followup), calls, journalEvents }));
        assert.deepEqual(followup.handle, first.handle);
        assert.equal(followup.modelConfig, selection.modelConfig);
        assert.deepEqual(fs.readFileSync(selection.modelConfig), snapshot);
        assert.deepEqual(fs.readFileSync(store.filename(first.id)), record);
        const upgradedLaunches = fs.readFileSync(launches, "utf8").trim().split("\n").slice(oldLaunches.length);
        assert.ok(upgradedLaunches.length && upgradedLaunches.every((name) => name === "official"));
        assert.equal(fs.existsSync(path.join(database, "opencode.db")), false);
        const main = calls.filter((call) => call.role === "main");
        assert.equal(main.length, 2);
        assert.ok(main[1].priorPrompt && main[1].followup);
        assert.deepEqual([main[1].provider, main[1].model, main[1].effort], [provider, model, variant]);
        assert.equal(notifications.length, 2);
        console.log(JSON.stringify({ provider, model, variant, calls, acpx_upgrade: ["0.21.1", "0.24.0"],
          upgraded_same_session: true, unchanged_snapshot: true, callbacks: notifications.length }));
        return;
      }
      if (cancel) {
        const requestCancel = (task) => {
          const value = spawnSync(process.execPath, [path.join(root, "active/task-cli.mjs"), "cancel", task.id], { env, cwd, encoding: "utf8", timeout: 5000 });
          assert.equal(value.status, 0, value.stderr);
          const summary = JSON.parse(value.stdout);
          assert.equal(summary.request_id, task.requestId);
          assert.equal(summary.cancel_status, "unconfirmed");
        };
        const before = submit("cancel-before-dispatch", "c");
        requestCancel(before);
        await worker(before);
        assert.equal(before.result.source, "before_dispatch");
        assert.equal(store.summary(before).cancel_status, "confirmed");
        assert.equal(fs.existsSync(launches), false);
        assert.equal(calls.length, 0);

        const first = submit("cancel-in-flight", "a");
        const active = worker(first);
        let silentMs;
        try {
          await until(() => silentRequest !== undefined, "first tool-enabled business request on the wire");
          await pause(1600);
          silentMs = Math.round(performance.now() - silentRequest);
          assert.equal(first.result, undefined);
          assert.equal(journalEvents.some((event) => event.requestId === first.requestId && event.update === "agent_message_chunk"), false);
          requestCancel(first);
        } finally {
          await active;
        }
        assert.equal(store.summary(first).result_status, "cancelled", JSON.stringify({ calls, journalEvents }));
        assert.equal(store.summary(first).cancel_status, "confirmed");
        const followup = submit("after-cancel", "b", first);
        await worker(followup);
        assert.equal(store.summary(followup).result_status, "success", JSON.stringify({ calls, journalEvents }));
        assert.deepEqual(followup.handle, first.handle);
        assert.equal(calls.filter((call) => call.role === "main").length, 2);
        assert.deepEqual(notifications.map((item) => item.status), ["cancelled", "cancelled", "success"]);
        console.log(JSON.stringify({ provider, model, variant, calls, cancelled_request: first.requestId, silent_ms_before_cancel: silentMs,
          main_events_before_cancel: 0, pre_dispatch: before.result.source, same_session: true, callbacks: notifications.length }));
        return;
      }
      if (single) {
        const task = submit("first-business-request", "a");
        await worker(task);
        assert.equal(notifications.length, 1);
        const summary = store.summary(task);
        if (unavailable) {
          assert.equal(summary.terminal_source, "before_dispatch", JSON.stringify({ summary, calls }));
          assert.equal(task.dispatchedAt, undefined);
          assert.deepEqual(calls, []);
        } else {
          assert.equal(summary.result_status, "success", JSON.stringify({ summary, calls, journalEvents }));
          const main = calls.filter((call) => call.role === "main");
          assert.equal(main.length, 1);
          assert.deepEqual([main[0].provider, main[0].model, main[0].effort], [provider, model, variant]);
          assert.ok(calls.some((call) => call.role === "title" && call.provider === provider && call.model === "gpt-6.2-sol" && call.effort === "medium"));
        }
        console.log(JSON.stringify({ provider, model, variant, calls, callback: summary.result_status, terminal: summary.terminal_source }));
        return;
      }
      if (routing) {
        const task = submit("agent-routes", "a");
        await worker(task);
        assert.equal(store.summary(task).result_status, "success", JSON.stringify({ calls, journalEvents }));
        assert.equal(notifications.length, 1);
        for (const role of ["main", "title", "explore", "general", "override"]) {
          const requests = calls.filter((call) => call.role === role);
          assert.ok(requests.length > 0, JSON.stringify({ missing: role, calls }));
          for (const call of requests) {
            assert.equal(call.provider, role === "override" ? overrideProvider : provider);
            assert.equal(call.model, role === "override" ? "gpt-6.2-astra" : ["title", "explore"].includes(role) ? "gpt-6.2-sol" : model);
            assert.equal(call.effort, role === "override" ? "high" : ["title", "explore"].includes(role) ? "medium" : variant);
          }
        }
        console.log(JSON.stringify({ provider, model, variant, calls, callbacks: notifications.length }));
        return;
      }
      const failed = submit("failed-response", "f");
      await worker(failed);
      const firstResult = store.summary(failed, { output: true });
      assert.equal(firstResult.result_status, "error");
      assert.equal(firstResult.terminal_source, "watchSession.turn_result");
      assert.equal(firstResult.callback_output.includes("Synthetic response stream failure"), false);
      failing = false;
      const success = submit("followup", "s", failed);
      await worker(success);
      assert.equal(store.summary(success).result_status, "success", JSON.stringify({ calls, journalEvents }));
      assert.equal(store.summary(success, { output: true }).output, "Published loopback result");
      assert.deepEqual(success.handle, failed.handle);
      const resumed = submit("after-compaction", "r", success);
      await worker(resumed);
      assert.equal(store.summary(resumed).result_status, "success");
      assert.deepEqual(resumed.handle, failed.handle);
      assert.equal(notifications.length, 3);
      assert.ok(calls.some((call) => call.effort === variant));
      assert.ok(calls.some((call) => call.role === "title" && call.effort === "medium"));
      assert.ok(calls.every((call) => call.model === (call.role === "title" ? "gpt-6.2-sol" : model) && call.provider === provider));
      assert.ok(calls.filter((call) => call.role === "title").every((call) => call.transport === "http"));
      assert.ok(calls.filter((call) => call.role === "title").every((call) => !call.compact && !call.checkpoint));
      assert.ok(calls.some((call) => call.toolOutput));
      assert.ok(upgrades.length > 0);
      assert.ok(upgrades.every((upgrade) => upgrade.path === `/${provider}/v1/responses` && upgrade.beta === "responses_websockets=2026-02-06"));
      assert.ok(calls.filter((call) => call.effort === variant).every((call) => call.transport === (rejectUpgrade ? "http" : "websocket")));
      const compactions = calls.filter((call) => call.compact);
      assert.equal(compactions.length, 1, JSON.stringify(calls));
      assert.equal(compactions[0].transport, rejectUpgrade ? "http" : "websocket");
      const after = calls.slice(calls.indexOf(compactions[0]) + 1).filter((call) => call.effort === variant);
      assert.ok(after.length >= 2);
      assert.ok(after[0].checkpoint, JSON.stringify(calls));
      assert.ok(after.every((call) => !call.oldToolCall && !call.toolOutput));
      if (rejectUpgrade) assert.equal(upgrades.length, 1); // Connect failure pins this session to HTTP.
      else assert.ok(after.some((call) => typeof call.previous === "string"));
      console.log(JSON.stringify({ provider, rejected_upgrade: rejectUpgrade, upgrades: upgrades.length, calls,
        same_session: true, callbacks: notifications.length }));
    } finally {
      await cleanup?.().catch(() => {});
      process.chdir(priorDirectory);
      for (const ws of sockets.clients) ws.terminate();
      sockets.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
      Object.assign(process.env, prior);
      if (!process.env.OPENCODE_EVIDENCE_DIR) fs.rmSync(base, { recursive: true, force: true });
    }
  });

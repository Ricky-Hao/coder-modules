/** 固定版本适配器：原生执行和观察，派发前核对 session 与模型。 */
import path from "node:path";
import { createRequire } from "node:module";
import { createSharedAcpRuntime, createAgentRegistry } from "acpx/runtime";
import { TaskError } from "./task.mjs";

const installed = createRequire(import.meta.url)("acpx/package.json").version;
export function createTaskRuntime(root, record) {
  if (installed !== "0.24.0") throw new TaskError("UNSUPPORTED_ACPX_RUNTIME", { stage: "setup", field: "installation" });
  const { permissions, model } = record;
  const argv = [path.join(root, "bin/opencode"), "--module-task", record.modelConfig,
    model.id, model.variant ?? "", record.modelProfile, "acp"];
  const runtime = createSharedAcpRuntime({
    cwd: record.cwd,
    agentRegistry: createAgentRegistry({
      overrides: { opencode: argv },
    }),
    permissionMode: permissions.mode,
    permissionPolicy: permissions.policy,
    nonInteractivePermissions: "deny",
    authPolicy: "skip",
  });
  const ensure = runtime.ensureSession.bind(runtime);
  runtime.ensureSession = async (input) => {
    const existing = await runtime.findSession(input);
    let handle;
    if (record.continueFrom) {
      if (!existing || ["acpxRecordId", "backendSessionId", "cwd", "sessionKey", "backend"]
          .some((name) => existing[name] !== record.handle[name])) throw new TaskError("SESSION_IDENTITY_CONFLICT", { stage: "setup", field: "session" });
      handle = existing; // 可信续接沿原选择，不控制正在运行或排队的 turn。
    } else {
      if (existing) throw new TaskError("SESSION_IDENTITY_CONFLICT", { stage: "setup", field: "session" }); // 不接管手工 session。
      handle = await ensure({ ...input, sessionOptions: { model: model.id } });
    }
    const status = await runtime.getStatus({ handle });
    if (status.models?.currentModelId !== model.id || !status.models.availableModelIds?.includes(model.id))
      throw new TaskError("SESSION_MODEL_UNCONFIRMED", { stage: "setup", field: "model" });
    return handle;
  };
  return runtime;
}

# 当前 pin 与保留的历史证据

源码交付与运行环境升级分开。当前 pin 为官方 OpenCode v2.5.1、私有 Node 22.23.4、
npm acpx 0.24.0。当前 CLI、数据边界和恢复契约见 [TASKS.md](TASKS.md)。
模块保留现有任务、session、cache、旧安装版本和其他目录。

## 精确发行输入

`anomalyco/opencode` 的正式 tag `v2.5.1` 指向 `d98c6c183c72d0f9aa66108721b2a27c04936df2`。
安装从该 tag 下载固定 Linux x64 baseline 资产。[官方发行页](https://github.com/anomalyco/opencode/releases/tag/v2.5.1) · [发行包](https://github.com/anomalyco/opencode/releases/download/v2.5.1/opencode-linux-x64-baseline.tar.gz)

```hcl
release = {
  tag    = "v2.5.1"
  asset  = "opencode-linux-x64-baseline.tar.gz"
  sha256 = "44fb9fb3de611c98ea42a1f5b5fc016952044f69afafd392b86f867b64291def"
}
```

发行包仅含 `opencode`，其 SHA256 为 `68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b`，
`--version` 返回 `opencode v2.5.1`。安装校验发行包摘要、成员类型和路径、运行版本及安装清单。
Node linux-x64 tar.xz SHA256 为
`1805bcd35e6815559bd2eb97db438d3fdb0eb3a5e6a977b7c1badca76337e9ce`。
npm lock 固定 acpx 及依赖。官方 OpenCode 二进制与 npm acpx 均原样安装。

## 版本维护边界

acpx 共享执行、journal cursor/request ID 和 session 队列使用公开 runtime。原 worker 持有
`startTurn` 返回的 turn，通过 `turn.cancel()` 取消原请求。恢复进程只观察原请求，取消意图保留在磁盘。
任务在私有快照固定主模型和档位，原生 ACP 确认精确模型后派发一次业务 prompt。
新任务默认 `codex/gpt-6.3-astra/high`，仅指定 copilot 时为 `copilot/gpt-6.3-astra/high`。
title 和 explore 使用同 Provider 的 6.2 Sol/medium。四变量契约见 [PROVIDERS.md](PROVIDERS.md)。

## 升级验证与回退

验证发行 pin 时，核对正式 tag、下载资产 SHA256、成员和运行版本，再用隔离配置执行
[TASKS.md 中的回环命令](TASKS.md#verification-and-rollout-boundary)。升级用例从此模块的旧基线
`61d6272543dd6a6c5849d73d83eada7e752f3553`、旧固定二进制 `v2.2.0-ricky.1` 和 acpx 0.21.1
创建合成会话，切到官方二进制和 acpx 0.24.0 后核对原 session、历史、主请求档位和回调。
取用旧二进制时核对 SHA256
`444fdfcef16e7e183071bdefd9620cc9af5c3796a1037cf15ca2bbfb8c43bf75`。

```sh
legacy_dir=/private/fixture/old
base=61d6272543dd6a6c5849d73d83eada7e752f3553
for file in package.json package-lock.json; do
  git show "${base}:opencode/scripts/$file" > "$legacy_dir/$file" || exit
done
npm --prefix "$legacy_dir" ci --ignore-scripts --no-audit --no-fund
```

中心规则回环同时检查 Responses 的 `instructions` 和 `developer` 消息。测试核对原 session 下一轮
和新 session 的指令更新，并通过原生工具实际读取 Skill 及其引用文件。

旧 active 路径仍可用于安装失败回退，doctor 可按旧清单校验其 metadata 和二进制。已有任务数据和旧
OpenCode 数据库留在原位置。存在 `runtime/data/opencode/opencode-ricky.db` 时，模块通过原生
`OPENCODE_DB` 继续使用该库，并尊重调用方显式选择的数据库。全新安装使用官方默认 `opencode.db`。
OpenCode 打开数据库后的向下兼容需要独立验证。[官方数据库路径实现](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/cli/src/database-path.ts)

## 轻量控制层边界

每任务一个自建控制进程，删除监护/替换 worker、心跳、owner 健康推断和多阶段健康计时。
统一无原请求事件默认 900 秒，超时通知后继续观察并另存晚到 canonical 结果。
任务恢复通过显式 `recover` 触发。Git 准备中断时保留现场。当前任务保存在 `runtime/tasks-v3`，
记录格式为 `version: 3`。旧数据原字节保留。

## 前轮隔离验证与保留失败

- 首次 runtime/CLI 夹具依赖已删除的业务 fs import，注入改为独立 import 后，完整 CLI 单跑通过。
  随后的并行 Node 全套为 92/93，CLI 等待 heartbeat fault 原请求接收记录超时；串行全套为
  **93/93，无跳过**。原失败现场和日志保留，尚不能认定并行是超时原因。
- 正式包三次 launch 的首次回环中，codex 成功，copilot 在原生 session resume/模型控制期间
  未完成，封存结果未知通知。清理期间的 ACP disconnect/SESSION_MODEL_REPLAY_FAILED
  不能证明最初停顿原因。独立重跑三次 launch 全部成功，收到 3 个回调，确认 codex/copilot
  主请求 max、title low，以及原 codex session 续接和历史保留；首次失败仍未解释。
- 原日志保留在 `/mnt/opencode/tasks/opencode-current-runtime/`，失败根目录按原路径保留。
  `runtime-cli.log`、`final-node.log`、`published-launch.log` 保留首错；通过记录为
  `cli-current.log`、`node-complete.log`、`published-launch-isolated.log`。均为合成凭据和本地回环，
  不代表真实 Provider/MCP/QQ 或付费推理验收。

## 历史故障与测量

以下是已有记录，不作为当前版本的验收结果。原日志/DB/夹具现场不删除，未知原因仍保留未知。

- 2026-10-20，模块源 `6516ad1f2242a46dce9ed42f834542a34e525121` 的专用卷脚本为
  153559 字节，Agent 在 installer 前报 argument list too long。Coder build 可成功但脚本日志空，
  旧 status/active 留在磁盘。标准 XZ 修复当时渲染为 40722 字节，负对照复现 E2BIG。
  后续只读候选最大 57993/65536；launch 基线最大 **64873/65536，余量 663 字节**，
  原文 204710、XZ 47668、base64 63560 字节。不能用这些历史体积代替当前 Terraform render。
- 早期正式包回环复用 codex session 时曾报 SQLite database disk image is malformed/HTTP 500，
  原 DB 与失败保留。后续只读 quick_check=ok、DB hash 未变；最短正式包回环未复现。
  原轮包含取消、终止 worker 和更多 session，不能归因于 fixture、Bun/SQLite 或模块并发，
  不声称已修复。后续正式包 codex→独立 copilot→原 codex 追问保留历史，主请求 max/title low。
- 旧夹具只 TERM 就删目录有并发写入竞态，finally 的 ENOTEMPTY 也可能覆盖首错。当前按出生身份
  停自有进程并等退出，失败保留目录/首错。sing-box 固定 7f7b749 的原 TAP 未取得，
  不能据此认定生产检测失败或确定首错。前轮单次超时根因同样未定。
- 另一次 cancel/recover 等待 delivered 超时已按 exit 1 保留；原进程/journal 不足，原因未证。
  曾见同 session queued 的 monitor 约 0.45 秒 code 1 退出但无栈；随后 3b2fa59 夹具/
  7f7b749 安装捕获 privateFile(worker.json)→timer→UNSAFE_TASK_FILE，与已复现的 stat
  原子替换竞态一致，不能将每次旧超时都归于它。
- 上轮 `_fail_launch` 的 worker.lock 拒绝用例曾有一次未解释的 5 秒超时。
  原证据保留在 `/mnt/opencode/tasks/opencode-task-launch/`。轻量版删除该入口及其监护保证，
  原超时原因仍未查明；新 control.lock 的互斥另行验证。
- 历史 doctor 大二进制静态样本：OpenCode 223516848、Node 124902584 字节；一次 full
  显式读 348735004 字节/约 0.398 秒，quick 315572 字节/约 0.004 秒，二进制读取为 0。
  是热缓存各一次的本地读取证据，不是冷存储、生产速度或吞吐承诺。

当前验证及精确 Git 交付证据保存在任务指定目录的 verification.json 和原日志中，
不复制为另一份仓库报告。模板、平台 Skill 和所有 Workspace 的更新由负责人验收后另行处理。

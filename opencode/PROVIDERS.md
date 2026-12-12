# Provider 与任务选择

内置 env profile 恰好提供 copilot、codex，均使用 `@opencode/ai/providers/openai/responses`。
两者都是本地别名，官方登录及其余 Provider 保持禁用。两份目录均提供 **gpt-6.3-astra、gpt-6.2-astra、gpt-6.2-sol**，
三款模型的完整定义一致。默认主模型为 **codex/gpt-6.3-astra / high**，仅指定 copilot 时为 **copilot/gpt-6.3-astra / high**。
title、explore 使用同 Provider 的 6.2 Sol/medium。

此前在原环境只读核对两条 `/models`，均返回 200，当时仅 codex 列出 `gpt-6.3-astra`。
copilot 的 6.3 Astra 已配置，真实服务可用性待核实。该模型的价格、限制、能力和 variants 沿用 6.2 Astra 的本地兼容配置。

copilot、codex 的 Provider `settings` 均默认设置 `transport = "websocket"`，使用固定 OpenCode 原生
Responses WebSocket；各自独立的 env 引用不变。
固定 OpenCode 的 session 主请求消费此设置；独立的 title/medium 请求仍走 HTTP/SSE。
WebSocket 使用 `/responses`、`response.create` 和原生连接/续接逻辑，不改模型或权限选择。
原生实现会在连接/升级失败时回退 HTTP，并将该 session 保持在 HTTP；
请求可能已发送后的中断仍按原生错误语义处理，不把任意中断说成透明回退。
已有 task/session 沿保存的不可变 profile 保留原传输与压缩策略，不迁移或回写；
新 task 才采用更新默认值。

两个 Provider 的 `settings` 均默认设置 `compaction = {"type":"native"}`，复用固定 OpenCode
原生远程压缩：上游返回不透明的加密 checkpoint，后续上下文使用该 checkpoint 和保留的近期
用户消息。普通 summary 则由 OpenCode 调用 session 模型生成文本摘要。
两者沿用现有自动压缩阈值，native 始终使用 session 模型，title/medium 路由不变。

固定版本优先在 `/responses` 发送末尾带 `compaction_trigger` 的请求，并接收含非空
`encrypted_content` 的 `compaction` 输出。HTTP 使用完整 input；WebSocket 可沿原生续接优化
使用 `previous_response_id` 和增量 input。协议能力还包含独立的 `/responses/compact` 路径，
但默认 Responses route 优先使用 trigger。
上游模型和代理须支持并透传该协议及后续 checkpoint；仅兼容普通 Responses 或 WebSocket
不足以证明支持 native。HTTP fallback 只改变传输，不取消 native 策略；不支持时沿原生错误
语义处理，模块不自动切回 summary。需要普通摘要时，在外部完整配置中显式设置
`settings.compaction = {"type":"summary"}`；模型级设置优先于 Provider 级设置。

历史证据（旧模型 catalog）：固定 `v2.2.0-ricky.1` 的当时配置通过双 Provider 的 loopback WebSocket、HTTP fallback、
native 压缩、工具续接和同 session 下一轮验证。2026-11-12，负责人另以两组既有 New API 链路
对 Sol/low 完成单次直接 API 验证：WebSocket `/v1/responses` trigger 均返回恰一个非空加密
compaction，新连接完整回送压缩输出后均正确回忆随机标记；HTTP `/responses` trigger 也均通过。
独立 `/responses/compact` 两组均返回 404；`context_management` 自动压缩仅 COPILOT 返回压缩，
CODEX 返回 200 但无压缩，它们与本模块使用的 trigger 是不同协议。
直接 API 验证不代表候选已安装或持续健康。脚本和配置只保存合成信息及 env 引用。

## 环境变量

在原 Secret/env 机制中独立填写，不把实际值放进 Terraform、JSON、argv 或聊天：

| Provider | 端点 | 密钥 |
| --- | --- | --- |
| copilot | COPILOT_BASE_URL | COPILOT_API_KEY |
| codex | CODEX_BASE_URL | CODEX_API_KEY |

只需选中 Provider 的完整变量对；另一个完全未填可跳过，部分填写或任一已填值无效则失败，
只列变量名。默认 codex 缺凭据不回退。内置 profile 不使用 LLM_BASE_URL/LLM_API_KEY。
端点须兼容 Responses，HTTPS 或 loopback HTTP；拒绝用户信息/query/fragment/坏端口、
控制字符和 JSON 插值字符。配置仅保存 `{env:NAME}`。
普通代理、其他认证和 disabled MCP 变量继承规则见 [启动环境](README.md#launch-environment)。
源码交付不注入凭据、不更新模板或重启 Workspace。

## launch JSON 选择

完整私有文件 schema 见 [TASKS.md](TASKS.md#高层-launch-入口)。在该 JSON 中选择：

| JSON 可选字段 | 主请求 | title / explore |
| --- | --- | --- |
| 全部省略 | codex/6.3 Astra/high | codex/Sol/medium |
| `"provider":"copilot"` | copilot/6.3 Astra/high | copilot/Sol/medium |
| `"model":"gpt-6.2-sol"` | codex/Sol/max | codex/Sol/medium |
| `"model":"gpt-6.2-astra","variant":"high"` | codex/6.2 Astra/high | codex/Sol/medium |
| `"provider":"copilot","model":"gpt-6.3-astra"` | copilot/6.3 Astra/high | copilot/Sol/medium |
| `"variant":"medium"`（独立简单任务） | codex/6.3 Astra/medium | codex/Sol/medium |
| `"variant":"xhigh"` | codex/6.3 Astra/xhigh | codex/Sol/medium |

provider、model 和 variant 分别填写。显式选模型且省略 variant 时，6.3 Astra 使用 high，6.2 Astra 使用 medium，6.2 Sol 使用 max。
三款模型的本地配置均为 context=400000、input=272000、output=128000，压缩 buffer=13600，
variants 为 low、medium、high、xhigh、max。

launch 在接受前生成不可变、0600、仅含 env 引用的任务配置。快照保存 `model.variant`，并将所选 variant
声明的 `settings.reasoningEffort` 写入选定主模型的基础 settings，使官方 ACP 的首个业务请求使用任务档位。
同 Provider 的 title/explore 仍显式选 Sol/medium，即使主模型也是 Sol。
`task.json` 引用快照，同 key 按原输入摘要去重。续接复用保存选择，恢复沿原请求。
派发前从原生 ACP 目录确认精确 provider/model 已选中且可用，随后发送一次业务 prompt。确认失败或超过统一
无进展时限通过原 outbox 报派发前失败。原私密输入须保留到通知封存。
status 显示 model/variant；续接只允许相同选择，省略时沿保存值。不迁移或自动替换 session。
新任务只用 tasks-v3，旧目录不扫描或迁移，见 [当前持久格式](TASKS.md#当前持久格式)。

## 外部配置

非空 OPENCODE_MODULE_CONFIG 优先于内置 profile，不补入内置 transport/compaction 默认。
任务可用完整当前 OpenCode 配置中的
model 默认值及其 env 引用。参数在私有快照覆盖主模型，`reasoningEffort` 取自所选 variant 的声明，
variant ID 可以和 effort 值不同。原文件及其中的 agents 定义保留。模型须完整定义并支持请求 variant。
配置的原生 model 字符串和对象语法沿用固定 OpenCode。`runtime_profile=none` 无外部配置时，直接 ACP
遵循 OpenCode 原生行为，任务 launch 仍要求完整定义。`opencode --module-profile-info` 不读凭据或联系端点。

本地 fixture 使用 pinned acpx、合成 ACP 和隔离正式 OpenCode/Responses/callback；
真实服务的端点、访问权与持续健康由使用方核实；上述单次直接 API 验证由负责人完成，
模块 fixture 仅使用合成凭据、loopback，不联系真实 Provider/MCP。

## 原生 agent 路由

固定源码 `d98c6c183c72d0f9aa66108721b2a27c04936df2` 的
[`config/plugin/agent.ts`](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/config/plugin/agent.ts)
加载 `agents.<name>.model` 的 providerID/model/variant；
[`tool/plugin/subagent.ts`](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/tool/plugin/subagent.ts)
新建子任务按显式 model、agent.model、parent.model 的顺序选择。
简单探索或调研使用现有 explore，默认 6.2 Sol/medium。general 继承父 session，普通主任务默认 6.3 Astra/high。
显式子任务模型仍优先；同一个子 session 的续接保留已选模型，不因 agent 默认变化切换。
独立简单任务用 launch 的 `"variant":"medium"`，不增加难度识别或 task schema 字段。

[`session/context.ts`](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/core/src/session/context.ts)
的 selectTitle 使用 title.model 的显式 variant，失败可能退回主模型。
compaction 保持 session model/agent。内置路由只在新 env 任务快照中跟随所选 Provider；
外部完整配置和已有快照保留各自 agent 选择。

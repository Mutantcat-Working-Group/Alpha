---
description: "Host 与 Client 会话控制：创建、恢复、提示、跟随历史并投影实时会话状态。"
kind: "package-reference"
---
# Session Controller

[English](README.md) | 中文

## 概述

`@mutantcat/dsh-api-session-controller` 拥有 Host 的 `ctx.sessionController` 服务，以及生成的 Client `session`、`skills` 和 `fileReferences` Remote namespace。它提供 Session 生命周期与历史、Host generation 模型目录、工作区路径打开、用户可调用 skill（技能）发现和 Agent（智能体）范围的文件引用。当 Client 需要按 Session 寻址的操作时，请通过 API Gateway 使用它。

## 目录

- [使用本包](#use-this-package)
- [Client 引用](#client-references)
- [会话 Markdown 导出](#session-markdown-export)
- [会话媒体引用](#session-media-references)
- [Harness 聊天历史导入](#harness-chat-history-import)
- [配置](#configuration)
- [模型体验](#model-experience)
- [能力](#capabilities)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

<a id="session-markdown-export"></a>
## 会话 Markdown 导出

`session.exportSessionMarkdown` 按事件顺序返回 Session 头信息和可读转录。它只包含来源为 `user` 的追加 `user/message` 事件，以及追加的模型 `assistant/message` 事件。被替换的消息、压缩检查点和其他生产者注入的上下文均会省略；`Messages` 计数只统计导出的消息。

-----

暂停时接收的新消息会作为当前轮次的引导输入并恢复运行；排队轮次继续等待。本地消息回显使用引导位置。

历史页与 follow opening 快照为每个持久 Session 事件携带一条 `{ type: 'event', event: SessionWireEvent }` record。Client 把每条已接受 record 保留为一个持久 `SessionEventLikeEntry`；Assistant token 边界保留在 `assistant/message` 或 `assistant/attempt` 的紧凑流内。工具参数、结果内容、失败信息和 `tool/result.data.meta` 原样通过；控制器不解析工具定义、不运行展示转换器，也不附加 UI 数据。

Client journal 在发布 follow 快照、live entry 或历史页之前验证精确的 V3 事件 envelope。它复用浏览器安全的 Session validator，检查必需的 surface marker、精确的 replacement endpoint、更早且唯一的 source seq、内嵌 Assistant 提供方元数据、request header 可选字段的省略规则以及工具错误一致性。无效 record 直接失败，不删除字段或归一化；范围成员与来源存在性仍由 Host 的持久日志检查。

每个 endpoint 都声明自己的激活策略。列表只读取持久化 header 与 projection cache row，绝不调用逐 Session stat 或打开冷 Session body。冷列表与搜索包含没有 `cwd` 的持久化 header。当前格式 cache identity 可以提供全部列表 hint；生命周期匹配的 predecessor cache 只能提供版本兼容的 title，作为可能过时的展示事实，绝不能作为权威 fold seed。搜索、附件、历史页、日志跟随、skill 发现和工作区路径打开可以在不激活 Agent 的情况下检查 persistence；`canOpenWorkspacePath()` 无需指定 Session 即可报告原生打开能力。跟随冷日志会在 yield snapshot 之前释放 opening observation，且不会在后台激活 Agent。取消要求 live 状态；queue 变更、模型、重命名、prompt 和文件引用操作可以解析或恢复普通 Session。提示词会在解析 Agent 或追加 Session 事件前，拒绝既没有非空白文本也没有附件的 content；queue edit 的请求内容只接受非空文本；Host 用它替换现有文本块，并保留原消息中的附件及其顺序。prompt 准入从注入的 [`fileUploads`](../../client/file-upload/README.zh.md) Host 服务取得不透明凭证，在把完整有序内容列表交给 `ctx.attachments` 前解析每个属于同一 Agent 的凭证。`requestId` 已进入 queue 或日志时，prompt 重试直接返回原来的接受结果，不会重复插入消息。只有 create 与 fork 会直接创建新 Agent。该服务把同一套感知 preset 的恢复策略和 subagent ownership fence 同时用于自身方法，以及其他 Remote namespace 使用的 Typert Agent 与 Session lookup。Queue 变更只有一个狭窄例外：当前 projection identity 为 continuable 且来自自身非 seed suffix 的在线 child，可以在两个 inbox 目标上使用普通 Edit、Remove、Raise 与 QueueDock Steer action。One-shot、缺失、未知、损坏、仅含 seed identity 或冷 child 继续被拒绝，且不会恢复。skill 目录优先使用已有 live Agent，否则使用所记录 preset 的常驻 scope，因此列表查询绝不会启动 Agent。经过鉴权的文件交付路由通过 `workspaceDesktop()` 获取提供服务的 Host 名称和文件管理器行为。`openWorkspacePath({ path, action: "reveal" })` 将文件管理器导航委托给原生适配器；省略 `action` 时打开默认应用。

Client 列表刷新保留未变化的行对象，并在顺序和值均相同时复用条目数组。每行的 `retainedBy` 包含本地引用来源的正计数；Host 元数据刷新不能覆盖它们。缓存成员检查使用每次刷新构建的 ID 集合，因此对账成本随当前列表和保留缓存的规模线性增长。

创建 Session 时复用已有的项目目录，包括 Windows 盘符根目录。缺失目录会递归创建；已有路径不是目录时仍然失败。

Client 适配器提供 `SessionEventStream`，即绑定到一个普通 Session 或 direct subagent address 的 Gateway `RemoteJournalStream`。它在读取首个 page 前打开 follow，只发布连续的 `replace`、`prepend`、`append` 与 `settle-assistant` 变更，并通过 tail page 修复重连或 seq 缺口。向后分页有两个动词：`loadOlder()` 拉一页 50 条消息，而 `loadThrough(seq)`——轮次跳转加载器——按每页 200 条消息循环拉取直到窗口覆盖目标 seq，重复调用会下调共享目标，遇到无进展的页即停止，忙碌状态复用同一个 `loadingOlder` 快照位。Web 适配器显式选择接收无 cursor 的 Assistant frame：每个 opening 携带活跃 attempt 的 `startedAfterSeq`、`nextIndex` 与紧凑 stream，每个 stream member 都成为排在持久 cursor 之间的 Client-only `assistant/live-chunk` 条目。Host 会随该 baseline 捕获 follower 本地到达序号，并抑制该 cut 及之前的 buffered frame；replacement Agent 可以从 revision 一重新开始。匹配的持久 `assistant/message`、`assistant/attempt`、`step/end` 或 `turn/end` 会立即关闭活跃 attempt 并删除其瞬态 row；Assistant settlement 还会加入持久条目，并保留同一步骤中更早的 retry。关闭后迟到的 Assistant end frame 会被忽略。replacement window 会先扫描持久条目中的关闭事件，再重建重连瞬态状态。已知 attempt 的 revision、密集 index 或 settlement 缺口会重新打开 follow；若 controller 错过 start，则忽略 unknown-attempt frame，并正常发布其持久 settlement。Abandoned end 仍会立即删除其瞬态 row。持久缺口修复 page 不携带 Assistant baseline，因此 held notification 会重新打开 follow 一次，以取得配对的 page 与 baseline。每条历史 record 只覆盖自身的事件 seq。业务、persistence 或无法恢复的连续性错误会终止 stream，只有物理载体断开才触发自动恢复。`SessionControlStream` 是 Gateway `RemoteSnapshotStream`；每代都以完整的进程本地 baseline 开始，因此重连会替换 jobs 和 projection 状态，而不会把瞬态值当作 durable event。每次 Host generation 就绪时，同步的 Client 订阅会先清除保留的投影值及其水位，再刷新查询并重新打开 control stream，其中也包括 control baseline 中没有列出的 Session。首次 control stream 会等待 generation 就绪，确保其 opening 值不会先于旧状态清理到达。上一代尚未完成的 list 响应无法重新发布这些值。同一 generation 内，延迟到达的 control baseline 不能覆盖或清除较新的 list、history 或 live 值。持久 `inbox` 投影通过与其他投影相同的冷读取和重连路径传输两份待处理列表。Client Agent 上下文提供独立 [`fileUpload`](../../client/file-upload/README.zh.md) 服务使用的身份；Session 对象提供生命周期、prompt、queue 与历史操作，不提供文件传输。

Session 对象还承载本地提交回显：`session.beginSubmission` 在调用方序列化与提示词之前，同步把一条回显写入 `SessionSnapshot.pendingSubmissions`，会话 UI 因此能在点击提交的当帧显示消息。回显按顺序存放图片预览与持久文件引用。Session 根据当前运行状态与请求的投递模式推导其 `transcript`、`queued` 或 `steering` 位置，并在序列化期间保留该位置。提示词的 `requestId` 是关联标识：Host 把它回显为 durable user source 的 `rpcId`，`inbox` 投影中的待处理消息也保留同一 source。回显在观察到其 durable event 或 queue occurrence 后延迟一个动画帧退休，带标识的提示词失败或被放弃时立即退休，销毁时按 failed 退休。每次退休恰好触发一次 `onRetire`；observed 退休还会携带有序的持久附件引用，让 composer 释放成功卡片并保留失败草稿。回显只存在于 Client 内存；刷新与重连只从持久事件重建会话。


面向用户调用的 `skills/list` 元数据包含胜出提供方可选的指令文件 `path`。输入框可据此预览文件，无需加载每个 skill 的正文或激活冷态 Agent。

分叉复制截至选中已持久化的已结束轮次的历史，并包含其 `turn/end`。该位置之后的事件均被排除，包括排队输入和模型设置变更。省略锚点或锚点超出日志末尾时，选择最后一个已持久化的已结束轮次；只存在于冷读取内存中的轮次绝不会被选择或继承。位于未结束轮次内的锚点会被拒绝，位于或超出持久事件数量的显式锚点也会被拒绝。只有一个轮次且该轮次未结束的崩溃冷会话因此会拒绝分叉。

  创建 fork 时会直接采用观察结果中的不可变前缀，不再逐个复制或冻结事件。子会话仍会校验完整日志，持久化会在发布前存储完整前缀。

  恢复会话时若已有写句柄占用，返回 `session/writer-held`，并携带会话 id；其他恢复失败仍返回 `gateway/internal`。

模型元数据解析成功后，Host 会在调用提供方前删除陈旧的推理强度，并清除该路由对应的已安装选择中的同一强度。显式的 `session.selectModel` 选择仍会拒绝模型未公布的强度；元数据查询失败时，请求保持不变。

<a id="client-references"></a>
## Client 引用

`sessions.retain(target, { source, signal? })` 立即获取一个精确 Client generation 的引用，并启动其共享的首次历史打开。目标是已知 Session id 或持久的直接父子 subagent 地址；Host 在打开历史时校验显式地址。返回引用支持幂等的 `release()` 和 `Symbol.dispose`；其 `ready` Promise 跟随共享的 `Session.open()` 结果，并在该次尝试结算时解析为确切 binding，包括 Remote failure 以 `openState: 'error'` 表示的情况。仅当等待方取消或引用提前释放时，`ready` 才拒绝；打开失败一律以 `openState: 'error'` 结算，被拒绝的打开不会再让窗口停留在 `'loading'`。取消一个等待方不会取消其他 owner 的打开。`sessions.using(target, options, operation)` 等待该次结算，持有引用直到回调结束，并传播被拒绝的就绪与回调失败。

引用保活本地会话数据、作用域 Context 和历史流，不保活 Host Agent。最后一个引用释放时，generation 先退出可访问映射，再执行清理；后续获取可以为同一 id 创建新 generation。`binding(id)` 和 `scope(id)` 只借用已有 generation。`retainInfo(id)` 独立于目录成员关系观察稳定的只读来源计数，不执行历史 I/O。消费方来源键可通过声明合并扩展；导航和完成确认属于 UI 消费方，不属于本控制器。所有权与清理规则见 [Client 会话引用](../../../.agents/notes/implemented/architecture/2026-09-15-client-session-references.zh.md)。

<a id="session-media-references"></a>
## 会话媒体引用

当 `connection`、`fs` 与 `attachments` 均被组合时，`SessionMediaReferences` 在鉴权 `connection.fetch` 通道上挂载 `GET|HEAD /api/file?path=<绝对路径>`。它通过 `ctx.fs` 读取普通文件，包括已注册工作区之外的临时路径与远程提供方中的文件。目录包含关系与 MIME 类别均不限制访问；`mime-types` 提供响应类型，未知扩展名使用 `application/octet-stream`。GET 复用 `readBytes` 执行读取前及读取中的字节限制；HEAD 只读取元数据。所有文件均使用 `ctx.attachments.imageLimits.maxImageBytes`（通常为 20 MiB）；超过此上限返回 413。响应包含完整文件，忽略 Range，并携带 `private, no-store`、`nosniff` 与沙箱 CSP，使直接打开的 HTML/SVG 无法以 API 源身份执行脚本。客户端重写位于 `ui-chat`（`AssistantMarkdown`）；音视频文件响应已可用，Markdown 音视频播放器节点仍是独立工作。

<a id="harness-chat-history-import"></a>
## Harness 聊天历史导入

`session.harnessSessionList` 列出某个已安装 Agent 存储中可导入的 Session。`session.importHarnessSessions` 随后只导入选中的 `sourcePath`；当同一路径承载多个 Session 时，还要求 `sourceSessionId`。两个操作都读取 `harnessSessionsRoot` Config 字段指定的根目录，或某次请求覆盖的根目录，并且绝不写入该根目录：发现阶段为每个 Session 目录选出最高规范世代，还原阶段通过构建期静态的格式链迁移较旧世代，存储约定则在任何写入之前校验还原出的日志。采纳阶段把校验通过的当前格式事件复制进已挂载的 `ctx.sessionPersistence` 后端，因此目标根目录与物理编码仍归 Alpha 自己所有。

一次导入调用只为选中的 Session 返回零条或一条结果——`imported`、`already-present`，或带原因的 `refused`。不可读或损坏的选择不会导入其同级会话；对完整选择的重复调用不会采纳任何内容。中断的副本只有在元数据与已存事件构成校验后来源的精确前缀时才会续写；冲突或更长的已有历史会被拒绝且不作修改。该操作从不监视、轮询或同步。`harnessSessionSources` 列出 Host 机器上已安装的 Agent 会话存储——Alpha 自己的存储取自配置的根目录，外加标记目录存在的每个外来 Agent——使选择器只提供真实存在的选项。Client 侧接口是 `harnessSessionsImport` 服务：`listSessions()` 读取枚举结果，`importSessions()` 导入所选会话，并在 Host 发布采纳结果后重新拉取 Session 列表。

当来源根目录不是 DeepSeek Harness 目录树时，枚举与导入会识别外来编码 Agent 的格式，并且只把选中的 Session 转换为 Alpha 的当前格式事件：Codex（`sessions/YYYY/MM/DD/rollout-*.jsonl`）、Claude Code（`projects/<project>/*.jsonl`）、Gemini CLI（`tmp/<project>/chats` 下的 `.jsonl` 追加记录与旧版 `.json` 快照）、OpenCode（当前与旧版 JSON 会话目录，以及以只读方式打开的 `opencode.db`、`opencode-next.db` SQLite 存储），以及 Z.ai ZCode（位于 `cli/db/db.sqlite` 的当前 SQLite 存储，以只读方式打开，以及位于 `v2/sessions/<workspaceHash>/<taskId>.json` 的旧版快照）。识别依据是根目录的目录结构，因此来源根目录应使用工具自己的数据根目录（Gemini CLI 使用其 `tmp` 目录；OpenCode 使用 `XDG_DATA_HOME/opencode` 或 `~/.local/share/opencode`；ZCode 使用 `.zcode` 目录）。

枚举会为每个可选 Session 附加上尽力而为的本地 `title`。Alpha 读取已存标题或摘要，回退到第一条用户提示；它从不调用模型为导入历史命名。标题提取有字节上限且最多同时读取八个文件，标题缺失或不可读不会改变来源身份。

-----

<a id="configuration"></a>
## 配置

| 字段 | 默认值 | 含义 |
|---|---:|---|
| `nativeOpen` | 平台探测 | 是否能把 Session 工作区路径交给原生桌面打开器 |
| `harnessSessionsRoot` | 官方 Harness 主目录下的 `sessions` | 显式 Harness 聊天历史导入所读取的来源 sessions 根目录 |

生成的[配置目录](../../../docs/config-catalog.zh.md#mutantcatdsh-api-session-controller)是所有受支持字段及其 JSDoc 的完整来源。

-----

<a id="capabilities"></a>
## 能力

`session.capabilities` 在必要时恢复冷会话，并报告当前 Agent 组合挂载的顾问、Team 和 Swarm 运行时。客户端隐藏不可用控件，Host 拒绝开启不可用模式；读取不会执行回合。

<a id="model-experience"></a>
## 模型体验

无；任何模型可见效果都由被调用的 Agent 命令负责。

#### KV Cache 影响

无直接影响；模型请求仍由 Agent 和 LLM（大语言模型）包拥有。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 图片字节上限不校验解码后的尺寸或像素数。
- Control baseline 表示进程本地状态，因此 Host 重启后无法重建 jobs。
- follow 恢复失败会对调用方可见，而不会无限重试。
- 浏览器原始字节上传使用一次不带断点续传偏移的流式 HTTP 请求；重试会从第零字节重新传输整个文件。
- 文件引用补全使用共享 Agent lookup，因此可能恢复冷 Session；`skills/list` 目录是不激活 Agent 的 skill 元数据读取路径。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>

**运行时不变式：** 不发布伴生入口。每个分页与帧都会对照其指向的持久 Session 校验。

---
description: "Web GUI 的模型选择：/model 弹窗与 composer 模型位共用一份按提供方分组的会话级目录；供模型路由的用户与维护者阅读。"
kind: "package-reference"
---

# @mutantcat/dsh-client-ui-model-selection

[English](README.md) | 中文

## 概述

Web GUI 通过 `/model` 弹窗或 composer 模型控件切换既有会话的模型与推理（reasoning）强度。两个界面共用按提供方分组的选择；所选模型决定可用推理强度及其默认值。可选顾问模式在执行模型选择左侧增加独立顾问选择器；开启时保留执行模型，关闭时仍保留该执行模型。完整选择从下一次请求开始生效；运行中的步骤保留启动时的选择。不可路由的会话会停用 composer，直至路由恢复。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

与 `ui-conversation` 及命令包一起挂载本插件；composer 随即在待处理指示器旁显示模型位，`/model` 则以弹窗打开同一份目录。模型位菜单打开期间，`↑`／`↓` 在所显示面板的行间移动焦点，`Tab` 选定聚焦行，Escape 与 `Shift+Tab` 先退出已下钻的面板，否则关闭并回到触发器。下钻落在正在使用的那一行，返回则落在打开该面板的格子上。适配器仍在服务其提供方时，两个界面都显示 Host 报告的当前选择；提供方已无适配器服务的路由会被丢弃，触发器因此显示 `选择模型` 而不是陈旧 id，composer 保持阻塞；只是不再公布该模型的路由仍保持选中。

### 模型与推理强度

模型按提供方分组。composer 菜单显示模型与推理强度名称，并且只有确切模型公布了输入模态时才附加图片输入或仅文本的能力标签。`/model` 弹窗显示提供方名称与目录说明；说明文字与 Alpha 随附目录条目一致时使用该条目的译文，其余提供方说明保持原文。弹窗应用所选模型的默认推理强度；composer 随后可以选择任一已公布的推理强度。目录刷新后若不再公布已保存的强度，两个界面都会从当前选择中省略该强度；建议目录中未列出的路由保持不变。适配器没有推理元数据时不显示 Effort 行；不存在任意推理强度输入。

### 顾问模式

**当前会话**设置页跟随当前可见会话，通过 `settings.session.item` 槽控制其持久化的 `advisor/mode` 配置。对于已寻址的 subagent、尚未解析出绑定的会话，或没有打开会话时，该设置项保持不可用。开关开启时，composer 左侧显示 `Advisor`，右侧显示 `Executor`。首次开启会用当前执行模型初始化顾问模型；之后切换执行模型不会带动顾问模型。关闭开关会保留顾问路由，即使该路由已不再可服务，并移除其选择器，同时从模型请求中移除 `ask_advisor` 工具。顾问与执行模型的修改从后续请求开始生效，不会中断正在进行的模型调用。顾问写入失败会显示 Remote 错误，会话被其他写句柄占用时显示占用提示。

### 不可路由的会话

当 Host 报告没有适配器服务该会话的路由时，本插件注册一个 composer 阻塞块，输入框随之停用并显示本插件自己的文案；恢复后无需重新加载即清除。首次加载之前或加载失败之后的 `null` 绝不阻断；目录成员关系同样不阻断——一条仍在服务、只是不公布该模型的路由不在分组里，却可用。

### 选择失败

当会话被其他写句柄占用时，模型选择失败提示用户退出其他正在运行的 Alpha 后重试。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

两个入口共用一份由 `ModelDirectoryResolver`（`ctx.modelDirectories`）持有的会话级目录：`/model` popupSelect 贡献项（经 `ctx.commandUi` 注册）与 composer 的具名 `conversation.input.model` 位都经 `session.models` 加载会话的建议目录、经 `session.selectModel` 通过同一个 `ModelDirectory` 实例提交，因此任一入口所做的切换正是另一个入口接下来显示的。`session.selectModel` 成功后，Host 接受并规范化的选择会立即成为当前选择，并保持到持久投影报告同一路由为止，因此推送流滞后时，切换后模型位不会停留在未选择状态。顾问设置沿用相同的本地确认方式，但外部更新的持久投影会覆盖待确认的本地回显，避免另一客户端的修改被遮蔽。目录加载与选择共享一个代次计数器，旧响应不会覆盖新结果；连接重置丢弃所有常驻投影，并在显示前重新拉取 Host 恢复的选择。composer 菜单同时跟踪打开轮次与最新选择请求，因此关闭或重开之前发出的响应不会关闭新菜单、移动其焦点或报告过期错误；Escape、点击外部和焦点离开菜单都会使待处理请求失效。目录按会话惰性解析，随会话作用域一并 dispose（资源释放）；已寻址 subagent 会话不公开任一入口。每份常驻目录都会直接在转发的 `llm/adapters-updated` 与 `settings/document-updated` owner 事件上重拉。用户选定模型后立即提交。正在进行的请求保留已组装的路由，下一次提示组装使用新选择，既不取消轮次，也不释放暂停。为兼容旧客户端，已弃用的 `immediate` 请求字段仍会被接收并忽略。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当仅了解模型界面还不够时，请阅读以下页面。这些页面从浏览器界面逐步深入到命令弹窗外壳与选择约定。

- [ui-commands](../ui-commands/README.zh.md)——`/model` 贡献项注册进的 popupSelect 外壳。
- [ui-conversation](../ui-conversation/README.zh.md)——声明 composer 的 `conversation.input.model` 位与 composer 阻塞块。
- [dsh-agent-default-model](../../core/agent-default-model/README.zh.md)——为从未选择的会话提供默认模型的默认模型服务。
- [客户端包映射](../README.zh.md)——相邻的浏览器 UI 包。

-----

<a id="model-experience"></a>
## 模型体验

两个入口提交的 `session.selectModel` 选择会间接影响模型：Host 会在下一次提示词组装边界为完整的 `ModelSelection` 创建快照，并负责使其对模型生效；运行中的步骤则保留已组装的选择。

#### KV Cache 影响

切换路由可能减少提供方侧后续请求的缓存复用，或使其失效；提示词前缀本身不受影响。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制界定了当前模型选择界面。它们是当前包约束，不是通用模型路由器对比或任务积压。

- **无创建期或已寻址 subagent 选择**——两个入口都要求既有普通会话的 agent（智能体）；没有可纳入会话创建的草稿阶段模型选择，subagent 继续执行也有意不公开独立的模型选择约定。
- **目录名仅供呈现**——选择与持久化使用提供方／模型／推理强度 id；目录查询或确切模型元数据查询失败的提供方以不可选失败行列出，重新加载前保持原样。
- **不能任意输入推理强度**——composer 仅提供确切模型由适配器公布的推理强度；适配器没有推理元数据时不显示 Effort 行。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>

**运行时不变式：** 不发布伴生入口。插件只注册一个 command contribution，HMR（热模块替换）安全性测试证明该注册的 dispose 能正确完成；它不发出 Cordis 事件，也不持有跨插件可变状态。

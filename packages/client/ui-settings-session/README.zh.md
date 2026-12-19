---
description: "alpha 的当前会话设置页：会话偏好与带版本保护的 AGENTS.md 查看和编辑。"
kind: "package-reference"
---

# @mutantcat/dsh-client-ui-settings-session

[English](README.md) | 中文

## 概述

**当前会话**设置页承载属于单个对话的偏好，以及该对话工作目录中 `AGENTS.md` 的编辑器。只有当主视图选中了非空白、非子代理的会话时，导航项才存在。功能包通过 `settings.session.item` 贡献偏好；顾问模式使用此槽。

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

打开设置并选择**当前会话**。会话偏好显示在前，随后是会话的 `AGENTS.md`。默认显示 Markdown；**原文**与**编辑**打开原始文本。**保存**写入完整文件，**重新加载**重新读取。文件不存在时显示**没有**，并提供创建入口，但用户保存之前不会写入。

页面经 `remote.workspaceFiles` 使用当前会话的工作区，不接收浏览器传来的文件系统根目录。挂载本包需要设置外壳、会话适配器、locale 运行时与 workspace-file Remote。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

页面注册一个本地化的 `settings.section` 条目，id 为 `session`，排在其他产品页之后，并声明 `settings.session.item` 子槽。它订阅当前主会话绑定与 Session 列表，只在可用的普通会话存在时注册该条目。切换会话会重置编辑器草稿与读取状态。

文件内容经 `workspaceFiles.readAll` 完整读取，受宿主配置的完整文件上限约束。不存在时写入使用 `createIfAbsent`，已存在时使用 `replaceIfVersion`。版本过期会保留本地草稿并要求显式重新加载，因此共享同一目录的会话不会静默覆盖彼此的修改。文件不存在、UTF-8 无效、文件过大与其他 Remote 失败分别显示。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/client/index.ts`](src/client/index.ts) | Locale 注册与会话跟随的设置条目 |
| [`src/client/SessionSection.tsx`](src/client/SessionSection.tsx) | 偏好槽、Markdown/原文视图、编辑器与版本保护保存 |
| [`src/client/rpc.ts`](src/client/rpc.ts) | 绑定工作区文件读写 |
| [`src/client/locales.ts`](src/client/locales.ts) | 中英文字典 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [工作区文件](../../api/workspace-files/README.zh.md)拥有完整读取、写入意图、上限与失败码。
- [模型选择](../ui-model-selection/README.zh.md)拥有顾问模式及其 `settings.session.item` 贡献。
- [设置](../ui-settings/README.zh.md)声明设置槽。

-----

<a id="model-experience"></a>
## 模型体验

无，因为本包注册浏览器 UI，并按用户请求读写文件，不贡献提示段、工具或 Session 事件。

#### KV Cache 影响

无；本包既不组装也不发送提供方请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 完整读取受宿主 `maxFileBytes` 限制；超大文件不会被截断为可编辑文档。
- 保存替换完整文件。别处发生修改后，必须重新加载才能再次保存。
- 页面读取会话工作目录中的规范 `AGENTS.md` 文件名，不接受任意用户选文件。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>

**运行时不变式：** 不发布伴生入口。本浏览器包拥有一个条件设置注册与文件视图状态，不发布独立的跨插件关系。

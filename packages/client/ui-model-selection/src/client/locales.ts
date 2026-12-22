/**
 * `model` namespace dictionaries.
 *
 * `trigger.selectAria` intentionally matches `trigger.fallback` but remains a
 * separate key: the visible fallback label and the accessible name of
 * an unset trigger are free to diverge per locale, and folding it into
 * `trigger.aria` would announce the degenerate "Select model, current Select
 * model".
 */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'command.label': '模型',
  'command.description': '选择本会话使用的模型',
  'option.loadError': '目录加载失败：{message}',
  'option.deepseekV4Flash.description': '快速、高效且经济；适合目标明确、常规或并行任务。',
  'option.deepseekV4Pro.description': '更强的自主编码、知识与复杂推理能力；适合复杂或质量优先的任务，但成本更高。',
  'capability.vision': '图片输入',
  'capability.textOnly': '仅文本',
  'trigger.fallback': '选择模型',
  'trigger.loading': '正在加载模型…',
  'trigger.selectAria': '选择模型',
  'trigger.aria': '选择模型，当前 {model}',
  'trigger.ariaEffort': '选择模型，当前 {model}，推理等级 {effort}',
  'menu.aria': '模型与推理等级',
  'menu.model': '模型',
  'menu.effort': '推理等级',
  'effort.providerDefault': 'Default',
  'status.loading': '正在刷新模型列表…',
  'error.action': '模型操作失败：{message}',
  'error.sessionInUse': '当前会话已被占用，可能是其他正在运行的 Alpha 实例导致的（如 Web 或桌面端），请退出其他正在运行的 Alpha 后重试。',
  'action.reload': '重新加载',
  'warning.groupLoad': '{name} 加载失败：{message}',
  'unlisted.current': '当前会话使用 {model}，目录中没有该模型；从下面选一个即可切换。',
  'empty.models': '没有可用的模型。',
  'empty.modelsHint': '请到「设置 → 模型」添加提供方，然后重试。',
  'blocked.composer': '当前模型不可用，请先选择模型',
  'empty.efforts': '当前模型未提供推理等级。',
  'advisor.title': '顾问模式',
  'advisor.description': '使用一个顾问模型协助执行模型；关闭时完全沿用普通模型选择。',
  'advisor.unavailable': '请先打开一个普通会话，再配置顾问模式。',
  'advisor.label': '顾问模型',
  'executor.label': '执行模型',
  'advisor.separator': '顾问',
  'executor.separator': '执行',
  'advisor.error': '顾问模型操作失败：{message}',
  'collaboration.heading': '协作模式',
  'collaboration.team.title': '开启智能体团队协作',
  'collaboration.team.description': '通过共享任务板协调多个智能体的分工与进度，复杂任务表现更佳，token 开销也相应更高。',
  'collaboration.swarm.title': '蜂群模式',
  'collaboration.swarm.description': '并行处理多个独立子任务；与智能体团队协作互斥，只能开启一个。',
  'collaboration.error': '协作模式操作失败：{message}',
} satisfies Record<string, string>

/** The model namespace key union. */
export type ModelKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'command.label': 'Model',
  'command.description': 'Select the model for this conversation',
  'option.loadError': 'Catalog failed to load: {message}',
  'option.deepseekV4Flash.description': 'Fast, efficient, and economical; suited to focused, routine, or parallel tasks.',
  'option.deepseekV4Pro.description': 'Stronger agentic coding, knowledge, and difficult reasoning; suited to complex or quality-critical tasks at higher cost.',
  'capability.vision': 'Image input',
  'capability.textOnly': 'Text only',
  'trigger.fallback': 'Select model',
  'trigger.loading': 'Loading models…',
  'trigger.selectAria': 'Select model',
  'trigger.aria': 'Select model, current {model}',
  'trigger.ariaEffort': 'Select model, current {model}, reasoning effort {effort}',
  'menu.aria': 'Model and reasoning effort',
  'menu.model': 'Model',
  'menu.effort': 'Effort',
  'effort.providerDefault': 'Default',
  'status.loading': 'Refreshing model list…',
  'error.action': 'Model operation failed: {message}',
  'error.sessionInUse': 'This session is already in use, possibly by another running Alpha instance (such as the Web or desktop app). Quit other running Alpha instances and try again.',
  'action.reload': 'Reload',
  'warning.groupLoad': '{name} failed to load: {message}',
  'unlisted.current': 'This session uses {model}, which the directory does not list; pick one below to switch.',
  'empty.models': 'No models available.',
  'empty.modelsHint': 'Add a provider under Settings → Models, then retry.',
  'blocked.composer': 'This model is unavailable — select one to continue',
  'empty.efforts': 'This model provides no reasoning effort levels.',
  'advisor.title': 'Advisor mode',
  'advisor.description': 'Pair an advisor model with the executor; disabling it restores the ordinary model selection.',
  'advisor.unavailable': 'Open an ordinary conversation to configure advisor mode.',
  'advisor.label': 'Advisor model',
  'executor.label': 'Executor model',
  'advisor.separator': 'Advisor',
  'executor.separator': 'Executor',
  'advisor.error': 'Advisor model operation failed: {message}',
  'collaboration.heading': 'Collaboration',
  'collaboration.team.title': 'Enable Agent Teams',
  'collaboration.team.description': 'Coordinate multiple agents through a shared task board. Complex tasks work better, with correspondingly higher token use.',
  'collaboration.swarm.title': 'Swarm mode',
  'collaboration.swarm.description': 'Run independent subtasks in parallel. Mutually exclusive with Agent Teams; only one can be enabled.',
  'collaboration.error': 'Collaboration mode operation failed: {message}',
} satisfies Record<ModelKey, string>

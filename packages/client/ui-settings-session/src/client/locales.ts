/** Copy dictionaries for the Current session settings page. */

/** Simplified Chinese dictionary and key source of truth. */
export const zh = {
  nav: '当前会话',
  preferences: '会话偏好',
  agentFile: '会话 AGENTS.md',
  agentHint: '查看或编辑当前会话目录中的 AGENTS.md。原文与 Markdown 视图共用同一份内容。',
  source: '原文',
  preview: 'Markdown',
  edit: '编辑',
  save: '保存',
  reload: '重新加载',
  saving: '正在保存…',
  loading: '正在读取…',
  none: '没有',
  empty: '文件内容为空。',
  missingHint: '当前会话目录中没有 AGENTS.md，可在下方创建。',
  create: '创建 AGENTS.md',
  readFailed: '读取失败：{message}',
  saveFailed: '保存失败：{message}',
  stale: '文件已被其他会话修改。请重新加载后再保存，未保存的编辑仍保留在当前页面。',
  dirty: '有未保存的修改',
  saved: '已保存',
  tooLarge: '文件超过 2 MiB，请在本机编辑器中修改。',
  notText: '文件不是有效的 UTF-8 文本。',
} satisfies Record<string, string>

/** Current-session page locale key union. */
export type SessionSettingsLocaleKey = keyof typeof zh

/** English dictionary checked against the Chinese key set. */
export const en = {
  nav: 'Current session',
  preferences: 'Session preferences',
  agentFile: 'Session AGENTS.md',
  agentHint: 'View or edit AGENTS.md in the current session directory. Source and Markdown views share the same content.',
  source: 'Source',
  preview: 'Markdown',
  edit: 'Edit',
  save: 'Save',
  reload: 'Reload',
  saving: 'Saving…',
  loading: 'Reading…',
  none: 'None',
  empty: 'The file is empty.',
  missingHint: 'There is no AGENTS.md in this session directory. You can create one below.',
  create: 'Create AGENTS.md',
  readFailed: 'Could not read the file: {message}',
  saveFailed: 'Could not save the file: {message}',
  stale: 'Another session changed this file. Reload before saving; your unsaved edits remain on this page.',
  dirty: 'Unsaved changes',
  saved: 'Saved',
  tooLarge: 'The file exceeds 2 MiB. Edit it in a local editor.',
  notText: 'The file is not valid UTF-8 text.',
} satisfies Record<SessionSettingsLocaleKey, string>

/** Current-session settings page, visible only for a selected non-blank main session. */
import type { Context as ClientContext } from '@mutantcat/cordis'
import type { SessionId } from '@mutantcat/dsh-session/types'
import type {} from '@mutantcat/dsh-client-locale/client'
import type {} from '@mutantcat/dsh-client-ui-renderer/client'
import type {} from '@mutantcat/dsh-client-ui-session/client'
import type {} from '@mutantcat/dsh-client-ui-settings/client'
import type {} from '@mutantcat/dsh-api-remotes/client'
import type {} from '@mutantcat/dsh-api-workspace-files/types'
import { SessionSection, type SessionSectionInjected } from './SessionSection.tsx'
import { createReadAll, createWrite } from './rpc.ts'
import { en, zh, type SessionSettingsLocaleKey } from './locales.ts'

export type { SessionSectionInjected, SessionSectionProps } from './SessionSection.tsx'
export type { SessionSettingsLocaleKey } from './locales.ts'

declare module '@mutantcat/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Current-session settings page copy. */
    'settings.session': SessionSettingsLocaleKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'settings.session'

/** Services required by the page and its session-following registration. */
export const inject = ['slots', 'locale', 'remote', 'remote.workspaceFiles', 'sessions', 'uiSession']

/** Register the Current session page while a normal main session is selected. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-settings-session: dictionaries')
  const t = ctx.locale.bind(NS)
  const injected = (): SessionSectionInjected => ({
    readAll: createReadAll(ctx.remote),
    write: createWrite(ctx.remote),
  })

  ctx.slots.inject('settings.section', () => {
    let disposeSection: (() => void) | undefined
    const update = (): void => {
      const sessionId = ctx.uiSession.adapter.current.getSnapshot().key as SessionId | undefined
      const row = sessionId === undefined ? undefined : ctx.sessions.list.getSnapshot().byId[sessionId]
      const visible = sessionId !== undefined && row !== undefined && !row.blank
        && ctx.sessions.binding(sessionId) !== undefined
        && ctx.sessions.subagentAddress(sessionId) === undefined
      if (visible === (disposeSection !== undefined)) return
      if (visible) {
        disposeSection = ctx.slots.register({
          name: 'settings.section',
          id: 'session',
          order: 100,
          label: () => t('nav'),
          locale: NS,
          children: { 'settings.session.item': { kind: 'list', scope: 'root' } },
          inject: injected,
        }, SessionSection)
      }
      else {
        disposeSection?.()
        disposeSection = undefined
      }
    }
    ctx.effect(() => {
      const stopCurrent = ctx.uiSession.adapter.current.subscribe(update)
      const stopList = ctx.sessions.list.subscribe(update)
      update()
      return () => {
        stopCurrent()
        stopList()
        disposeSection?.()
        disposeSection = undefined
      }
    }, 'ui-settings-session: visible section')
    return () => {
      disposeSection?.()
      disposeSection = undefined
    }
  })
}

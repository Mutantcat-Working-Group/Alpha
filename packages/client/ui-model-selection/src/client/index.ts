/**
 * Model selection plugin, browser half — TWO entries over ONE per-session
 * directory owned by ModelDirectoryResolver (`ctx.modelDirectories`). The /model popupSelect
 * contribution and the composer's named `conversation.input.model` seat share
 * one Host-generation `session/modelCatalog` catalog, combine it with the Session's
 * durable model-selection projection, and submit through `session.selectModel`.
 * A switch made in either entry is what the other shows next. Failures
 * ride each entry's own retry surface (popup shell error/retry; seat menu
 * inline error) without forking the state. Addressed subagent sessions expose
 * neither entry because those Agent-bound RPCs would activate persisted
 * history outside the direct-parent continuation path.
 */
// Type-only: the carrier types, the forwarded Host-event face and the ctx.remote merge.
import type { ModelSelection } from '@mutantcat/dsh-api-session-controller/types'
import type { CollaborationMode } from '@mutantcat/dsh-collaboration-mode/types'
import type { SessionId } from '@mutantcat/dsh-session/types'
import type { SessionBinding } from '@mutantcat/dsh-api-session-controller/client'
import type {} from '@mutantcat/dsh-api-session-controller/client'
import type { Context as ClientContext } from '@mutantcat/cordis'
import type { BoundActions } from '@mutantcat/dsh-client-ui-slots'
import type { CommandUiContract, SelectOption } from '@mutantcat/dsh-client-ui-commands/client'
// Type-only: pulls the ui-conversation SlotMap merge (the input.model seat).
import type {} from '@mutantcat/dsh-client-ui-conversation/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@mutantcat/dsh-client-locale/client'
import type {} from '@mutantcat/dsh-client-ui-renderer/client'
import type {} from '@mutantcat/dsh-client-ui-session/client'
import type { TranslateNS } from '@mutantcat/dsh-client-ui-slots'
import { IconDataOutline16 } from '@mutantcat/dsh-client-ui-primitives'
import { remoteErrorOf } from '@mutantcat/dsh-typert-protocol'
import type { ModelDirectoryState } from './directory.ts'
import { ModelDirectoryResolver } from './service.ts'
import type { ModelSelectInjected } from './slots.ts'
import { ModelSelect } from './ModelSelect.tsx'
import { AdvisorRow, type AdvisorRowInjected } from './settings-row.tsx'
import { createAdvisorRowStore } from './settings-store.ts'
import { en, zh, type ModelKey } from './locales.ts'

export { ModelDirectory } from './directory.ts'
export type { ModelDirectoryState } from './directory.ts'
export { ModelDirectoryResolver } from './service.ts'
export type { ModelSelectInjected } from './slots.ts'
export type { ModelKey } from './locales.ts'

declare module '@mutantcat/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The model selection surfaces' copy (/model popup + composer seat). */
    model: ModelKey
  }
}

/** One selectable row's id: an opaque row key (resolved by lookup, never parsed). */
function rowId(providerId: string, modelId: string): string {
  return `${providerId}/${modelId}`
}

const BUILTIN_DESCRIPTION_KEYS: Readonly<Record<string, ModelKey>> = {
  'deepseek-official/deepseek-v4-flash': 'option.deepseekV4Flash.description',
  'deepseek-official/deepseek-v4-pro': 'option.deepseekV4Pro.description',
}

function descriptionOf(
  providerId: string,
  model: ModelDirectoryState['groups'][number]['models'][number],
  t: TranslateNS<'model'>,
): string | undefined {
  const key = BUILTIN_DESCRIPTION_KEYS[rowId(providerId, model.id)]
  return key !== undefined && model.description === en[key] ? t(key) : model.description
}

/** Flatten the directory into popup rows; failure rows are listed for visibility but never selectable. */
function optionsOf(directory: ModelDirectoryState, t: TranslateNS<'model'>): SelectOption[] {
  const rows: SelectOption[] = []
  for (const group of directory.groups) {
    for (const model of group.models) {
      const description = descriptionOf(group.id, model, t)
      rows.push({
        id: rowId(group.id, model.id),
        label: model.name,
        detail: description !== undefined ? `${group.name} · ${description}` : group.name,
        ...(directory.current !== null
          && directory.current.provider === group.id
          && directory.current.model === model.id
          ? { active: true } : {}),
      })
    }
  }
  for (const failure of directory.failures) {
    rows.push({
      id: `failure/${failure.id}`,
      label: failure.name,
      detail: t('option.loadError', { message: failure.message }),
    })
  }
  return rows
}

/**
 * Resolve a picked row back to its model selection by matching against the loaded
 * groups (the same data the rows were built from — ids stay opaque).
 * @param state - the session's directory snapshot.
 * @param id - the picked row id.
 * @returns the row's model selection, or undefined for failure rows / stale ids.
 */
function selectionOf(state: ModelDirectoryState, id: string): ModelSelection | undefined {
  for (const group of state.groups) {
    for (const model of group.models) {
      if (rowId(group.id, model.id) !== id) continue
      const sameRoute = state.current?.provider === group.id && state.current.model === model.id
      const reasoningEffort = sameRoute
        ? state.current?.reasoningEffort ?? model.reasoning?.defaultEffort
        : model.reasoning?.defaultEffort
      return {
        provider: group.id,
        model: model.id,
        ...reasoningEffort === undefined ? {} : { reasoningEffort },
      }
    }
  }
  return undefined
}

/** Dictionary namespace owned by this plugin. */
const NS = 'model'

/** Required services: the contribution registry, the seat's slot registry, locale, and the service's own faces. */
export const inject = [
  'commandUi', 'locale', 'sessions', 'slots', 'remote', 'remote.session', 'uiSession',
]

/**
 * Client plugin body: mount ModelDirectoryResolver, register the `model` dictionaries,
 * then register the /model popup contribution and the composer model seat
 * over the service.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-model-selection: dictionaries')
  const t = ctx.locale.bind(NS)

  const advisorFailureText = (error: unknown): string => {
    if (error instanceof Error
      && error.message === 'model selection is unavailable for addressed subagent sessions') {
      return t('advisor.unavailable')
    }
    const remote = remoteErrorOf(error)
    if (remote !== undefined) {
      return remote.code === 'session/writer-held'
        ? t('error.sessionInUse')
        : `${remote.code}: ${remote.message}`
    }
    return error instanceof Error ? error.message : String(error)
  }

  const advisorRowStore = createAdvisorRowStore()
  let advisorRowActions: BoundActions<typeof advisorRowStore> | undefined
  let advisorRevision = 0

  const publishAdvisorRow = (
    visible: ClientContext,
    directories: ModelDirectoryResolver | undefined,
  ): void => {
    const sessionId = visible.uiSession.adapter.current.getSnapshot().key as SessionId | undefined
    const available = sessionId !== undefined && directories !== undefined
      && visible.sessions.scope(sessionId) !== undefined
      && visible.sessions.binding(sessionId) !== undefined
      && visible.sessions.subagentAddress(sessionId) === undefined
      && directories.directoryFor(sessionId).store.getSnapshot().advisorAvailable
    const enabled = available
      ? directories.directoryFor(sessionId).store.getSnapshot().advisor.enabled
      : false
    advisorRowActions?.sync(enabled, available, ++advisorRevision)
  }

  ctx.inject(['modelDirectories'], (scope) => {
    const directories = scope.modelDirectories
    const sessions = scope.sessions
    let boundSession: SessionId | undefined
    let boundBinding: SessionBinding | undefined
    let boundAvailable = false
    let boundAddressed = false
    let initialized = false
    const trackedAddresses = new WeakMap<SessionBinding, Map<SessionId, 'pending' | 'ready'>>()
    let stopDirectory: (() => void) | undefined
    const publish = (): void => { publishAdvisorRow(scope, directories) }
    const followSession = (): void => {
      const sessionId = scope.uiSession.adapter.current.getSnapshot().key as SessionId | undefined
      const binding = sessionId !== undefined && sessions.scope(sessionId) !== undefined
        ? sessions.binding(sessionId)
        : undefined
      const address = sessionId === undefined ? undefined : sessions.subagentAddress(sessionId)
      const target = sessionId === undefined || binding === undefined
        ? undefined
        : { sessionId, binding, address }
      const available = target !== undefined && target.address === undefined
      const addressed = target !== undefined && target.address !== undefined
      const tracked = target !== undefined && target.address !== undefined
        ? trackedAddresses.get(target.binding)?.get(target.sessionId)
        : undefined
      if (
        initialized
        && sessionId === boundSession
        && binding === boundBinding
        && available === boundAvailable
        && addressed === boundAddressed
        && (!addressed || tracked !== undefined)
      ) {
        return
      }
      initialized = true
      boundSession = sessionId
      boundBinding = binding
      boundAvailable = available
      stopDirectory?.()
      stopDirectory = undefined
      if (target !== undefined && target.address === undefined) {
        stopDirectory = directories.directoryFor(target.sessionId).store.subscribe(publish)
      }
      if (target !== undefined && target.address !== undefined) {
        boundAddressed = true
        let trackedByBinding = trackedAddresses.get(target.binding)
        if (trackedByBinding === undefined) {
          trackedByBinding = new Map()
          trackedAddresses.set(target.binding, trackedByBinding)
        }
        if (!trackedByBinding.has(target.sessionId)) {
          trackedByBinding.set(target.sessionId, 'pending')
          const binding = target.binding
          void sessions.refreshSubagents(target.address.parentSessionId).catch(() => {
            const requests = trackedAddresses.get(binding)
            if (requests?.get(target.sessionId) === 'pending') {
              requests.delete(target.sessionId)
            }
          }).then(() => {
            const requests = trackedAddresses.get(binding)
            if (requests?.get(target.sessionId) === 'pending') {
              requests.set(target.sessionId, 'ready')
            }
          })
        }
      }
      else {
        boundAddressed = false
      }
      publish()
    }
    scope.effect(() => {
      const stopVisible = scope.uiSession.adapter.current.subscribe(followSession)
      const stopList = sessions.list.subscribe(followSession)
      return () => {
        stopVisible()
        stopList()
        stopDirectory?.()
        stopDirectory = undefined
        boundSession = undefined
        boundBinding = undefined
        boundAvailable = false
        boundAddressed = false
        initialized = false
      }
    }, 'ui-model-selection: advisor row session')
    followSession()
  })

  ctx.inject(['modelDirectories'], (scope) => {
    scope.slots.inject('settings.session.item', () => scope.slots.register({
      name: 'settings.session.item',
      id: 'advisor-mode',
      order: 12,
      store: advisorRowStore,
      locale: NS,
      inject: (actions): AdvisorRowInjected => {
        advisorRowActions = actions
        publishAdvisorRow(scope, scope.modelDirectories)
        return {
          setAdvisorMode: (enabled: boolean) => {
            const write = async (): Promise<void> => {
              const visibleId = scope.uiSession.adapter.current.getSnapshot().key as SessionId | undefined
              if (
                visibleId === undefined
                || scope.sessions.scope(visibleId) === undefined
                || scope.sessions.binding(visibleId) === undefined
                || scope.sessions.subagentAddress(visibleId) !== undefined
              ) {
                throw new Error(t('advisor.unavailable'))
              }
              const sessionId = visibleId
              const binding = scope.sessions.binding(sessionId)
              const directory = scope.modelDirectories.directoryFor(sessionId)
              const ensureVisible = (): void => {
                if (
                  scope.uiSession.adapter.current.getSnapshot().key !== sessionId
                  || scope.sessions.scope(sessionId) === undefined
                  || scope.sessions.binding(sessionId) !== binding
                  || scope.sessions.subagentAddress(sessionId) !== undefined
                ) {
                  throw new Error(t('advisor.unavailable'))
                }
              }
              if (enabled) await directory.load()
              ensureVisible()
              const result = await directory.updateAdvisorMode((current) => {
                ensureVisible()
                if (!enabled || current.model !== undefined) return { ...current, enabled }
                const executor = directory.store.getSnapshot().current
                if (executor === null) {
                  throw new Error('select an executor model before enabling advisor mode')
                }
                return { enabled: true, model: executor }
              })
              if (!result.ok) throw result.error
            }
            const sessionId = scope.uiSession.adapter.current.getSnapshot().key as SessionId | undefined
            const binding = sessionId === undefined || scope.sessions.scope(sessionId) === undefined
              ? undefined
              : scope.sessions.binding(sessionId)
            void write().catch((error: unknown) => {
              if (
                sessionId !== undefined
                && binding !== undefined
                && (
                  scope.uiSession.adapter.current.getSnapshot().key !== sessionId
                  || scope.sessions.scope(sessionId) === undefined
                  || scope.sessions.binding(sessionId) !== binding
                )
              ) {
                return
              }
              actions.fail(advisorFailureText(error))
            })
          },
        }
      },
    }, AdvisorRow))
  })

  // The composer-block reason is this plugin's own copy, read at raise time so
  // a locale change reaches the next publish.
  ctx.plugin(ModelDirectoryResolver, { blockReason: () => t('blocked.composer') })

  // Entry 1: the /model popupSelect over the shared directory.
  ctx.inject(['commandUi', 'modelDirectories'], (scope: ClientContext) => {
    const command = scope.get('commandUi') as CommandUiContract
    const models = scope.modelDirectories
    const sessions = scope.sessions
    scope.effect(() => command.register({
      name: 'model',
      label: () => t('command.label'),
      description: () => t('command.description'),
      icon: IconDataOutline16,
      available: session => sessions.subagentAddress(session.sessionId) === undefined,
      ui: {
        kind: 'popupSelect',
        options: async (session) => {
          if (sessions.subagentAddress(session.sessionId) !== undefined) {
            throw new Error('model selection is unavailable for addressed subagent sessions')
          }
          return optionsOf(await models.directoryFor(session.sessionId).load(), t)
        },
        onSelect: async (option, session) => {
          if (sessions.subagentAddress(session.sessionId) !== undefined) {
            throw new Error('model selection is unavailable for addressed subagent sessions')
          }
          const directory = models.directoryFor(session.sessionId)
          const selection = selectionOf(directory.store.getSnapshot(), option.id)
          if (selection === undefined) {
            throw new Error('this provider\'s catalog failed to load — pick a model from a loaded group')
          }
          const result = await directory.select(selection)
          if (!result.ok) {
            if (result.error.code === 'session/writer-held') throw new Error(t('error.sessionInUse'))
            throw result.error
          }
        },
      },
    }), 'ui-model-selection: /model contribution')
  })

  // Entry 2: the composer's named model seat over the SAME directory.
  ctx.inject(['slots', 'modelDirectories'], (scope: ClientContext) => {
    const models = scope.modelDirectories
    const sessions = scope.sessions
    scope.slots.inject('conversation.input.model', () => scope.slots.register({
      name: 'conversation.input.model',
      locale: NS,
      inject: (sessionId): ModelSelectInjected => {
        const directory = models.directoryFor(sessionId)
        const available = (): boolean => sessions.subagentAddress(sessionId) === undefined
        const setAdvisorModel = async (selection: ModelSelection): Promise<void> => {
          if (!available()) {
            throw new Error('model selection is unavailable for addressed subagent sessions')
          }
          const result = await directory.updateAdvisorMode(current => ({
            enabled: current.enabled,
            model: selection,
          }))
          if (!result.ok) throw result.error
        }
        const setCollaborationMode = async (mode: CollaborationMode): Promise<void> => {
          if (!available()) {
            throw new Error('collaboration mode is unavailable for addressed subagent sessions')
          }
          const result = await directory.setCollaborationMode(mode)
          if (!result.ok) throw result.error
        }
        return {
          hooks: { available: models.availabilityFor(sessionId) },
          directory: directory.store,
          load: (refresh = false) => {
            if (!available()) return
            const load = refresh ? models.reload() : directory.load()
            load.catch(() => { /* surfaced on the store */ })
          },
          select: (selection: ModelSelection) => available()
            ? directory.select(selection)
            : Promise.resolve(undefined),
          setAdvisorModel,
          setCollaborationMode,
        }
      },
    }, ModelSelect))
  })
}

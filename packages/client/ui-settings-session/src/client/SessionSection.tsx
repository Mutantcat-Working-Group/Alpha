/** Current-session settings: feature preferences and the workspace AGENTS.md editor. */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, MarkdownText } from '@mutantcat/dsh-client-ui-primitives'
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from '@mutantcat/dsh-client-ui-slots'
import type { RemoteResult } from '@mutantcat/dsh-api-remotes/client'
import type { WorkspaceFileWriteIntent } from '@mutantcat/dsh-api-workspace-files/types'
import type { SessionId } from '@mutantcat/dsh-session/types'
import css from './SessionSection.module.css'

/** Injected reads and writes for the current session's AGENTS.md. */
export interface SessionSectionInjected {
  readAll: (sessionId: SessionId, signal: AbortSignal) => Promise<RemoteResult<import('@mutantcat/dsh-api-workspace-files/types').WorkspaceFileBytes>>
  write: (
    sessionId: SessionId,
    content: string,
    intent: WorkspaceFileWriteIntent,
    signal: AbortSignal,
  ) => Promise<RemoteResult<import('@mutantcat/dsh-api-workspace-files/types').WorkspaceFileWriteOutcome>>
}

/** Full props assembled by the Settings slot renderer. */
export type SessionSectionProps =
  PropsRuntime<'settings.section'> & PropsLocale<'settings.session'>
  & PropsRenderSlots<'settings.session.item'> & SessionSectionInjected

type Translate = SessionSectionProps['t']

/** Translate one Remote failure through the page dictionary. */
function failureText(result: { ok: false; error: { code: string; message: string } }, t: Translate): string {
  if (result.error.code === 'workspace-file/too-large') return t('tooLarge')
  if (result.error.code === 'workspace-file/not-text') return t('notText')
  return `${result.error.code}: ${result.error.message}`
}

/** Decode base64 without silently replacing invalid UTF-8. */
function decodeText(data: string): string {
  const binary = atob(data)
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

interface DocumentState {
  text: string
  saved: string
  version?: string
  exists: boolean
  loading: boolean
  saving: boolean
  error?: string | undefined
  stale: boolean
}

const INITIAL: DocumentState = { text: '', saved: '', exists: false, loading: true, saving: false, stale: false }

/** Editor state is keyed by session so switching sessions cannot leak drafts. */
function AgentDocument({ sessionId, readAll, write, t }: {
  sessionId: SessionId
  readAll: SessionSectionInjected['readAll']
  write: SessionSectionInjected['write']
  t: Translate
}) {
  const [document, setDocument] = useState<DocumentState>(INITIAL)
  const [mode, setMode] = useState<'source' | 'preview'>('preview')
  const [editing, setEditing] = useState(false)
  const [reloadId, setReloadId] = useState(0)
  const active = useRef(true)
  const lifetime = useRef(new AbortController())
  const callbacks = useRef({ readAll, write })
  callbacks.current = { readAll, write }
  const labels = useMemo(() => ({
    code: { copyLabel: t('source'), copiedLabel: t('saved') },
    footnotes: t('preview'),
  }), [t])

  useEffect(() => {
    active.current = true
    const controller = new AbortController()
    lifetime.current = controller
    setDocument(INITIAL)
    callbacks.current.readAll(sessionId, controller.signal).then((result) => {
      if (!active.current || controller.signal.aborted) return
      if (!result.ok) {
        const missing = result.error.code === 'workspace-file/not-found'
        setDocument({
          ...INITIAL, loading: false, exists: !missing,
          error: missing ? undefined : failureText(result, t),
        })
        return
      }
      let text: string
      try {
        text = decodeText(result.value.data)
      }
      catch {
        setDocument({ ...INITIAL, loading: false, exists: true, error: t('notText') })
        return
      }
      setDocument({
        text, saved: text, version: result.value.version, exists: true, loading: false, saving: false, stale: false,
      })
    }, (reason: unknown) => {
      if (!active.current || controller.signal.aborted) return
      setDocument({
        ...INITIAL, loading: false, exists: true,
        error: t('readFailed', { message: reason instanceof Error ? reason.message : String(reason) }),
      })
    })
    return () => {
      active.current = false
      controller.abort()
    }
  }, [sessionId, reloadId, t])

  const dirty = document.text !== document.saved
  const save = (): void => {
    if (document.saving || document.stale) return
    const content = document.text
    const version = document.version
    const controller = lifetime.current
    setDocument(previous => ({ ...previous, saving: true, error: undefined }))
    callbacks.current.write(sessionId, content, version === undefined
      ? { kind: 'createIfAbsent' }
      : { kind: 'replaceIfVersion', version }, controller.signal).then((result) => {
      if (!active.current || controller.signal.aborted) return
      if (!result.ok) {
        const stale = result.error.code === 'workspace-file/stale-version'
        setDocument(previous => ({
          ...previous, saving: false, exists: previous.exists || !stale,
          stale,
          error: stale ? t('stale') : t('saveFailed', { message: failureText(result, t) }),
        }))
        return
      }
      setDocument(previous => ({
        ...previous, saved: content, version: result.value.version, exists: true, saving: false, error: undefined,
      }))
    }, (reason: unknown) => {
      if (!active.current || controller.signal.aborted) return
      setDocument(previous => ({
        ...previous, saving: false,
        error: t('saveFailed', { message: reason instanceof Error ? reason.message : String(reason) }),
      }))
    })
  }

  return (
    <section className={css.fileSection} aria-label={t('agentFile')}>
      <div className={css.headingRow}>
        <h3 className={css.heading}>{t('agentFile')}</h3>
        <span className={css.fileState}>{!document.exists && !document.loading ? t('none')
          : document.saving ? t('saving') : dirty ? t('dirty')
            : document.error === undefined && !document.loading ? t('saved') : ''}</span>
      </div>
      <p className={css.hint}>{t('agentHint')}</p>
      {document.loading ? <p role="status" className={css.hint}>{t('loading')}</p> : null}
      {!document.loading && !document.exists && document.error === undefined ? (
        <div className={css.missing}>
          <p className={css.hint}>{t('missingHint')}</p>
          <Button variant="outline" size="sm" onClick={() => { setEditing(true); setMode('source') }}>{t('create')}</Button>
        </div>
      ) : null}
      {document.error !== undefined && document.error !== t('none') ? (
        <div className={css.errorRow}>
          <p role="alert" className={css.error}>{document.error}</p>
          <Button variant="outline" size="sm" disabled={document.saving} onClick={() => { setReloadId(value => value + 1) }}>{t('reload')}</Button>
        </div>
      ) : null}
      {!document.loading && (document.exists || editing) ? (
        <>
          <div className={css.toolbar}>
            <div className={css.segmented} role="group" aria-label={t('agentFile')}>
              <button type="button" aria-pressed={mode === 'preview'} onClick={() => { setMode('preview'); setEditing(false) }}>{t('preview')}</button>
              <button type="button" aria-pressed={mode === 'source'} onClick={() => { setMode('source'); setEditing(true) }}>{t('source')}</button>
            </div>
            <div className={css.actions}>
              <Button variant="ghost" size="sm" disabled={document.saving} onClick={() => { setMode('source'); setEditing(true) }}>{t('edit')}</Button>
              <Button variant="ghost" size="sm" disabled={document.saving} onClick={() => { setReloadId(value => value + 1) }}>{t('reload')}</Button>
              <Button variant="primary" size="sm" disabled={(document.exists && !dirty) || document.saving || document.stale} onClick={save}>{t('save')}</Button>
            </div>
          </div>
          {mode === 'source' || editing ? (
            <textarea
              className={css.editor}
              aria-label={t('source')}
              value={document.text}
              spellCheck={false}
              readOnly={document.stale}
              onChange={(event): void => {
                const text = event.currentTarget.value
                setDocument(previous => ({ ...previous, text }))
              }}
            />
          ) : document.text === '' ? <p className={css.hint}>{t('empty')}</p> : (
            <div className={css.preview}><MarkdownText text={document.text} labels={labels} /></div>
          )}
        </>
      ) : null}
    </section>
  )
}

/** Render the current-session page and its feature-owned preference rows. */
export function SessionSection({ t, useSessions, renderSlot, readAll, write }: SessionSectionProps) {
  const sessionId = useSessions((state) => {
    for (const id of state.ids) {
      const session = state.byId[id]
      if (session !== undefined && (session.retainedBy.mainView ?? 0) > 0) return id
    }
    return undefined
  })
  return (
    <div className={css.section}>
      <h2 className={css.heading}>{t('preferences')}</h2>
      {renderSlot('settings.session.item', {})}
      {sessionId === undefined ? null : <AgentDocument key={sessionId} sessionId={sessionId} readAll={readAll} write={write} t={t} />}
    </div>
  )
}

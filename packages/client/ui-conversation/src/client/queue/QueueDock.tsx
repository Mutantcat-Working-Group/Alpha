import type { Context } from '@mutantcat/cordis'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { FileAttachmentRef, ImageAttachmentRef } from '@mutantcat/dsh-attachment'
import type { PropsLocale, PropsRuntime } from '@mutantcat/dsh-client-ui-slots'
import type { SessionId } from '@mutantcat/dsh-session/types'
import {
  IconChevronDownOutline14, IconChevronUpOutline14,
  FileTypeIcon, fileSizeText, IconEditOutline16, IconQueueOutline14, IconSendOutline14,
  IconTrashOutline16, projectUserText, Tooltip, EditorDialog,
} from '@mutantcat/dsh-client-ui-primitives'
import type { InboxState } from '@mutantcat/dsh-agent/types'
import type { QueueAction } from '@mutantcat/dsh-api-session-controller/types'
import type { MessageId } from '@mutantcat/dsh-llm/brand'
import { NS } from '../locales.ts'
import css from './QueueDock.module.css'

const EMPTY_QUEUE = [] as const
const QUEUE_PREVIEW_CHARS = 200

function previewOf(content: InboxState['next-turn'][number]['content']): string {
  const flat = content
    .filter(block => block.type !== 'image' && block.type !== 'file')
    .map(block => (block.type === 'text' ? block.text : `[${block.type}]`))
    .join(' ').replace(/\s+/g, ' ').trim()
  const chars = Array.from(flat)
  return chars.length > QUEUE_PREVIEW_CHARS ? `${chars.slice(0, QUEUE_PREVIEW_CHARS).join('')}…` : flat
}

function textOf(content: InboxState['next-turn'][number]['content']): string {
  return content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
}

/** Queue operations injected by the session-scoped registration. */
export interface QueueDockInjected {
  updateQueue: (itemId: MessageId, action: QueueAction) => Promise<void>
  notify: (level: 'info' | 'error', text: string) => void
  /** Resolve one durable queued image into a session-scoped browser URL. */
  loadImage: (attachment: ImageAttachmentRef) => Promise<string>
}

/**
 * Durable references carried by one queued row. Inbox projections are wire data
 * despite their typed face, so an image block without a reference is skipped
 * rather than trusted.
 * @param content - the row's wire content blocks.
 * @returns the row's durable image references in block order.
 */
function queueAttachments(content: InboxState['next-turn'][number]['content']): Array<
  | { readonly type: 'image'; readonly attachment: ImageAttachmentRef }
  | { readonly type: 'file'; readonly attachment: FileAttachmentRef }
> {
  const attachments: Array<
    | { readonly type: 'image'; readonly attachment: ImageAttachmentRef }
    | { readonly type: 'file'; readonly attachment: FileAttachmentRef }
  > = []
  for (const block of content) {
    if (block.type === 'image') {
      const { attachment } = block as { attachment?: ImageAttachmentRef }
      if (attachment !== undefined) attachments.push({ type: 'image', attachment })
    }
    if (block.type === 'file') {
      const { attachment } = block as { attachment?: FileAttachmentRef }
      if (attachment !== undefined) attachments.push({ type: 'file', attachment })
    }
  }
  return attachments
}

/** Compact file identity used beside queue thumbnails. */
function QueueFile({ attachment, label }: { attachment: FileAttachmentRef; label: string }) {
  return (
    <span className={css.file} aria-label={label} title={attachment.name}>
      <span className={css.fileIcon} aria-hidden><FileTypeIcon path={attachment.name} size={16} /></span>
      <span className={css.fileName}>{attachment.name}</span>
      <span className={css.fileSize}>{fileSizeText(attachment.bytes)}</span>
    </span>
  )
}

/** One durable queued image as a fixed-size thumbnail; a load failure keeps the empty placeholder. */
function QueueThumb({ attachment, loadImage, label }: {
  attachment: ImageAttachmentRef
  loadImage: QueueDockInjected['loadImage']
  label: string
}) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    loadImage(attachment).then(
      (resolved) => { if (alive) setUrl(resolved) },
      () => { /* placeholder retained; the durable transcript surfaces read errors */ },
    )
    return () => { alive = false }
  }, [attachment, loadImage])
  return url === null
    ? <span className={css.thumb} aria-hidden />
    : <img className={css.thumb} src={url} alt={label} />
}

/** Durable attachments retained by the message being edited. */
function QueueEditAttachments({ attachments, loadImage, t }: {
  attachments: ReturnType<typeof queueAttachments>
  loadImage: QueueDockInjected['loadImage']
  t: QueueDockProps['t']
}) {
  if (attachments.length === 0) return null
  return (
    <div className={css.editAttachments}>
      <span className={css.attachmentLabel}>{t('queue.attachments')}</span>
      <div className={css.attachments}>
        <QueueAttachmentItems attachments={attachments} loadImage={loadImage} t={t} />
      </div>
    </div>
  )
}

/** Durable attachment items placed in a row or editor-owned container. */
function QueueAttachmentItems({ attachments, loadImage, t }: {
  attachments: ReturnType<typeof queueAttachments>
  loadImage: QueueDockInjected['loadImage']
  t: QueueDockProps['t']
}) {
  return (
    <>
      {attachments.map((item, index) => item.type === 'image'
        ? (
          <QueueThumb
            key={`${item.attachment.attachmentId}:${index}`}
            attachment={item.attachment}
            loadImage={loadImage}
            label={t('queue.image')}
          />
        )
        : (
          <QueueFile
            key={`${item.attachment.attachmentId}:${item.attachment.name}:${index}`}
            attachment={item.attachment}
            label={t('queue.file', { name: item.attachment.name })}
          />
        ))}
    </>
  )
}

/** Full props of a dock entry: InputZone owner share + session standard kit + global seat + the locale seat. */
export type QueueDockProps = PropsRuntime<'conversation.input.dock'> & QueueDockInjected & PropsLocale<'conversation'>

/**
 * Queue strip: one item renders directly; multiple items default to a
 * collapsible count header; an empty queue renders nothing. Local submissions
 * show sending status and disabled actions until their Host queue rows arrive.
 */
export function QueueDock({
  useSession, useProjection, updateQueue, notify, loadImage, t,
}: QueueDockProps) {
  const inbox = useProjection('inbox') as unknown as InboxState | undefined
  const queue = inbox?.['next-turn'] ?? EMPTY_QUEUE
  const pendingSubmissions = useSession(s => s.pendingSubmissions)
  const pendingQueue = useMemo(() => {
    const admitted = new Set(queue.flatMap(({ source }) => (
      source.kind === 'user' && 'rpcId' in source ? [source.rpcId] : []
    )))
    return pendingSubmissions.filter(submission => (
      submission.placement === 'queued' && !admitted.has(submission.requestId)
    ))
  }, [pendingSubmissions, queue])
  const rowCount = queue.length + pendingQueue.length
  const running = useSession(s => s.running)
  const paused = useSession(s => s.paused)
  const steerAvailable = running || paused
  const queueMutable = useSession(s => s.subagent === null || s.subagent.address.mode === 'continuable')
  const editVersion = useRef(0)
  const [editing, setEditing] = useState<{
    id: MessageId
    text: string
    attachments: ReturnType<typeof queueAttachments>
  } | null>(null)
  const [busy, setBusy] = useState<MessageId | null>(null)
  const busyRef = useRef<MessageId | null>(null)
  const editInvalidated = useRef(false)
  const [collapsed, setCollapsed] = useState(true)
  const listId = useId()
  const cancelEdit = useCallback((): void => {
    editVersion.current += 1
    editInvalidated.current = false
    setEditing(null)
  }, [])
  const changeEdit = useCallback((text: string): void => {
    setEditing(current => current === null ? null : { ...current, text })
  }, [])

  useEffect(() => {
    if (rowCount === 0 && !collapsed) setCollapsed(true)
    if (editing === null || (queueMutable && queue.some(row => row.id === editing.id))) return
    // A consumed, steered, or removed row owns its original message. Discard the
    // unfinished draft instead of appending a duplicate after it was sent.
    editVersion.current += 1
    editInvalidated.current = true
    setEditing(null)
  }, [collapsed, editing, queue, queueMutable, rowCount])

  if (rowCount === 0) return null

  const interactionActive = queueMutable && (editing !== null || busy !== null)
  const expanded = !collapsed || interactionActive
  const listVisible = rowCount === 1 || expanded

  const applyAction = async (
    itemId: MessageId,
    action: QueueAction,
    failure: string,
  ): Promise<void> => {
    if (busyRef.current !== null) return
    busyRef.current = itemId
    setBusy(itemId)
    try {
      await updateQueue(itemId, action)
    } catch {
      notify('error', failure)
    } finally {
      busyRef.current = null
      setBusy(current => current === itemId ? null : current)
    }
  }

  const saveEdit = async (): Promise<void> => {
    if (editing === null || editing.text.trim() === '' || busyRef.current !== null) return
    const submitted = editing
    const version = editVersion.current
    busyRef.current = submitted.id
    setBusy(submitted.id)
    try {
      await updateQueue(submitted.id, { kind: 'edit', content: [{ type: 'text', text: submitted.text }] })
      setEditing((current) => {
        if (current === null || current.id !== submitted.id || version !== editVersion.current) return current
        // Keep typing done while the save was in flight.
        return current.text === submitted.text ? null : current
      })
    } catch {
      // The failure can arrive before the projection that retires the row. Once
      // invalidated, neither outcome belongs to the current editor.
      if (!editInvalidated.current) notify('error', t('queue.editFailed'))
    } finally {
      busyRef.current = null
      setBusy(current => current === submitted.id ? null : current)
    }
  }

  return (
    <div className={css.dock} data-queue-dock="">
      <div className={css.panel}>
        {rowCount > 1 && (
          <button
            type="button"
            className={css.header}
            aria-controls={listId}
            aria-expanded={expanded}
            disabled={interactionActive}
            onClick={() => { setCollapsed(value => !value) }}
          >
            <span className={css.lead} aria-hidden><IconQueueOutline14 /></span>
            <span className={css.count}>{t('queue.count', { n: rowCount })}</span>
            {!listVisible && pendingQueue.length > 0 && (
              <span className={css.status} role="status">{t('queue.sending')}</span>
            )}
            <span className={css.chevron} aria-hidden>
              {expanded ? <IconChevronDownOutline14 /> : <IconChevronUpOutline14 />}
            </span>
          </button>
        )}
        <ul id={listId} className={css.list} hidden={!listVisible}>
          {listVisible && queue.map((row, index) => {
            const attachments = queueAttachments(row.content)
            const text = textOf(row.content)
            // Queue rows render ahead of the pending echoes, so row zero is the
            // first message the next turn will claim.
            const first = index === 0
            return (
              <li key={row.id} className={css.row}>
                {/* Single-item strip has no count header, so the row itself carries the queue glyph. */}
                {rowCount === 1 && <span className={css.lead} aria-hidden><IconQueueOutline14 /></span>}
                {attachments.length > 0 && (
                  <span className={css.attachments}>
                    <QueueAttachmentItems attachments={attachments} loadImage={loadImage} t={t} />
                  </span>
                )}
                <span className={css.preview}>{projectUserText(previewOf(row.content), [])}</span>
                {queueMutable && <div className={css.actions}>
                  <Tooltip label={t('queue.edit')} side="bottom" delayMs={500}>
                    <button
                      type="button"
                      className={css.action}
                      aria-label={t('queue.edit')}
                      disabled={busy !== null}
                      onClick={() => {
                        editVersion.current += 1
                        editInvalidated.current = false
                        setEditing({ id: row.id, text, attachments })
                      }}
                    >
                      <IconEditOutline16 size={14} />
                    </button>
                  </Tooltip>
                  <Tooltip label={t('queue.remove')} side="bottom" delayMs={500}>
                    <button
                      type="button"
                      className={css.action}
                      aria-label={t('queue.remove')}
                      disabled={busy !== null}
                      onClick={() => {
                        void applyAction(
                          row.id,
                          { kind: 'remove' },
                          t('queue.removeFailed'),
                        )
                      }}
                    >
                      <IconTrashOutline16 size={14} />
                    </button>
                  </Tooltip>
                  <Tooltip label={t('queue.raise')} side="bottom" delayMs={500} disabled={first}>
                    <button
                      type="button"
                      className={css.action}
                      aria-label={t('queue.raise')}
                      // Disabled buttons fire no hover events, so the
                      // boundary hint stays a native title.
                      title={first ? t('queue.raise.first') : undefined}
                      disabled={busy !== null || first}
                      onClick={() => {
                        void applyAction(
                          row.id,
                          { kind: 'raise' },
                          t('queue.raiseFailed'),
                        )
                      }}
                    >
                      <IconChevronUpOutline14 />
                    </button>
                  </Tooltip>
                  <Tooltip label={t('queue.steer')} side="bottom" delayMs={500} disabled={!steerAvailable}>
                    <button
                      type="button"
                      className={css.action}
                      aria-label={t('queue.steer')}
                      title={steerAvailable ? undefined : t('queue.steer.unavailable')}
                      disabled={busy !== null || !steerAvailable}
                      onClick={() => {
                        void applyAction(
                          row.id,
                          { kind: 'steer' },
                          t('queue.steerFailed'),
                        )
                      }}
                    >
                      <IconSendOutline14 />
                    </button>
                  </Tooltip>
                </div>}
              </li>
            )
          })}
          {listVisible && pendingQueue.map((submission) => {
            return (
              <li key={submission.requestId} className={`${css.row} ${css.pendingRow}`} data-submission-echo="">
                {rowCount === 1 && <span className={css.lead} aria-hidden><IconQueueOutline14 /></span>}
                {submission.attachments.length > 0 && (
                  <span className={css.attachments}>
                    {submission.attachments.map((attachment, index) => attachment.type === 'image'
                      ? (
                        <img
                          key={`${attachment.value.previewUrl}:${index}`}
                          className={css.thumb}
                          src={attachment.value.previewUrl}
                          alt={t('queue.image')}
                        />
                      )
                      : (
                        <QueueFile
                          key={`${attachment.value.attachmentId}:${attachment.value.name}:${index}`}
                          attachment={attachment.value}
                          label={t('queue.file', { name: attachment.value.name })}
                        />
                      ))}
                  </span>
                )}
                <span className={css.preview}>{projectUserText(submission.text, [])}</span>
                <span className={css.status} role="status">{t('queue.sending')}</span>
                {queueMutable && <div className={css.actions}>
                  <button
                    type="button"
                    className={css.action}
                    aria-label={t('queue.edit')}
                    title={t('queue.sending')}
                    disabled
                  >
                    <IconEditOutline16 size={14} />
                  </button>
                  <button
                    type="button"
                    className={css.action}
                    aria-label={t('queue.remove')}
                    title={t('queue.sending')}
                    disabled
                  >
                    <IconTrashOutline16 size={14} />
                  </button>
                  <button
                    type="button"
                    className={css.action}
                    aria-label={t('queue.raise')}
                    title={t('queue.sending')}
                    disabled
                  >
                    <IconChevronUpOutline14 />
                  </button>
                  <button
                    type="button"
                    className={css.action}
                    aria-label={t('queue.steer')}
                    title={t('queue.sending')}
                    disabled
                  >
                    <IconSendOutline14 />
                  </button>
                </div>}
              </li>
            )
          })}
        </ul>
      </div>
      {editing !== null && (
        <EditorDialog
          open
          title={t('queue.edit')}
          closeLabel={t('queue.closeEdit')}
          cancelLabel={t('queue.cancelEdit')}
          saveLabel={t('queue.save')}
          editorLabel={t('queue.edit')}
          value={editing.text}
          className={css.editDialog}
          saveDisabled={busy !== null || editing.text.trim() === ''}
          cancelDisabled={busy !== null}
          onChange={changeEdit}
          onClose={() => { if (busyRef.current === null) cancelEdit() }}
          onSave={() => { void saveEdit() }}
        >
          <QueueEditAttachments attachments={editing.attachments} loadImage={loadImage} t={t} />
        </EditorDialog>
      )}
    </div>
  )
}

/** Registers queue actions backed by the session-scoped conversation service. */
export const queueDockEntry = {
  name: 'conversation-queue-dock',
  inject: ['slots', 'conversation', 'sessions', 'uiConversation'],
  apply(ctx: Context): void {
    ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
      name: 'conversation.input.dock',
      id: 'queue',
      order: 20,
      locale: NS,
      inject: (sessionId: SessionId): QueueDockInjected => {
        const actx = ctx.sessions.scope(sessionId)
        if (actx === undefined) throw new Error(`queue dock: session "${sessionId}" resolved no scope`)
        const conversation = actx.get('conversation')
        if (conversation === undefined) throw new Error('queue dock: conversation service unavailable')
        return {
          updateQueue: (itemId, action) => conversation.updateQueue(itemId, action),
          notify: (level, text) => { conversation.input.for(actx).notify(level, text) },
          loadImage: attachment => ctx.uiConversation.imageUrl(sessionId, attachment),
        }
      },
    }, QueueDock))
  },
}

/**
 * GoalBar: the goal indicator docked above the message composer (input dock
 * strip). A present goal shows a goal glyph, a phase label, the truncated
 * objective, and icon actions — resume when active-disarmed, paused, or
 * blocked, edit through a full-size dialog, and clear. Goal creation
 * lives on the `/goal` command, not here: loading (undefined), no goal (null),
 * and complete goals render nothing. Durable state arrives as the projected
 * whole snapshot; process-local activation arrives through the injected
 * activation hook.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { GoalActivation, GoalSnapshot } from '@mutantcat/dsh-goal/client'
import {
  Button, IconEditOutline16, IconGoalOutline16, IconPauseOutline16,
  IconPlayOutline16, IconTrashOutline16, Modal, Tooltip,
} from '@mutantcat/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, TranslateNS } from '@mutantcat/dsh-client-ui-slots'
import type { GoalActionResult, GoalBarActions, GoalBarInjected, GoalTransportFailure } from './slots.ts'
import type { GoalKey } from './locales.ts'
import css from './GoalBar.module.css'

export interface GoalBarProps extends GoalBarActions {
  /** Current goal snapshot; undefined = capability absent or loading, null = no goal set. */
  goal: GoalSnapshot | null | undefined
  /** Process-local continuation activation; absent while the live read is pending. */
  activation?: GoalActivation
}

/** Strip label keys per visible phase; complete goals render nothing. */
const PHASE_LABELS = {
  active: 'phase.active',
  paused: 'phase.paused',
  blocked: 'phase.blocked',
} as const satisfies Record<string, GoalKey>

/** Strip label for an active goal using its process-local activation. */
function activeLabel(activation: GoalActivation | undefined, t: TranslateNS<'goal'>): string {
  if (activation === 'disarmed') return t('phase.active.disarmed')
  return t(PHASE_LABELS.active)
}

/**
 * Full-size objective editor. Enter inserts a newline; Ctrl/Cmd+Enter saves
 * and Escape cancels.
 * @param props.value - current draft.
 * @param props.label - localized accessible name.
 * @param props.onChange - receives the edited objective.
 * @param props.onSave - called for Ctrl/Cmd+Enter.
 * @param props.onCancel - called for Escape.
 * @returns the objective textarea.
 */
function ObjectiveEditor({ value, label, onChange, onSave, onCancel }: {
  value: string
  label: string
  onChange: (value: string) => void
  onSave: () => void
  onCancel: () => void
}) {
  return (
    <textarea
      autoFocus
      rows={8}
      className={css.editor}
      aria-label={label}
      value={value}
      onChange={(event) => { onChange(event.currentTarget.value) }}
      onKeyDown={(event) => {
        // Some WebViews report IME composition only through the legacy keyCode signal.
        const composing = event.nativeEvent.isComposing
          || Reflect.get(event.nativeEvent, 'keyCode') === 229
        if (composing) return
        if (event.key === 'Escape') {
          event.preventDefault()
          onCancel()
          return
        }
        if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.shiftKey) return
        event.preventDefault()
        onSave()
      }}
    />
  )
}

export function GoalBar({ goal, activation, onEdit, onPause, onResume, onClear, t }: GoalBarProps & PropsLocale<'goal'>) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [clearedGoalId, setClearedGoalId] = useState<GoalSnapshot['id'] | null>(null)
  const pendingRef = useRef(false)
  const mutationVersion = useRef(0)

  // A new goal identity (cleared/completed/replaced externally) invalidates the local edit
  // state: without the reset a surviving draft's Enter would write over the NEW goal.
  const goalId = goal?.id
  useEffect(() => {
    mutationVersion.current += 1
    setEditing(false)
    setActionError(null)
    setClearedGoalId(null)
  }, [goalId])

  // React state disables the controls on the next render; the ref closes the
  // same-render window so rapid clicks cannot submit the same CAS twice.
  const runAction = useCallback(async (action: () => Promise<GoalActionResult>): Promise<GoalActionResult | undefined> => {
    if (pendingRef.current) return undefined
    const version = mutationVersion.current
    pendingRef.current = true
    setPending(true)
    setActionError(null)
    let result: GoalActionResult
    try {
      result = await action()
    } catch (error: unknown) {
      result = {
        ok: false,
        error: {
          code: 'goal/action-failed',
          message: error instanceof Error ? error.message : String(error),
        },
      } satisfies GoalTransportFailure
    }
    pendingRef.current = false
    setPending(false)
    if (version !== mutationVersion.current) return undefined
    if (!result.ok) setActionError(`${result.error.message} (${result.error.code})`)
    return result
  }, [])

  const handleEdit = useCallback(async () => {
    const trimmed = draft.trim()
    if (trimmed === '') return
    const result = await runAction(() => onEdit(trimmed))
    if (result?.ok) setEditing(false)
  }, [draft, onEdit, runAction])

  const handleClear = useCallback(async (clearedId: GoalSnapshot['id']) => {
    const result = await runAction(onClear)
    if (result?.ok) setClearedGoalId(clearedId)
  }, [onClear, runAction])

  // Loading, absent, and complete goals have no strip at all.
  if (goal === undefined || goal === null || goal.phase === 'complete' || goal.id === clearedGoalId) return null

  const title = goal.phase === 'blocked' ? goal.blockedReason?.message : undefined
  const label = goal.phase === 'active' ? activeLabel(activation, t) : t(PHASE_LABELS[goal.phase])
  const showResume = goal.phase !== 'active' || activation === 'disarmed'
  return (
    <div className={css.dock} data-goal-bar>
      <div className={css.bar} title={title}>
        <span className={css.goalGlyph}><IconGoalOutline16 size={14} /></span>
        <span className={css.label}>{label}</span>
        <span className={css.objective}>{goal.objective}</span>
        {!editing && actionError !== null && <span className={css.error} role="alert">{actionError}</span>}
        <div className={css.actions}>
          {goal.phase === 'active' && activation === 'armed' && (
            <Tooltip label={t('action.pause')} side="bottom" delayMs={500}>
              <button type="button" className={css.iconBtn} disabled={pending} onClick={() => { void runAction(onPause) }} aria-label={t('action.pause')}>
                <IconPauseOutline16 size={14} />
              </button>
            </Tooltip>
          )}
          {showResume && (
            <Tooltip label={t('action.resume')} side="bottom" delayMs={500}>
              <button type="button" className={css.iconBtn} disabled={pending} onClick={() => { void runAction(onResume) }} aria-label={t('action.resume')}>
                <IconPlayOutline16 size={14} />
              </button>
            </Tooltip>
          )}
          <Tooltip label={t('action.edit')} side="bottom" delayMs={500}>
            <button
              type="button"
              className={css.iconBtn}
              disabled={pending}
              onClick={() => { setDraft(goal.objective); setEditing(true) }}
              aria-label={t('action.edit')}
            >
              <IconEditOutline16 size={14} />
            </button>
          </Tooltip>
          <Tooltip label={t('action.clear')} side="bottom" delayMs={500}>
            <button type="button" className={css.iconBtn} disabled={pending} onClick={() => { void handleClear(goal.id) }} aria-label={t('action.clear')}>
              <IconTrashOutline16 size={14} />
            </button>
          </Tooltip>
        </div>
      </div>
      {editing && (
        <Modal
          open
          title={t('action.edit')}
          closeLabel={t('action.closeEdit')}
          className={css.editDialog}
          onClose={() => { if (!pendingRef.current) setEditing(false) }}
          footer={(
            <>
              <Button
                variant="ghost"
                disabled={pending}
                onClick={() => { setEditing(false) }}
              >
                {t('action.cancel')}
              </Button>
              <Button
                variant="primary"
                disabled={pending || draft.trim() === ''}
                onClick={() => { void handleEdit() }}
              >
                {t('action.save')}
              </Button>
            </>
          )}
        >
          <ObjectiveEditor
            value={draft}
            label={t('objective.aria')}
            onChange={setDraft}
            onSave={() => { void handleEdit() }}
            onCancel={() => { if (!pendingRef.current) setEditing(false) }}
          />
          {actionError !== null && <div className={css.editError} role="alert">{actionError}</div>}
        </Modal>
      )}
    </div>
  )
}

/** Full props of the dock entry: InputZone owner share + injected verbs/activation hook + the locale seat. */
export type GoalDockProps =
  import('@mutantcat/dsh-client-ui-slots').PropsRuntime<'conversation.input.dock'>
  & InjectFace<GoalBarInjected>
  & PropsLocale<'goal'>

/** Dock adapter: overlays process-local activation on the durable goal projection. */
export function GoalDock({
  useProjection, useGoalActivation, onEdit, onPause, onResume, onClear, t,
}: GoalDockProps) {
  const projection = useProjection('goal')
  const goal = projection === undefined || projection === null ? projection : projection.goal
  const goalId = goal?.id
  const revision = goal?.revision
  const activation = useGoalActivation(next => (
    next.id === goalId && next.revision === revision ? next.activation : undefined
  ))

  return (
    <GoalBar
      goal={goal}
      {...activation === undefined ? {} : { activation }}
      onEdit={onEdit}
      onPause={onPause}
      onResume={onResume}
      onClear={onClear}
      t={t}
    />
  )
}

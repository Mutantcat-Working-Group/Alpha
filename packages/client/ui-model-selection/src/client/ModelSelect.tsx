/**
 * ModelSelect: the composer's named model seat (`conversation.input.model`).
 * Two-level selection per figma 496:26454's MenuDropdown: the root menu is
 * the Model / Effort row pair (label + current value + a right chevron),
 * each drilling into its own list — the provider-grouped model list over
 * the shared directory, and the effort levels. The trigger (313:14108's
 * ToggleButton) shows both: model name + effort in the caption tone.
 * While open, ↑/↓ move focus across the rows of the shown pane (wrapping; a
 * step taken while the trigger still holds focus enters at the near end), Tab
 * settles like Enter, and Escape and Shift+Tab leave a drilled pane first and
 * otherwise close back to the trigger. A drilled pane hands focus to the row
 * of the value in use, and returning to the root pane hands it back to the
 * cell that opened it. Data and submission ride the SAME per-session
 * ModelDirectory as the /model popup; exact-model reasoning metadata and the
 * selected effort come from the Host rather than a client-owned vocabulary. A
 * selection response affects the menu only while its open round and request
 * remain current. A rejected selection announces through the shared transient
 * Toast anchored to the composer card; the in-menu strip with Retry remains
 * the catalog-load surface.
 */
import {
  useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type CSSProperties, type KeyboardEvent, type FocusEvent,
} from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import type { ModelReasoningEffort, ModelSelection } from '@mutantcat/dsh-api-remotes/client'
import {
  IconCheckOutline16, IconChevronDownOutline14, IconChevronRightOutline14,
  IconDataOutline16, IconWarningOutline16, Switch, Toast, Tooltip,
} from '@mutantcat/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, TranslateNS } from '@mutantcat/dsh-client-ui-slots'
import { remoteErrorOf } from '@mutantcat/dsh-typert-protocol'
import type { ModelSelectInjected, ModelSelectSeat } from './slots.ts'
import type { ModelDirectoryState } from './directory.ts'
import type { CollaborationMode } from '@mutantcat/dsh-collaboration-mode/types'
import css from './ModelSelect.module.css'

/** Which pane the dropdown shows: the two-row root or one drilled-in list. */
type Pane = 'root' | 'model' | 'effort'

/** One dynamic effort row; undefined means preserve the provider default. */
interface EffortChoice {
  key: string
  effort: string | undefined
  label: string
}

/** Advertised input capabilities for one exact model route. */
function modelCapabilityLabel(
  model: ModelDirectoryState['groups'][number]['models'][number],
  t: TranslateNS<'model'>,
): string {
  if (model.inputModalities === undefined) return ''
  return model.inputModalities.includes('image')
    ? ` · ${t('capability.vision')}`
    : ` · ${t('capability.textOnly')}`
}

/** Unplaced portal card: hidden but laid out at a fixed origin so offsetWidth/offsetHeight are real (Menu primitive's measure pass). */
const MEASURE_STYLE: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }

/**
 * Render the composer model seat.
 * @param props - owner share (locked) + injected face (shared directory
 * store/verbs) + the standard locale seat.
 * @returns the trigger and, while open, the two-level menu.
 */
export function ModelSelect(
  {
    locked, useAvailable, directory, load, select, setAdvisorModel, setCollaborationMode, t,
  }:
  InjectFace<ModelSelectInjected> & { locked: boolean } & PropsLocale<'model'>,
) {
  const available = useAvailable(value => value)
  const state = useSyncExternalStore(
    fn => directory.subscribe(fn),
    () => directory.getSnapshot(),
  )
  const advisor = state.advisor
  const advisorMode = advisor.enabled && state.advisorAvailable
  const advisorModel = advisor.model ?? null
  const [open, setOpen] = useState(false)
  const [pane, setPane] = useState<Pane>('root')
  const [seat, setSeat] = useState<ModelSelectSeat>('executor')
  useEffect(() => {
    if (!advisorMode) setSeat('executor')
  }, [advisorMode])
  // The in-menu error strip serves catalog loads (its Retry re-runs the
  // load); a rejected SELECTION announces through the transient toast
  // instead, so the strip renders only while the latest failure-capable
  // action was a load.
  const lastActionRef = useRef<'load' | 'select'>('load')
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null)
  const toastSeq = useRef(0)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const advisorTriggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [menuPos, setMenuPos] = useState<CSSProperties | null>(null)
  const id = useId()
  const menuGeneration = useRef(0)

  const choices = useMemo(() => state.groups.flatMap(group =>
    group.models.map(model => ({
      group,
      model,
      selection: {
        provider: group.id,
        model: model.id,
        ...model.reasoning?.defaultEffort === undefined
          ? {}
          : { reasoningEffort: model.reasoning.defaultEffort },
      } satisfies ModelSelection,
    }))), [state.groups])
  const advisorSelection = advisorMode ? advisorModel : null
  const selectedIndex = state.current === null
    ? -1
    : choices.findIndex(c => c.selection.provider === state.current?.provider && c.selection.model === state.current.model)
  const currentChoice = choices[selectedIndex]
  const advisorIndex = advisorSelection === null
    ? -1
    : choices.findIndex(c => c.selection.provider === advisorSelection.provider && c.selection.model === advisorSelection.model)
  const advisorChoice = choices[advisorIndex]
  const reasoning = currentChoice?.model.reasoning
  const effectiveEffort = state.current?.reasoningEffort ?? reasoning?.defaultEffort
  const effortLabel = reasoning === undefined
    ? undefined
    : effectiveEffort === undefined
      ? t('effort.providerDefault')
      : reasoning.efforts.find(level => level.id === effectiveEffort)?.name ?? effectiveEffort
  const effortChoices = useMemo<readonly EffortChoice[]>(() => reasoning === undefined
    ? []
    : [
      ...reasoning.defaultEffort === undefined
        ? [{ key: 'provider-default', effort: undefined, label: t('effort.providerDefault') }]
        : [],
      ...reasoning.efforts.map((effort: ModelReasoningEffort) => ({
        key: `effort:${effort.id}`,
        effort: effort.id,
        label: effort.name,
      })),
    ], [reasoning, t])
  const advisorReasoning = advisorChoice?.model.reasoning
  const advisorEffectiveEffort = advisorSelection?.reasoningEffort ?? advisorReasoning?.defaultEffort
  const advisorEffortLabel = advisorReasoning === undefined
    ? undefined
    : advisorEffectiveEffort === undefined
      ? t('effort.providerDefault')
      : advisorReasoning.efforts.find(level => level.id === advisorEffectiveEffort)?.name ?? advisorEffectiveEffort
  const advisorEffortChoices = useMemo<readonly EffortChoice[]>(() => advisorReasoning === undefined
    ? []
    : [
      ...advisorReasoning.defaultEffort === undefined
        ? [{ key: 'advisor-provider-default', effort: undefined, label: t('effort.providerDefault') }]
        : [],
      ...advisorReasoning.efforts.map((effort: ModelReasoningEffort) => ({
        key: `advisor-effort:${effort.id}`,
        effort: effort.id,
        label: effort.name,
      })),
    ], [advisorReasoning, t])
  const busy = state.status === 'selecting'
  const collaborationPending = state.collaborationPending
  const collaborationVisible = state.teamAvailable || state.swarmAvailable

  const reload = (): void => {
    lastActionRef.current = 'load'
    load()
  }

  const refresh = (): void => {
    lastActionRef.current = 'load'
    load(true)
  }

  // A pane switch unmounts the row that had focus, which drops focus onto the
  // page body — outside the card's subtree, where its key handling no longer
  // sees a keystroke. Every switch therefore names where the keyboard lands:
  // drilling on the pane's current value, coming back on the cell that opened
  // the pane left.
  const paneFocus = useRef<'drill' | 'model' | 'effort' | null>(null)
  const menuItems = (): HTMLButtonElement[] => Array.from(
    menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled]), [role="switch"]:not([disabled])') ?? [],
  )
  useEffect(() => {
    const intent = paneFocus.current
    paneFocus.current = null
    if (!open || intent === null) return
    if (intent === 'drill') {
      // The checked row is the value in use; a pane without one opens on its
      // first row.
      const checked = menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]:not([disabled])')
      const target = checked ?? menuItems()[0]
      // Rows a selection in flight disabled cannot take the keyboard; the
      // trigger does, so the card's keys still reach the menu.
      ;(target ?? (seat === 'advisor' ? advisorTriggerRef.current : triggerRef.current))?.focus()
      return
    }
    const cell = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])')[intent === 'effort' ? 1 : 0]
    ;(cell !== undefined && !cell.disabled
      ? cell
      : seat === 'advisor' ? advisorTriggerRef.current : triggerRef.current)?.focus()
  }, [open, pane, seat])

  // Portaled placement (the Menu primitive's portal rules: fixed from the
  // anchor rect, measured before paint, clamped inside the viewport): above
  // the trigger, right edges aligned. Depends on pane and directory state
  // because pane switches and async catalog loads resize the card.
  /* jscpd:ignore-start -- deliberate mirror of ui-primitives useAnchoredPosition:
     that hook only places from the anchor's LEFT edge, while this card aligns
     right edges (x = rect.right - width), so the measure-and-clamp plumbing repeats. */
  useLayoutEffect(() => {
    if (!open) { setMenuPos(null); return }
    let lastPlaced: { left: number; top: number } | null = null
    const place = (): void => {
      /* v8 ignore next 2 -- the trigger ref is attached whenever the menu is open. */
      const rect = (seat === 'advisor' ? advisorTriggerRef.current : triggerRef.current)?.getBoundingClientRect()
      if (rect === undefined) return
      const MARGIN = 12
      const lw = menuRef.current?.offsetWidth ?? 0
      const lh = menuRef.current?.offsetHeight ?? 0
      let x = rect.right - lw
      let y = rect.top - 8 - lh
      if (lw > 0) x = Math.min(Math.max(x, MARGIN), window.innerWidth - lw - MARGIN)
      if (lh > 0) y = Math.min(Math.max(y, MARGIN), window.innerHeight - lh - MARGIN)
      if (lastPlaced?.left === x && lastPlaced.top === y) return
      lastPlaced = { left: x, top: y }
      setMenuPos({ left: x, top: y })
    }
    // First run measures the hidden pre-render (same commit as `open`), so
    // the card lands placed before anything paints.
    place()
    window.addEventListener('scroll', place, true)
    window.addEventListener('resize', place)
    // A sticky composer can move while the transcript grows without either
    // event. WebKit's fixed menu then stays behind the trigger; re-measuring
    // each frame keeps the card with the button while CSS `position-area`
    // remains unavailable on older desktop WebViews.
    let frame: number | undefined
    let lastRect = (seat === 'advisor' ? advisorTriggerRef.current : triggerRef.current)?.getBoundingClientRect()
    const trackTrigger = (): void => {
      const trigger = seat === 'advisor' ? advisorTriggerRef.current : triggerRef.current
      const next = trigger?.getBoundingClientRect()
      if (next === undefined) return
      if (lastRect === undefined
        || next.left !== lastRect.left || next.top !== lastRect.top
        || next.width !== lastRect.width || next.height !== lastRect.height) {
        lastRect = next
        place()
      }
      if (typeof requestAnimationFrame === 'function') {
        frame = requestAnimationFrame(trackTrigger)
      }
    }
    if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(trackTrigger)
    return () => {
      if (frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      window.removeEventListener('scroll', place, true)
      window.removeEventListener('resize', place)
    }
  }, [open, pane, seat, state])
  /* jscpd:ignore-end */

  if (!available) return null

  const show = (): void => {
    menuGeneration.current += 1
    setSeat('executor')
    setPane('root')
    setOpen(true)
    reload()
  }

  const showAdvisor = (): void => {
    menuGeneration.current += 1
    setSeat('advisor')
    setPane('root')
    setOpen(true)
    reload()
  }

  const close = (restoreFocus = false): void => {
    menuGeneration.current += 1
    const focusTarget = seat === 'advisor' ? advisorTriggerRef.current : triggerRef.current
    setOpen(false)
    setPane('root')
    setSeat('executor')
    if (restoreFocus) queueMicrotask(() => { focusTarget?.focus() })
  }

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: MouseEvent): void => {
      // The portaled card is outside the trigger subtree; check both.
      if (rootRef.current?.contains(event.target as Node) === true) return
      if (menuRef.current?.contains(event.target as Node) === true) return
      close()
    }
    document.addEventListener('mousedown', closeOutside)
    return () => { document.removeEventListener('mousedown', closeOutside) }
  }, [open, seat])

  const drill = (next: Pane): void => {
    paneFocus.current = 'drill'
    setPane(next)
  }

  /** Leave a drilled pane for the root one, handing the keyboard back to its cell. */
  const back = (from: Exclude<Pane, 'root'>): void => {
    paneFocus.current = from
    setPane('root')
  }

  const moveFocus = (offset: number): void => {
    const items = menuItems()
    if (items.length === 0) return
    const active = items.findIndex(item => item === document.activeElement)
    // Focus outside the rows (the trigger, which keeps it while the menu
    // opens) enters at the end the step comes from: the first row forward,
    // the last row backward.
    const next = active === -1
      ? (offset > 0 ? 0 : items.length - 1)
      : (active + offset + items.length) % items.length
    items[next]?.focus()
  }

  const onRootKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape' && open) {
      event.preventDefault()
      // Escape backs out of a drilled pane first, then closes.
      if (pane !== 'root') back(pane)
      else close(true)
      return
    }
    if (!open) return
    // Tab settles like Enter and Shift+Tab leaves like Escape, so the menu's
    // keys mean what they mean in the composer. Both are consumed: the card
    // keeps the browser's focus traversal out while it is open.
    if (event.key === 'Tab') {
      if (event.shiftKey) {
        event.preventDefault()
        if (pane !== 'root') back(pane)
        else close(true)
        return
      }
      // Settling activates the row the keyboard is on; with focus still on the
      // trigger, Tab enters the menu at the value in use instead. Any other
      // control inside the card (a retry button) keeps the browser's traversal,
      // so the keystroke stays unconsumed there.
      const focused = document.activeElement
      const rows = menuItems()
      if (focused instanceof HTMLButtonElement && rows.includes(focused)) {
        event.preventDefault()
        focused.click()
        return
      }
      if (focused !== (seat === 'advisor' ? advisorTriggerRef.current : triggerRef.current)) return
      event.preventDefault()
      const checked = menuRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]:not([disabled])')
      ;(checked ?? rows.find(item => !item.disabled))?.focus()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveFocus(event.key === 'ArrowDown' ? 1 : -1)
    }
  }

  const onBlur = (event: FocusEvent<HTMLDivElement>): void => {
    const next = event.relatedTarget
    // A press inside the card looks like focus leaving it on WebKit: focus
    // does not move to the pressed row (WebKit keeps buttons unfocused on
    // mousedown), it drops to the document body, so `relatedTarget` is null.
    // Closing there tears the card down between mousedown and mouseup, and the
    // browser never synthesizes the click — every row goes inert. Outside
    // pointerdown owns pointer dismissals, so only a move onto a real control
    // elsewhere, which is what the keyboard and another control taking focus
    // produce, closes the card from here.
    if (!(next instanceof HTMLElement)) return
    if (rootRef.current?.contains(next) === true) return
    if (menuRef.current?.contains(next) === true) return
    close()
  }

  const settleSelection = (
    generation: number,
    result: Awaited<ReturnType<ModelSelectInjected['select']>>,
  ): void => {
    if (generation !== menuGeneration.current) return
    if (result === undefined) return
    if (result.ok) {
      if (rootRef.current !== null) close(true)
      return
    }
    const { error } = result
    toastSeq.current += 1
    setToast({
      seq: toastSeq.current,
      text: error.code === 'session/writer-held'
        ? t('error.sessionInUse')
        : t('error.action', { message: `${error.code}: ${error.message}` }),
    })
  }

  const settleAdvisorSelection = (generation: number, error: unknown): void => {
    if (generation !== menuGeneration.current || error === undefined) return
    const remote = remoteErrorOf(error)
    const message = remote === undefined
      ? error instanceof Error ? error.message : JSON.stringify(error)
      : remote.code === 'session/writer-held'
        ? t('error.sessionInUse')
        : `${remote.code}: ${remote.message}`
    toastSeq.current += 1
    setToast({
      seq: toastSeq.current,
      text: t('advisor.error', {
        message,
      }),
    })
  }

  const settleCollaboration = (error: unknown): void => {
    if (error === undefined) return
    const remote = remoteErrorOf(error)
    const message = remote === undefined
      ? error instanceof Error ? error.message : JSON.stringify(error)
      : remote.code === 'session/writer-held'
        ? t('error.sessionInUse')
        : `${remote.code}: ${remote.message}`
    toastSeq.current += 1
    setToast({
      seq: toastSeq.current,
      text: t('collaboration.error', { message }),
    })
  }

  const chooseCollaboration = (mode: CollaborationMode): void => {
    void setCollaborationMode(mode).then(() => undefined, settleCollaboration)
  }

  const chooseExecutor = (selection: ModelSelection): void => {
    if (state.current?.provider === selection.provider && state.current.model === selection.model) {
      close(true)
      return
    }
    lastActionRef.current = 'select'
    const generation = ++menuGeneration.current
    void select(selection).then((result) => { settleSelection(generation, result) })
  }

  const chooseAdvisor = (selection: ModelSelection): void => {
    if (advisorSelection?.provider === selection.provider && advisorSelection.model === selection.model) {
      close(true)
      return
    }
    const generation = ++menuGeneration.current
    void setAdvisorModel(selection).then(() => {
      if (generation === menuGeneration.current) close(true)
    }, (error: unknown) => { settleAdvisorSelection(generation, error) })
  }

  const chooseExecutorEffort = (effort: string | undefined): void => {
    if (state.current === null) return
    if (effectiveEffort === effort) {
      close(true)
      return
    }
    const selection: ModelSelection = {
      provider: state.current.provider,
      model: state.current.model,
      ...effort === undefined ? {} : { reasoningEffort: effort },
    }
    lastActionRef.current = 'select'
    const generation = ++menuGeneration.current
    void select(selection).then((result) => { settleSelection(generation, result) })
  }

  const chooseAdvisorEffort = (effort: string | undefined): void => {
    if (advisorSelection === null) return
    if (advisorEffectiveEffort === effort) {
      close(true)
      return
    }
    const generation = ++menuGeneration.current
    void setAdvisorModel({
      provider: advisorSelection.provider,
      model: advisorSelection.model,
      ...effort === undefined ? {} : { reasoningEffort: effort },
    }).then(() => {
      if (generation === menuGeneration.current) close(true)
    }, (error: unknown) => { settleAdvisorSelection(generation, error) })
  }

  const waiting = state.current === null && state.status === 'loading'
  const modelLabel = waiting
    ? t('trigger.loading')
    : currentChoice?.model.name
      ?? (state.current === null ? t('trigger.fallback') : `${state.current.provider}/${state.current.model}`)
  const triggerLabel = effortLabel === undefined ? modelLabel : `${modelLabel} · ${effortLabel}`
  const waitingAdvisor = advisorSelection === null && state.status === 'loading'
  const advisorModelLabel = waitingAdvisor
    ? t('trigger.loading')
    : advisorChoice?.model.name
      ?? (advisorSelection === null ? t('trigger.fallback') : `${advisorSelection.provider}/${advisorSelection.model}`)
  const advisorTriggerLabel = advisorEffortLabel === undefined
    ? advisorModelLabel
    : `${advisorModelLabel} · ${advisorEffortLabel}`
  const triggerAria = waiting
    ? t('trigger.loading')
    : state.current === null
      ? t('trigger.selectAria')
      : effortLabel === undefined
        ? t('trigger.aria', { model: modelLabel })
        : t('trigger.ariaEffort', { model: modelLabel, effort: effortLabel })
  const advisorTriggerAria = waitingAdvisor
    ? t('trigger.loading')
    : advisorSelection === null
      ? t('trigger.selectAria')
      : advisorEffortLabel === undefined
        ? t('trigger.aria', { model: advisorModelLabel })
        : t('trigger.ariaEffort', { model: advisorModelLabel, effort: advisorEffortLabel })
  const pickerSeat = advisorMode && seat === 'advisor' ? 'advisor' : 'executor'
  const activeBusy = pickerSeat === 'advisor' ? state.status === 'loading' : busy
  const activeSelection = pickerSeat === 'advisor' ? advisorSelection : state.current
  const activeChoice = pickerSeat === 'advisor' ? advisorChoice : currentChoice
  const activeReasoning = pickerSeat === 'advisor' ? advisorReasoning : reasoning
  const activeEffectiveEffort = pickerSeat === 'advisor' ? advisorEffectiveEffort : effectiveEffort
  const activeEffortChoices = pickerSeat === 'advisor' ? advisorEffortChoices : effortChoices
  const activeModelLabel = pickerSeat === 'advisor' ? advisorModelLabel : modelLabel
  const activeEffortLabel = pickerSeat === 'advisor' ? advisorEffortLabel : effortLabel

  const executorButton = (
    <button
      ref={triggerRef}
      type="button"
      className={css.trigger}
      aria-label={triggerAria}
      aria-haspopup="menu"
      aria-expanded={open && seat === 'executor'}
      aria-controls={open && seat === 'executor' ? `${id}-menu` : undefined}
      title={triggerLabel}
      disabled={locked}
      onClick={() => {
        const previousSeat = seat
        setSeat('executor')
        if (open && previousSeat === 'executor') {
          close()
        } else {
          show()
        }
      }}
    >
      <IconDataOutline16 className={css.triggerIcon} size={16} />
      <span className={css.triggerLabel}>{modelLabel}</span>
      {effortLabel !== undefined && <span className={css.triggerEffort}>{effortLabel}</span>}
      <IconChevronDownOutline14 className={clsx(css.chevron, open && seat === 'executor' && css.chevronOpen)} />
    </button>
  )
  const executorPicker = advisorMode
    ? <div className={css.seat} key="executor">
      <span className={css.pickLabel}>{t('executor.label')}</span>
      {executorButton}
    </div>
    : executorButton

  const advisorPicker = (
    <div className={advisorMode ? css.seat : undefined} key="advisor">
      <span className={css.pickLabel}>{t('advisor.label')}</span>
      <button
        ref={advisorTriggerRef}
        type="button"
        className={css.trigger}
        aria-label={advisorTriggerAria}
        aria-haspopup="menu"
        aria-expanded={open && seat === 'advisor'}
        aria-controls={open && seat === 'advisor' ? `${id}-menu` : undefined}
        title={advisorTriggerLabel}
        disabled={locked}
        onClick={() => {
          if (open && seat === 'advisor') close()
          else showAdvisor()
        }}
      >
        <span className={css.triggerLabel}>{advisorModelLabel}</span>
        {advisorEffortLabel !== undefined && <span className={css.triggerEffort}>{advisorEffortLabel}</span>}
        <IconChevronDownOutline14 className={clsx(css.chevron, open && seat === 'advisor' && css.chevronOpen)} />
      </button>
    </div>
  )

  return (
    <div ref={rootRef} className={clsx(css.root, advisorMode && css.dual)} onKeyDown={onRootKeyDown} onBlur={onBlur}>
      {advisorMode ? (
        <>
          {advisorPicker}
          <span className={css.separator} aria-hidden="true">/</span>
          {executorPicker}
        </>
      ) : executorPicker}
      {/* Portaled to body (Menu primitive's portal mode) so the sidebar and
          column overflow clips cannot crop the card; synthetic events still
          bubble through this React subtree, keeping onKeyDown/onBlur live. */}
      {open && createPortal(
        <div
          ref={menuRef}
          id={`${id}-menu`}
          className={clsx(css.menu, pane === 'root' && css.menuWide)}
          style={menuPos ?? MEASURE_STYLE}
          role="menu"
          aria-label={t('menu.aria')}
          aria-busy={state.status === 'loading' || activeBusy || collaborationPending}
        >
          {pane === 'root' && (
            <div className={css.rootScroll}>
              <button type="button" role="menuitem" className={css.cell} onClick={() => { drill('model') }}>
                <span className={css.cellLabel}>{t('menu.model')}</span>
                <span className={css.cellValue}>{activeModelLabel}</span>
                <IconChevronRightOutline14 className={css.cellChevron} />
              </button>
              {activeReasoning !== undefined && (
                <button type="button" role="menuitem" className={css.cell} onClick={() => { drill('effort') }}>
                  <span className={css.cellLabel}>{t('menu.effort')}</span>
                  <span className={css.cellValue}>{activeEffortLabel}</span>
                  <IconChevronRightOutline14 className={css.cellChevron} />
                </button>
              )}
              {collaborationVisible && (
                <>
                  <div className={css.collaborationDivider} aria-hidden="true" />
                  <div
                    role="group"
                    aria-labelledby={`${id}-collaboration`}
                    className={css.collaborationGroup}
                  >
                    <div id={`${id}-collaboration`} className={css.collaborationHeading}>
                      {t('collaboration.heading')}
                    </div>
                    {state.teamAvailable && <div className={css.collaborationRow}>
                      <Tooltip label={t('collaboration.team.description')} side="top" maxWidth={280}>
                        <div className={css.collaborationOption}>
                          <span className={css.collaborationTitle}>{t('collaboration.team.title')}</span>
                          <Switch
                            label={t('collaboration.team.title')}
                            checked={state.collaboration.mode === 'team'}
                            disabled={collaborationPending}
                            className={css.collaborationSwitch}
                            onChange={(next) => { chooseCollaboration(next ? 'team' : 'off') }}
                          />
                        </div>
                      </Tooltip>
                    </div>}
                    {state.teamAvailable && state.swarmAvailable && <div className={css.collaborationRowDivider} aria-hidden="true" />}
                    {state.swarmAvailable && <div className={css.collaborationRow}>
                      <Tooltip label={t('collaboration.swarm.description')} side="top" maxWidth={280}>
                        <div className={css.collaborationOption}>
                          <span className={css.collaborationTitle}>{t('collaboration.swarm.title')}</span>
                          <Switch
                            label={t('collaboration.swarm.title')}
                            checked={state.collaboration.mode === 'swarm'}
                            disabled={collaborationPending}
                            className={css.collaborationSwitch}
                            onChange={(next) => { chooseCollaboration(next ? 'swarm' : 'off') }}
                          />
                        </div>
                      </Tooltip>
                    </div>}
                  </div>
                </>
              )}
            </div>
          )}

          {pane === 'model' && (
            <>
              {state.status === 'loading' && (
                <div className={css.status}>{t('status.loading')}</div>
              )}
              {state.error !== null && lastActionRef.current === 'load' && (
                <div className={css.error}>
                  <span>{t('error.action', { message: state.error })}</span>
                  <button type="button" className={css.retry} onClick={refresh}>{t('retry')}</button>
                </div>
              )}
              {state.failures.map(failure => (
                <div className={css.warning} key={failure.id}>
                  <span>{t('warning.groupLoad', { name: failure.name, message: failure.message })}</span>
                  <button type="button" className={css.retry} onClick={refresh}>{t('retry')}</button>
                </div>
              ))}
              {/* The trigger falls back to the durable provider/model id
                  when no group lists it; the pane names the same fact once so
                  the raw id is a stated cause rather than a mystery. */}
              {activeSelection !== null && activeChoice === undefined && (
                <div className={css.unlisted}>
                  <span>{t('unlisted.current', {
                    model: `${activeSelection.provider}/${activeSelection.model}`,
                  })}</span>
                </div>
              )}
              <div className={clsx(css.groups, 'scrollable')}>
                {state.groups.map((group) => {
                  const headingId = `${id}-${group.id}`
                  return (
                    <section role="group" aria-labelledby={headingId} className={css.group} key={group.id}>
                      <div className={css.groupTitle} id={headingId}>{group.name}</div>
                      {group.models.map((model) => {
                        const selected = activeSelection?.provider === group.id && activeSelection.model === model.id
                        const capability = modelCapabilityLabel(model, t)
                        return (
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={selected}
                            className={clsx(css.option, selected && css.selected)}
                            key={model.id}
                            title={`${model.name}${capability}`}
                            disabled={activeBusy}
                            onClick={() => {
                              const selection = { provider: group.id, model: model.id }
                              if (pickerSeat === 'advisor') chooseAdvisor(selection)
                              else chooseExecutor(selection)
                            }}
                          >
                            <span className={css.optionCopy}>
                              <span className={css.modelName}>{model.name}</span>
                              {capability !== '' && <span className={css.capability}>{capability}</span>}
                            </span>
                            <span className={css.check}>
                              {selected ? <IconCheckOutline16 /> : null}
                            </span>
                          </button>
                        )
                      })}
                    </section>
                  )
                })}
              </div>
              {state.status === 'ready' && choices.length === 0 && (
                <div className={css.empty}>
                  <span>{t('empty.models')}</span>
                  <span>{t('empty.modelsHint')}</span>
                  <button type="button" className={css.retry} onClick={refresh}>{t('action.reload')}</button>
                </div>
              )}
            </>
          )}

          {pane === 'effort' && (
            <>
              {state.error !== null && lastActionRef.current === 'load' && (
                <div className={css.error}>
                  <span>{t('error.action', { message: state.error })}</span>
                  <button type="button" className={css.retry} onClick={refresh}>{t('action.reload')}</button>
                </div>
              )}
              {activeEffortChoices.length === 0
                ? <div className={css.empty}>{t('empty.efforts')}</div>
                : activeEffortChoices.map(level => (
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={activeEffectiveEffort === level.effort}
                    className={clsx(css.option, activeEffectiveEffort === level.effort && css.selected)}
                    key={level.key}
                    disabled={activeBusy}
                    onClick={() => {
                      if (pickerSeat === 'advisor') chooseAdvisorEffort(level.effort)
                      else chooseExecutorEffort(level.effort)
                    }}
                  >
                    <span className={css.optionCopy}>
                      <span className={css.modelName}>{level.label}</span>
                    </span>
                    <span className={css.check}>
                      {activeEffectiveEffort === level.effort ? <IconCheckOutline16 /> : null}
                    </span>
                  </button>
                ))}
            </>
          )}
        </div>,
        document.body,
      )}
      {toast !== null && (
        <Toast
          key={toast.seq}
          text={toast.text}
          icon={<IconWarningOutline16 />}
          anchor={rootRef.current?.closest<HTMLElement>('[data-composer-card]') ?? null}
          onDone={() => { setToast(null) }}
        />
      )}
    </div>
  )
}

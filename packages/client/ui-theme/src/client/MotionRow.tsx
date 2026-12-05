/** Reduced-motion preference row registered into the General section item slot. */
import { Switch } from '@mutantcat/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime, PropsStore } from '@mutantcat/dsh-client-ui-slots'
import type {} from '@mutantcat/dsh-client-ui-settings/client'
import type { createReduceMotionRowStore } from './settings-store.ts'
import css from './MotionRow.module.css'

/** Injected business face: the reduced-motion preference write. */
export interface MotionRowInjected {
  /** Change whether looping and keyframe animations are reduced. */
  setReduceMotion: (reduce: boolean) => void
}

/** Full component props: runtime share + store share + locale seat + injected face. */
export type MotionRowComponentProps =
  PropsRuntime<'settings.general.item'> & PropsStore<ReturnType<typeof createReduceMotionRowStore>>
  & PropsLocale<'settings.theme'> & MotionRowInjected

/**
 * Render the reduced-motion row.
 * @param props - composed slot props.
 * @returns the row element tree.
 */
export function MotionRow({ t, setReduceMotion, useStore }: MotionRowComponentProps) {
  const reduceMotion = useStore(s => s.reduceMotion)
  return (
    <div className={css.row}>
      <div className={css.rowText}>
        <div className={css.title}>{t('motion.title')}</div>
        <div className={css.desc}>{t('motion.description')}</div>
      </div>
      <Switch
        checked={reduceMotion}
        onChange={setReduceMotion}
        label={t('motion.title')}
      />
    </div>
  )
}

/** Current-session setting row for advisor mode. */

import { Switch } from '@mutantcat/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime, PropsStore } from '@mutantcat/dsh-client-ui-slots'
import type {} from '@mutantcat/dsh-client-ui-settings/client'
import type { createAdvisorRowStore } from './settings-store.ts'
import css from './settings-row.module.css'

/** Injected write face of the advisor setting row. */
export interface AdvisorRowInjected {
  /** Enable or disable advisor mode for the visible Session. */
  setAdvisorMode: (enabled: boolean) => void
}

/** Full props of the advisor setting row. */
export type AdvisorRowComponentProps =
  PropsRuntime<'settings.session.item'> & PropsStore<ReturnType<typeof createAdvisorRowStore>>
  & PropsLocale<'model'> & AdvisorRowInjected

/**
 * Render the advisor mode switch.
 * @param props - composed slot props.
 * @returns the setting row.
 */
export function AdvisorRow({ t, setAdvisorMode, useStore }: AdvisorRowComponentProps) {
  const enabled = useStore(state => state.enabled)
  const available = useStore(state => state.available)
  const error = useStore(state => state.error)
  return (
    <div className={css.row}>
      <div className={css.copy}>
        <div className={css.title}>{t('advisor.title')}</div>
        <div className={css.description}>{t('advisor.description')}</div>
        {!available && <div className={css.description}>{t('advisor.unavailable')}</div>}
        {error !== null && <div className={css.error}>{error}</div>}
      </div>
      <Switch
        checked={enabled}
        onChange={(next) => {
          if (available) setAdvisorMode(next)
        }}
        disabled={!available}
        label={t('advisor.title')}
        title={available ? undefined : t('advisor.unavailable')}
      />
    </div>
  )
}

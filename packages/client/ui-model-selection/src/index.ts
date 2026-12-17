/**
 * Model selection plugin, node half. Pure UI plugin: the empty apply exists
 * so the plugin appears in the host cordis.yml / Loader; the browser half
 * ships via exports["./client"], discovered through the package.json
 * dsh.client declaration.
 */

export {
  ADVISOR_MODE_FIELD, ADVISOR_MODEL_FIELD, ADVISOR_SETTINGS_NAMESPACE,
  DEFAULT_ADVISOR_MODE, type AdvisorSettings,
} from '@mutantcat/dsh-advisor-mode'

/** Host plugin body — no host-side behavior for this surface plugin. */
export function apply(): void {}

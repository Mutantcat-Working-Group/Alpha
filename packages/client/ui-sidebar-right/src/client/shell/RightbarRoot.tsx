/** Root-scoped controller for the right Sidebar's Session content. */
import { useLayoutEffect } from 'react'
import type { InjectFace, PropsRenderSlots, PropsRuntime } from '@mutantcat/dsh-client-ui-slots'
import type {} from '../contract/slots.ts'
import { isAutoFullscreen } from './SidebarRight.tsx'

/** Root-only frame-width reporting, independent of a mounted Session seat. */
export interface RightbarRootInjected {
  /**
   * Report whether the frame width the column renders at presents an expanded panel fullscreen automatically.
   *
   * The registration synchronizes the current Session's presentation and uses
   * the latest value for the next Session that comes on screen.
   * @param autoFullscreen - whether the frame is narrower than the automatic fullscreen width.
   */
  readonly reportAutoFullscreen: (autoFullscreen: boolean) => void
}

type RootProps = PropsRuntime<'rightbar'> & PropsRenderSlots<'rightbar.session'> & InjectFace<RightbarRootInjected>

/**
 * Render the Session-bound Sidebar only while the Conversation is selected.
 * @param props - frame geometry, panel selection, and the authorized Session renderer.
 * @returns the current Session's right Sidebar, or no content for a global panel.
 */
export function RightbarRoot({
  usePanelInfo, SessionProvider, renderSlot, width, viewportWidth, canShow, reportAutoFullscreen,
}: RootProps) {
  const visible = usePanelInfo(info => info.activePanelId === null)
  // Reported here, not by a seat: the column renders at every frame width, with or without a Session.
  const autoFullscreen = isAutoFullscreen(viewportWidth)
  useLayoutEffect(() => { reportAutoFullscreen(autoFullscreen) }, [reportAutoFullscreen, autoFullscreen])
  if (!visible) return null
  return (
    <SessionProvider>
      {renderSlot('rightbar.session', { width, viewportWidth, canShow })}
    </SessionProvider>
  )
}

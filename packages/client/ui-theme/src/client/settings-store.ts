/**
 * Appearance, font-size, and reduced-motion row slot stores: mirrors of the theme service
 * snapshot. The plugin's apply-world change listener is the only writer; the
 * row components read via props.useStore.
 */
import { defineStore, type EngineStoreHandle } from '@mutantcat/dsh-client-store'
import {
  DEFAULT_FONT_SIZE, DEFAULT_REDUCE_MOTION, type ThemePreference,
} from '../theme-settings.ts'

/** Store state mirrored from the theme snapshot. */
export interface AppearanceRowState {
  /** Persisted preference (selection state reads this, never the resolved active theme). */
  preference: ThemePreference
  /** Service revision; -1 until first sync so revision 0 lands as a change. */
  revision: number
}

/** Declared action shape giving the exported factory a stable return type. */
type AppearanceRowActions = {
  sync: (draft: AppearanceRowState, preference: ThemePreference, revision: number) => void
}

/**
 * Declares the Appearance row state and write surface.
 * @returns the store handle.
 */
export function createAppearanceRowStore(): EngineStoreHandle<AppearanceRowState, AppearanceRowActions> {
  return defineStore({
    init: (): AppearanceRowState => ({ preference: 'system', revision: -1 }),
    actions: {
      sync: (d, preference: ThemePreference, revision: number) => {
        if (revision <= d.revision) return
        d.preference = preference
        d.revision = revision
      },
    },
  })
}

/** Store state mirrored from the theme snapshot's font size. */
export interface FontSizeRowState {
  /** Persisted content font size in px. */
  fontSize: number
  /** Service revision; -1 until first sync so revision 0 lands as a change. */
  revision: number
}

/** Declared action shape giving the exported factory a stable return type. */
type FontSizeRowActions = {
  sync: (draft: FontSizeRowState, fontSize: number, revision: number) => void
}

/**
 * Declares the font-size row state and write surface.
 * @returns the store handle.
 */
export function createFontSizeRowStore(): EngineStoreHandle<FontSizeRowState, FontSizeRowActions> {
  return defineStore({
    init: (): FontSizeRowState => ({ fontSize: DEFAULT_FONT_SIZE, revision: -1 }),
    actions: {
      sync: (d, fontSize: number, revision: number) => {
        if (revision <= d.revision) return
        d.fontSize = fontSize
        d.revision = revision
      },
    },
  })
}

/** Store state mirrored from the theme snapshot's reduced-motion preference. */
export interface ReduceMotionRowState {
  /** Whether looping and keyframe animations are reduced. */
  reduceMotion: boolean
  /** Service revision; -1 until first sync so revision 0 lands as a change. */
  revision: number
}

/** Declared action shape giving the exported factory a stable return type. */
type ReduceMotionRowActions = {
  sync: (draft: ReduceMotionRowState, reduceMotion: boolean, revision: number) => void
}

/**
 * Declares the reduced-motion row state and write surface.
 * @returns the store handle.
 */
export function createReduceMotionRowStore(): EngineStoreHandle<ReduceMotionRowState, ReduceMotionRowActions> {
  return defineStore({
    init: (): ReduceMotionRowState => ({ reduceMotion: DEFAULT_REDUCE_MOTION, revision: -1 }),
    actions: {
      sync: (d, reduceMotion: boolean, revision: number) => {
        if (revision <= d.revision) return
        d.reduceMotion = reduceMotion
        d.revision = revision
      },
    },
  })
}

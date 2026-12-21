/**
 * Per-model request-image policy resolved from the provider profile and the
 * installed pi-ai model catalog.
 *
 * @module dsh-llm-pi-ai/image-policy
 */

import type { Model, Api } from '@earendil-works/pi-ai'
import {
  DEFAULT_REQUEST_IMAGE_MAX_BYTES,
  DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
} from './config.ts'

/** Default per-dimension cap applied when neither profile nor catalog names one. */
export const DEFAULT_REQUEST_IMAGE_MAX_DIMENSION = 2000

/** Effective geometry and encoded-byte limits for one model's request images. */
export interface PiImagePolicy {
  /** Total pixels allowed in one projected request image. */
  readonly maxPixels: number
  /** Maximum projected width. */
  readonly maxWidth: number
  /** Maximum projected height. */
  readonly maxHeight: number
  /** Raw encoded-byte target before base64 expansion. */
  readonly maxBytes: number
}

/**
 * Resolve one model's request-image policy. Profile values win over the
 * catalog's model-specific resize profile; fixed defaults apply last.
 * @param profile - configured route pixel and encoded-byte budgets.
 * @param model - installed catalog model descriptor, when one exists.
 * @returns the effective policy shared by dispatch and request pricing.
 */
export function resolveImagePolicy(
  profile: {
    readonly requestImagePixelBudget?: number
    readonly requestImageMaxBytes?: number
    readonly requestImageMaxDimension?: number
  },
  model?: Pick<Model<Api>, 'inputLimits'>,
): PiImagePolicy {
  const resize = model?.inputLimits?.images?.resize
  const catalogMaxBytes = resize?.maxBytes === undefined
    ? undefined
    : Math.max(1, Math.floor(resize.maxBytes / 4) * 3)
  return {
    maxPixels: profile.requestImagePixelBudget ?? DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
    maxWidth: profile.requestImageMaxDimension ?? resize?.maxWidth ?? DEFAULT_REQUEST_IMAGE_MAX_DIMENSION,
    maxHeight: profile.requestImageMaxDimension ?? resize?.maxHeight ?? DEFAULT_REQUEST_IMAGE_MAX_DIMENSION,
    maxBytes: profile.requestImageMaxBytes ?? catalogMaxBytes ?? DEFAULT_REQUEST_IMAGE_MAX_BYTES,
  }
}

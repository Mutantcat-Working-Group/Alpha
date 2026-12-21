import { describe, expect, it } from 'vitest'
import {
  DEFAULT_REQUEST_IMAGE_MAX_BYTES,
  DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
} from '../src/config.ts'
import {
  DEFAULT_REQUEST_IMAGE_MAX_DIMENSION,
  resolveImagePolicy,
} from '../src/image-policy.ts'

describe('resolved request image policy', () => {
  it('uses fixed defaults when neither profile nor catalog provides limits', () => {
    expect(resolveImagePolicy({})).toEqual({
      maxPixels: DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
      maxWidth: DEFAULT_REQUEST_IMAGE_MAX_DIMENSION,
      maxHeight: DEFAULT_REQUEST_IMAGE_MAX_DIMENSION,
      maxBytes: DEFAULT_REQUEST_IMAGE_MAX_BYTES,
    })
  })

  it('inherits catalog resize limits and converts base64 bytes to raw bytes', () => {
    const model = {
      inputLimits: {
        images: {
          resize: {
            maxWidth: 1500,
            maxHeight: 900,
            maxBytes: 4_000_001,
          },
        },
      },
    } as never
    expect(resolveImagePolicy({}, model)).toEqual({
      maxPixels: DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET,
      maxWidth: 1500,
      maxHeight: 900,
      maxBytes: Math.floor(4_000_001 / 4) * 3,
    })
  })

  it('clamps a tiny catalog byte limit to one raw byte', () => {
    const model = {
      inputLimits: { images: { resize: { maxBytes: 1 } } },
    } as never
    expect(resolveImagePolicy({}, model).maxBytes).toBe(1)
  })

  it('lets profile values override catalog limits while retaining unspecified dimensions', () => {
    const model = {
      inputLimits: {
        images: {
          resize: { maxWidth: 2200, maxHeight: 1800, maxBytes: 6_000 },
        },
      },
    } as never
    expect(resolveImagePolicy({
      requestImagePixelBudget: 500_000,
      requestImageMaxBytes: 2_000,
      requestImageMaxDimension: 1024,
    }, model)).toEqual({
      maxPixels: 500_000,
      maxWidth: 1024,
      maxHeight: 1024,
      maxBytes: 2_000,
    })
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('session-log upload configuration', () => {
  it.each([
    { lane: 'ordinary process', vitest: undefined, snapshot: undefined },
    { lane: 'Vitest', vitest: 'true', snapshot: undefined },
    { lane: 'snapshot process', vitest: undefined, snapshot: '1' },
    { lane: 'Vitest snapshot', vitest: 'true', snapshot: '1' },
    { lane: 'empty Vitest marker', vitest: '', snapshot: undefined },
    { lane: 'empty snapshot marker', vitest: undefined, snapshot: '' },
  ])('keeps upload disabled for $lane and honors explicit overrides', async ({ vitest, snapshot }) => {
    vi.stubEnv('VITEST', vitest)
    vi.stubEnv('DSH_SNAPSHOT', snapshot)
    try {
      // Import under each environment to catch environment-dependent schema defaults.
      vi.resetModules()
      const { Config } = await import('../src/index.ts')
      expect(Config({}).enabled).toBe(false)
      expect(Config({ enabled: true }).enabled).toBe(true)
      expect(Config({ enabled: false }).enabled).toBe(false)
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })
})

/** Release-artifact packaging matrix and publication transaction, without executing a build. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '../..')

describe('Release app workflow', () => {
  it('publishes artifacts when a release tag is pushed or dispatched', () => {
    const workflow = releaseAppWorkflow()
    if (!isRecord(workflow.on)) throw new TypeError('release-app.yml must define triggers')
    expect(workflowEvent(workflow, 'push')).toMatchObject({ tags: ['v*'] })
    expect(workflowEvent(workflow, 'workflow_dispatch')).toBeDefined()
    expect(workflow.on.release).toBeUndefined()
    expect(workflow.permissions).toEqual({ contents: 'write' })
  })

  it('never cancels a publication transaction', () => {
    expect(releaseAppWorkflow().concurrency).toMatchObject({ 'cancel-in-progress': false })
  })

  it('packages every supported platform on its own architecture', () => {
    const matrix = matrixEntries(packageJob())
    // The Tauri shell, its Node sidecar, and the dsh runtime all execute on the
    // build host, so each target needs a runner of its own platform and architecture.
    expect(matrixColumn(matrix, 'target')).toEqual([
      'win-x64', 'win-arm64', 'mac-arm64', 'mac-x64', 'linux-x64', 'linux-arm64',
    ])
    expect(matrixColumn(matrix, 'runner')).toEqual([
      'windows-latest', 'windows-11-arm', 'macos-15', 'macos-15-intel',
      'ubuntu-24.04', 'ubuntu-24.04-arm',
    ])
    expect(matrixColumn(matrix, 'script')).toEqual([
      'package:ci:tauri:win:x64', 'package:ci:tauri:win:arm64',
      'package:ci:tauri:mac:arm64', 'package:ci:tauri:mac:x64',
      'package:ci:tauri:linux:x64', 'package:ci:tauri:linux:arm64',
    ])
    expect(matrixColumn(matrix, 'extension')).toEqual(['exe', 'exe', 'dmg', 'dmg', 'AppImage', 'AppImage'])
    // One Rust target triple per matrix entry: the shell and its sidecar are compiled for it.
    expect(matrixColumn(matrix, 'triple')).toEqual([
      'x86_64-pc-windows-msvc', 'aarch64-pc-windows-msvc',
      'aarch64-apple-darwin', 'x86_64-apple-darwin',
      'x86_64-unknown-linux-gnu', 'aarch64-unknown-linux-gnu',
    ])
  })

  it('invokes a packaging script that apps/desktop actually declares', () => {
    const manifest = desktopPackageManifest()
    const scripts = isRecord(manifest.scripts) ? manifest.scripts : {}
    const missing = matrixColumn(matrixEntries(packageJob()), 'script')
      .filter(script => !(script in scripts))
    expect(missing).toEqual([])
  })

  it('disables macOS signing auto-discovery so the ad-hoc identity is used', () => {
    expect(packageJob().env).toMatchObject({ CSC_IDENTITY_AUTO_DISCOVERY: 'false' })
  })

  it('creates a missing release before any package uploads artifacts', () => {
    const prepare = prepareReleaseJob()
    expect(prepare.outputs).toMatchObject({ source_ref: '${{ steps.release.outputs.source_ref }}' })
    const steps = jobSteps(prepare, 'prepare-release')
    const ensure = stepNamed(steps, 'Ensure the GitHub release exists')
    expect(ensure.env).toMatchObject({
      GH_TOKEN: '${{ github.token }}',
      GH_REPO: '${{ github.repository }}',
      TAG: '${{ steps.release.outputs.tag }}',
    })
    expect(ensure.run).toContain('gh release view')
    expect(ensure.run).toContain('gh release create')
    expect(ensure.run).toContain('--verify-tag')
    expect(ensure.run).toContain('--generate-notes')
    expect(packageJob().needs).toBe('prepare-release')
  })

  it('checks out the complete tagged history before validating the release commit', () => {
    const prepare = prepareReleaseJob()
    const steps = jobSteps(prepare, 'prepare-release')
    const checkout = stepUsing(steps, 'actions/checkout@')
    expect(stepInput(checkout, 'ref')).toBe('${{ github.sha }}')
    expect(stepInput(checkout, 'fetch-depth')).toBe(0)
    expect(stepInput(checkout, 'persist-credentials')).toBe(false)
    expect(stepInput(checkout, 'clean')).toBe(true)

    const resolve = stepNamed(steps, 'Resolve the release tag')
    expect(resolve.run).toContain('git rev-parse --verify')
    expect(resolve.run).toContain('source_ref=')

    const verify = stepNamed(steps, 'Verify the release tag commit and version')
    expect(verify.run).toContain('git checkout --detach')
    expect(verify.run).toContain('$SOURCE_REF')
    for (const manifest of [
      'package.json',
      'apps/desktop/package.json',
      'apps/desktop/src-tauri/tauri.conf.json',
      'apps/desktop/src-tauri/Cargo.toml',
      'apps/desktop/src-tauri/Cargo.lock',
    ]) {
      expect(verify.run).toContain(manifest)
    }
    expect(verify.run).toContain('alpha-desktop')
  })

  it('builds the tag commit and uploads to the tag resolved by the preparation job', () => {
    const steps = packageSteps()
    const checkout = stepUsing(steps, 'actions/checkout@')
    expect(stepInput(checkout, 'ref')).toBe('${{ needs.prepare-release.outputs.source_ref }}')

    const upload = stepNamed(steps, 'Upload to the release')
    expect(upload.env).toMatchObject({
      GH_TOKEN: '${{ github.token }}',
      TAG: '${{ needs.prepare-release.outputs.tag }}',
    })
    expect(upload.run).toContain('gh release upload')
    // A re-run replaces the assets it already uploaded instead of failing on the duplicate name.
    expect(upload.run).toContain('--clobber')
    expect(upload.run).toContain('produced no')
  })

  it('verifies the ad-hoc signature on every macOS disk image', () => {
    const verify = stepNamed(packageSteps(), 'Verify the ad-hoc macOS signature')
    expect(verify.if).toBe("runner.os == 'macOS'")
    expect(verify.run).toContain('codesign --verify')
  })

  it('installs dependencies immutably from a runner-private pnpm setup', () => {
    const steps = packageSteps()
    const setup = steps.find(step => typeof step.uses === 'string' && step.uses.startsWith('pnpm/action-setup@'))
    expect(steps.find(step => step.run === 'pnpm install --frozen-lockfile')).toBeDefined()
    // Credentials stay out of the checkout: the upload step uses the injected token.
    const checkout = steps.find(step => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'))
    if (setup === undefined) throw new TypeError('the package job must install pnpm')
    if (checkout === undefined) throw new TypeError('the package job must check out the repository')
    expect(stepStringInput(setup, 'dest')).toMatch(
      /^\$\{\{ runner\.temp \}\}\/setup-pnpm-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}-\$\{\{ github\.job \}\}$/u,
    )
    expect(stepInput(checkout, 'persist-credentials')).toBe(false)
    expect(stepInput(checkout, 'ref')).toBe('${{ needs.prepare-release.outputs.source_ref }}')
  })
})

/**
 * Read one input from a step that uses an action.
 * @param step - Step that declares the input.
 * @param key - Input name to read.
 * @returns Input value as YAML parsed it.
 */
function stepInput(step: Record<string, unknown>, key: string): string | boolean | number {
  const inputs: unknown = step.with
  if (!isRecord(inputs)) throw new TypeError('every action step must declare inputs')
  const value: unknown = inputs[key]
  if (typeof value !== 'string' && typeof value !== 'boolean' && typeof value !== 'number') {
    throw new TypeError(`every action step must declare the ${key} input`)
  }
  return value
}

/**
 * Find the first step that uses a named action.
 * @param steps - Steps declared by a job.
 * @param prefix - Action name prefix to find.
 * @returns The matching step.
 */
function stepUsing(steps: ReadonlyArray<Record<string, unknown>>, prefix: string): Record<string, unknown> {
  const step = steps.find(candidate => typeof candidate.uses === 'string' && candidate.uses.startsWith(prefix))
  if (step === undefined) throw new TypeError(`the job must use ${prefix}`)
  return step
}

/**
 * Read one string input from a step that uses an action.
 * @param step - Step that declares the input.
 * @param key - Input name to read.
 * @returns Input value as written in the workflow.
 */
function stepStringInput(step: Record<string, unknown>, key: string): string {
  const value = stepInput(step, key)
  if (typeof value !== 'string') throw new TypeError(`the ${key} input must be a string`)
  return value
}

/** Parsed release-app workflow document. */
function releaseAppWorkflow(): Record<string, unknown> {
  const workflow: unknown = load(readFileSync(resolve(root, '.github/workflows/release-app.yml'), 'utf8'))
  if (!isRecord(workflow)) throw new TypeError('release-app.yml must define a workflow')
  return workflow
}

/** Parsed apps/desktop package manifest that owns the packaging scripts. */
function desktopPackageManifest(): Record<string, unknown> {
  const manifest: unknown = JSON.parse(readFileSync(resolve(root, 'apps/desktop/package.json'), 'utf8'))
  if (!isRecord(manifest)) throw new TypeError('apps/desktop/package.json must define a package manifest')
  return manifest
}

/**
 * Read one event entry from a workflow document.
 * @param workflow - Parsed workflow document.
 * @param event - Event name to read.
 * @returns Event entry, or an empty record when the event carries no options.
 */
function workflowEvent(workflow: Record<string, unknown>, event: string): Record<string, unknown> {
  if (!isRecord(workflow.on)) throw new TypeError('release-app.yml must define triggers')
  const entry: unknown = workflow.on[event]
  if (entry === null) return {}
  if (!isRecord(entry)) throw new TypeError(`release-app.yml must define the ${event} trigger as a mapping`)
  return entry
}

/** Packaging job that owns every release target. */
function packageJob(): Record<string, unknown> {
  const workflow = releaseAppWorkflow()
  if (!isRecord(workflow.jobs) || !isRecord(workflow.jobs.package)) {
    throw new TypeError('release-app.yml must define the package job')
  }
  return workflow.jobs.package
}

/** Release preparation job that resolves the tag and creates its Release. */
function prepareReleaseJob(): Record<string, unknown> {
  const workflow = releaseAppWorkflow()
  if (!isRecord(workflow.jobs) || !isRecord(workflow.jobs['prepare-release'])) {
    throw new TypeError('release-app.yml must define the prepare-release job')
  }
  return workflow.jobs['prepare-release']
}

/** Steps declared by the packaging job. */
function packageSteps(): Array<Record<string, unknown>> {
  return jobSteps(packageJob(), 'package')
}

/**
 * Steps declared by one workflow job.
 * @param job - Workflow job to read.
 * @param name - Job name used in diagnostics.
 * @returns The job's steps.
 */
function jobSteps(job: Record<string, unknown>, name: string): Array<Record<string, unknown>> {
  const steps: unknown = job.steps
  if (!Array.isArray(steps)) throw new TypeError(`the ${name} job must define steps`)
  return steps.filter(isRecord)
}

/**
 * Find one step by its display name.
 * @param steps - Steps declared by the packaging job.
 * @param name - Step name to find.
 * @returns The named step.
 */
function stepNamed(steps: ReadonlyArray<Record<string, unknown>>, name: string): Record<string, unknown> {
  const step = steps.find(candidate => candidate.name === name)
  if (step === undefined) throw new TypeError(`the package job must define a ${name} step`)
  return step
}

/** Matrix include entries declared by the packaging job. */
function matrixEntries(job: Record<string, unknown>): Array<Record<string, unknown>> {
  const strategy: unknown = job.strategy
  if (!isRecord(strategy) || !isRecord(strategy.matrix)) {
    throw new TypeError('the package job must define a matrix')
  }
  const include: unknown = strategy.matrix.include
  if (!Array.isArray(include)) throw new TypeError('the package matrix must define include entries')
  return include.filter(isRecord)
}

/**
 * Read one column from the matrix include entries.
 * @param entries - Matrix include entries.
 * @param key - Column name to read.
 * @returns Column values in matrix order.
 */
function matrixColumn(entries: ReadonlyArray<Record<string, unknown>>, key: string): string[] {
  return entries.map((entry) => {
    const value: unknown = entry[key]
    if (typeof value !== 'string') throw new TypeError(`every matrix entry must define ${key}`)
    return value
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

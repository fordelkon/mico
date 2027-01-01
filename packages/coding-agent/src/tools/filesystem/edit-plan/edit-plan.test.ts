import { access, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { MAX_WRITE_BYTES } from '../../core/contract'
import { computeContentHash, FileContentTracker } from '../file-content-tracker'
import { defaultWriteOperations } from '../../operations/filesystem'
import { afterEach, describe, expect, it } from 'vitest'

import { createTemporaryWorkspace, removeTemporaryPaths } from '../../../test-helpers'
import { applyEditPlan } from './applier'
import { type PlanEditsResult, planEdits } from './planner'
import { EditPlanStore } from './store'
import {
  type ApplyEditPlanResult,
  EditPlanError,
  type EditPlanOp,
  MAX_EDIT_PLAN_FILES,
  MAX_EDIT_PLAN_HUNKS_PER_FILE,
  MAX_EDIT_PLAN_PREVIEW_BYTES
} from './types'

async function expectPlanError(
  promise: Promise<PlanEditsResult | ApplyEditPlanResult>
): Promise<EditPlanError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof EditPlanError) return error
    throw error
  }
  throw new Error('Expected EditPlanError, but operation resolved without error.')
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

describe('multi-file edit plans', () => {
  afterEach(() => removeTemporaryPaths())

  it('user plans multi-file edits and new writes when running dry-run, then disk stays untouched and planHash is deterministic', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-dryrun-')
    const fileA = join(cwd, 'a.ts')
    const fileB = join(cwd, 'b.ts')
    const fileC = join(cwd, 'nested', 'c.ts')
    const originalA = '\uFEFFexport const alpha = 1\r\nexport const beta = 2\r\n'
    const originalB = 'export const gamma = 3\n'
    await writeFile(fileA, originalA, 'utf8')
    await writeFile(fileB, originalB, 'utf8')

    const store = new EditPlanStore()
    const opsForward: EditPlanOp[] = [
      {
        kind: 'edit',
        file_path: 'a.ts',
        edits: [
          { old_string: 'alpha = 1', new_string: 'alpha = 10' },
          { old_string: 'beta = 2', new_string: 'beta = 20' }
        ]
      },
      {
        kind: 'write',
        file_path: 'b.ts',
        content: 'export const gamma = 30\nexport const delta = 40\n'
      },
      {
        kind: 'write',
        file_path: 'nested/c.ts',
        content: 'export const created = true\n'
      }
    ]

    const first = await planEdits({ cwd, operations: opsForward, store })

    // Dry-run must leave disk completely untouched.
    expect(await readFile(fileA, 'utf8')).toBe(originalA)
    expect(await readFile(fileB, 'utf8')).toBe(originalB)
    expect(await pathExists(fileC)).toBe(false)

    // Verify structured summary & deterministic SHA-256 planHash.
    expect(first.summary.planHash).toMatch(/^[a-f0-9]{64}$/)
    expect(first.summary.fileCount).toBe(3)
    expect(first.summary.totalAddedLines).toBe(5)
    expect(first.summary.totalRemovedLines).toBe(3)
    expect(first.summary.previewTruncated).toBe(false)
    expect(Buffer.byteLength(first.summary.preview, 'utf8')).toBeLessThanOrEqual(
      MAX_EDIT_PLAN_PREVIEW_BYTES
    )
    expect(first.summary.files.map((file) => [file.filePath, file.operation])).toEqual([
      ['a.ts', 'edited'],
      ['b.ts', 'replaced'],
      ['nested/c.ts', 'created']
    ])
    expect(first.summary.files[0].baseHash).toBe(computeContentHash(originalA))
    expect(first.summary.files[2].baseHash).toBeNull()
    expect(first.summary.files[0].diff).toContain('- export const alpha = 1')
    expect(first.summary.files[0].diff).toContain('+ export const alpha = 10')

    // Reversed operation order over the exact same pre/post state yields the exact same planHash.
    const reversed = await planEdits({
      cwd,
      operations: [...opsForward].reverse()
    })
    expect(reversed.summary.planHash).toBe(first.summary.planHash)

    // Apply preserves BOM & CRLF on edited file and writes all targets cleanly.
    const applied = await applyEditPlan({
      planHash: first.summary.planHash,
      store
    })
    expect(applied.applied).toBe(true)
    expect(applied.fileCount).toBe(3)
    expect(applied.syntaxDiagnostics).toEqual([])
    expect(await readFile(fileA, 'utf8')).toBe(
      '\uFEFFexport const alpha = 10\r\nexport const beta = 20\r\n'
    )
    expect(await readFile(fileB, 'utf8')).toBe('export const gamma = 30\nexport const delta = 40\n')
    expect(await readFile(fileC, 'utf8')).toBe('export const created = true\n')
  })

  it('user applies a plan when invalid bytes replace a literal replacement character, then disk stays untouched', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-charset-')
    const path = join(cwd, 'mixed.txt')
    await writeFile(path, 'before\n\uFFFD')
    const store = new EditPlanStore()
    const { summary } = await planEdits({
      cwd,
      store,
      operations: [
        {
          kind: 'edit',
          file_path: 'mixed.txt',
          edits: [{ old_string: 'before', new_string: 'after' }]
        }
      ]
    })
    const changed = Buffer.concat([Buffer.from('before\n'), Buffer.from([0xff])])
    await writeFile(path, changed)
    const error = await expectPlanError(applyEditPlan({ planHash: summary.planHash, store }))
    expect(error.code).toBe('toctou_violation')
    expect(await readFile(path)).toEqual(changed)
  })

  it('user plans changes when source or expanded output exceeds the file limit, then the size error is explicit', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-file-limit-')
    await writeFile(join(cwd, 'large.txt'), 'x'.repeat(MAX_WRITE_BYTES + 1))
    await writeFile(join(cwd, 'small.txt'), 'x'.repeat(1024))
    for (const operation of [
      { kind: 'edit', file_path: 'large.txt', edits: [{ old_string: 'y', new_string: 'a' }] },
      { kind: 'write', file_path: 'large.txt', content: 'small' },
      {
        kind: 'edit',
        file_path: 'small.txt',
        edits: [{ old_string: 'x', new_string: 'a'.repeat(1025), replace_all: true }]
      }
    ] satisfies EditPlanOp[]) {
      const error = await expectPlanError(planEdits({ cwd, operations: [operation] }))
      expect(error.code).toBe('size_limit_exceeded')
      expect(error.details).toMatchObject({
        path: operation.file_path,
        limitBytes: MAX_WRITE_BYTES
      })
    }
  })

  it('user plans oversized preview or total bytes when calling planEdits, then preview caps at 16 KiB and over 2 MiB rejects', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-limits-')
    const largeNewFile = Array.from(
      { length: 600 },
      (_, i) => `export const line_${i} = ${i}`
    ).join('\n')
    const planned = await planEdits({
      cwd,
      operations: [{ kind: 'write', file_path: 'big.ts', content: `${largeNewFile}\n` }]
    })
    expect(planned.summary.previewTruncated).toBe(true)
    expect(Buffer.byteLength(planned.summary.preview, 'utf8')).toBeLessThanOrEqual(
      MAX_EDIT_PLAN_PREVIEW_BYTES
    )
    expect(planned.summary.preview).toContain('[...preview truncated at 16 KiB]')

    // 3 files x 800 KiB each = 2.4 MiB > 2 MiB MAX_EDIT_PLAN_TOTAL_BYTES.
    const chunk = 'a'.repeat(800 * 1024)
    const error = await expectPlanError(
      planEdits({
        cwd,
        operations: [
          { kind: 'write', file_path: 'one.txt', content: chunk },
          { kind: 'write', file_path: 'two.txt', content: chunk },
          { kind: 'write', file_path: 'three.txt', content: chunk }
        ]
      })
    )
    expect(error.code).toBe('size_limit_exceeded')
    expect(error.message).toContain('2 MiB')
  })

  it('user targets protected paths when planning edits by default, then .env, .git/config, and package.json are rejected', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-protected-')
    await mkdir(join(cwd, '.git'), { recursive: true })
    await writeFile(join(cwd, '.env'), 'SECRET=old\n', 'utf8')
    await writeFile(join(cwd, '.git', 'config'), '[core]\n\tbare = false\n', 'utf8')
    await writeFile(join(cwd, 'package.json'), '{"name":"demo"}\n', 'utf8')

    for (const protectedFile of ['.env', '.git/config', 'package.json', '.mico/state.json']) {
      const error = await expectPlanError(
        planEdits({
          cwd,
          operations: [{ kind: 'write', file_path: protectedFile, content: 'pwned\n' }]
        })
      )
      expect(error.code).toBe('protected_path')
      expect(error.message).toContain(protectedFile)
    }

    // Explicit host override allows modifying protected paths when authorized.
    const store = new EditPlanStore()
    const allowed = await planEdits({
      cwd,
      store,
      allowProtectedPaths: true,
      operations: [
        {
          kind: 'edit',
          file_path: 'package.json',
          edits: [{ old_string: '"demo"', new_string: '"demo-updated"' }]
        }
      ]
    })
    await applyEditPlan({ planHash: allowed.summary.planHash, store })
    expect(await readFile(join(cwd, 'package.json'), 'utf8')).toBe('{"name":"demo-updated"}\n')
  })

  it('user targets outside workspace or escaping symlink when planning edits, then planner rejects workspace escape', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-escape-')
    const outside = await createTemporaryWorkspace('mico-edit-plan-outside-')
    const outsideFile = join(outside, 'secret.txt')
    await writeFile(outsideFile, 'outside-secret\n', 'utf8')
    await symlink(outsideFile, join(cwd, 'escape-link.txt'))

    const traversalError = await expectPlanError(
      planEdits({
        cwd,
        operations: [{ kind: 'write', file_path: '../escape.txt', content: 'nope\n' }]
      })
    )
    expect(traversalError.code).toBe('workspace_escape')

    const symlinkError = await expectPlanError(
      planEdits({
        cwd,
        operations: [
          {
            kind: 'edit',
            file_path: 'escape-link.txt',
            edits: [{ old_string: 'outside-secret', new_string: 'mutated' }]
          }
        ]
      })
    )
    expect(symlinkError.code).toBe('workspace_escape')
    expect(await readFile(outsideFile, 'utf8')).toBe('outside-secret\n')
  })

  it('user submits duplicate target paths or overlapping hunks when planning edits, then planner rejects cleanly', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-dups-')
    const fileA = join(cwd, 'a.ts')
    await writeFile(fileA, 'const a = 1\nconst b = 2\nconst c = 3\n', 'utf8')
    await symlink(fileA, join(cwd, 'alias-a.ts'))

    const directDup = await expectPlanError(
      planEdits({
        cwd,
        operations: [
          {
            kind: 'edit',
            file_path: 'a.ts',
            edits: [{ old_string: 'a = 1', new_string: 'a = 10' }]
          },
          {
            kind: 'edit',
            file_path: './a.ts',
            edits: [{ old_string: 'b = 2', new_string: 'b = 20' }]
          }
        ]
      })
    )
    expect(directDup.code).toBe('duplicate_target')

    const symlinkDup = await expectPlanError(
      planEdits({
        cwd,
        operations: [
          {
            kind: 'edit',
            file_path: 'a.ts',
            edits: [{ old_string: 'a = 1', new_string: 'a = 10' }]
          },
          {
            kind: 'edit',
            file_path: 'alias-a.ts',
            edits: [{ old_string: 'b = 2', new_string: 'b = 20' }]
          }
        ]
      })
    )
    expect(symlinkDup.code).toBe('duplicate_target')

    const overlapError = await expectPlanError(
      planEdits({
        cwd,
        operations: [
          {
            kind: 'edit',
            file_path: 'a.ts',
            edits: [
              { old_string: 'const a = 1\nconst b = 2', new_string: 'const a = 10\nconst b = 20' },
              { old_string: 'const b = 2\nconst c = 3', new_string: 'const b = 22\nconst c = 33' }
            ]
          }
        ]
      })
    )
    expect(overlapError.code).toBe('edit_failed')
    expect(overlapError.message).toContain('overlapping')

    // Schema bounds reject too many files or too many hunks per file.
    const tooManyFiles = Array.from({ length: MAX_EDIT_PLAN_FILES + 1 }, (_, index) => ({
      kind: 'write' as const,
      file_path: `f${index}.txt`,
      content: 'x\n'
    }))
    const tooManyFilesError = await expectPlanError(planEdits({ cwd, operations: tooManyFiles }))
    expect(tooManyFilesError.code).toBe('invalid_input')

    const tooManyHunks = Array.from({ length: MAX_EDIT_PLAN_HUNKS_PER_FILE + 1 }, (_, index) => ({
      old_string: `old_${index}`,
      new_string: `new_${index}`
    }))
    const tooManyHunksError = await expectPlanError(
      planEdits({
        cwd,
        operations: [{ kind: 'edit', file_path: 'a.ts', edits: tooManyHunks }]
      })
    )
    expect(tooManyHunksError.code).toBe('invalid_input')
  })

  it('user encounters disk drift between planEdits and applyEditPlan when applying, then apply aborts with zero partial writes', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-cas-')
    const fileA = join(cwd, 'a.ts')
    const fileB = join(cwd, 'b.ts')
    const fileC = join(cwd, 'c.ts')
    await writeFile(fileA, 'export const a = 1\n', 'utf8')
    await writeFile(fileB, 'export const b = 2\n', 'utf8')

    // Pre-plan CAS check via FileContentTracker rejects stale reads immediately.
    const tracker = new FileContentTracker()
    tracker.record(await realpath(fileA), 'export const a = 0\n')
    const stalePlanError = await expectPlanError(
      planEdits({
        cwd,
        contentTracker: tracker,
        operations: [
          {
            kind: 'edit',
            file_path: 'a.ts',
            edits: [{ old_string: 'a = 1', new_string: 'a = 2' }]
          }
        ]
      })
    )
    expect(stalePlanError.code).toBe('cas_conflict')

    // Plan succeeds with current baseline, then file B drifts on disk before apply.
    const store = new EditPlanStore()
    const planned = await planEdits({
      cwd,
      store,
      operations: [
        {
          kind: 'edit',
          file_path: 'a.ts',
          edits: [{ old_string: 'a = 1', new_string: 'a = 100' }]
        },
        {
          kind: 'edit',
          file_path: 'b.ts',
          edits: [{ old_string: 'b = 2', new_string: 'b = 200' }]
        }
      ]
    })

    await writeFile(fileB, 'export const b = 999\n', 'utf8')

    const driftError = await expectPlanError(
      applyEditPlan({ planHash: planned.summary.planHash, store })
    )
    expect(driftError.code).toBe('cas_conflict')
    // Zero partial writes: file A must remain untouched!
    expect(await readFile(fileA, 'utf8')).toBe('export const a = 1\n')
    expect(await readFile(fileB, 'utf8')).toBe('export const b = 999\n')

    // Creating a planned-absent file before apply also triggers CAS drift with zero partial writes.
    const createPlan = await planEdits({
      cwd,
      store,
      operations: [
        {
          kind: 'edit',
          file_path: 'a.ts',
          edits: [{ old_string: 'a = 1', new_string: 'a = 50' }]
        },
        {
          kind: 'write',
          file_path: 'c.ts',
          content: 'export const c = 3\n'
        }
      ]
    })
    await writeFile(fileC, 'export const c = 333\n', 'utf8')

    const createDriftError = await expectPlanError(
      applyEditPlan({ planHash: createPlan.summary.planHash, store })
    )
    expect(createDriftError.code).toBe('cas_conflict')
    expect(await readFile(fileA, 'utf8')).toBe('export const a = 1\n')
    expect(await readFile(fileC, 'utf8')).toBe('export const c = 333\n')
  })

  it('user swaps a planned target with a symlink before apply when TOCTOU occurs, then apply aborts before writing', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-toctou-')
    const fileA = join(cwd, 'a.ts')
    const fileB = join(cwd, 'b.ts')
    const decoy = join(cwd, 'decoy.ts')
    await writeFile(fileA, 'export const a = 1\n', 'utf8')
    await writeFile(fileB, 'export const b = 2\n', 'utf8')
    await writeFile(decoy, 'export const b = 2\n', 'utf8')

    const store = new EditPlanStore()
    const planned = await planEdits({
      cwd,
      store,
      operations: [
        {
          kind: 'edit',
          file_path: 'a.ts',
          edits: [{ old_string: 'a = 1', new_string: 'a = 9' }]
        },
        {
          kind: 'edit',
          file_path: 'b.ts',
          edits: [{ old_string: 'b = 2', new_string: 'b = 9' }]
        }
      ]
    })

    // Replace b.ts with a symlink to decoy.ts (same content, different canonical identity).
    await rm(fileB)
    await symlink(decoy, fileB)

    const toctouError = await expectPlanError(
      applyEditPlan({ planHash: planned.summary.planHash, store })
    )
    expect(toctouError.code).toBe('toctou_violation')
    expect(await readFile(fileA, 'utf8')).toBe('export const a = 1\n')
    expect(await readFile(decoy, 'utf8')).toBe('export const b = 2\n')
  })

  it('user applies a plan when creating a later parent fails, then the default writer restores the original bytes', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-default-rollback-')
    const file = join(cwd, 'a.txt')
    const original = Buffer.from('\uFEFFcafé\r\n')
    await writeFile(file, original)
    const store = new EditPlanStore()
    const { summary } = await planEdits({
      cwd,
      store,
      operations: [
        {
          kind: 'write',
          file_path: 'a.txt',
          expected_hash: computeContentHash(original.toString('utf8')).slice(0, 16).toUpperCase(),
          content: 'a much longer replacement'
        },
        { kind: 'write', file_path: 'z/new.txt', content: 'new' }
      ]
    })

    const failure = await expectPlanError(
      applyEditPlan({
        planHash: summary.planHash,
        store,
        fileOperations: {
          async mkdir(path) {
            if (basename(path) === 'z') throw new Error('Cannot create parent')
            await defaultWriteOperations.mkdir(path)
          }
        }
      })
    )

    expect(failure.code).toBe('apply_rolled_back')
    expect(failure.details).toMatchObject({ restoredFiles: ['a.txt'] })
    expect(await readFile(file)).toEqual(original)
  })

  it('user hits a mid-batch write failure when applying multi-file plan, then prior edits roll back byte-for-byte and new files are removed', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-rollback-')
    const fileExisting = join(cwd, '01-existing.ts')
    const fileFailing = join(cwd, '02-failing.ts')
    const createdDir = join(cwd, '00-new-dir')
    const fileCreated = join(createdDir, 'created.ts')

    const originalExisting = Buffer.from('\uFEFFexport const keep = 1\r\nexport const two = 2\r\n')
    const originalFailing = Buffer.from('export const target = "before"\n')
    await writeFile(fileExisting, originalExisting)
    await writeFile(fileFailing, originalFailing)

    const store = new EditPlanStore()
    const planned = await planEdits({
      cwd,
      store,
      operations: [
        {
          kind: 'write',
          file_path: '00-new-dir/created.ts',
          content: 'export const brandNew = true\n'
        },
        {
          kind: 'edit',
          file_path: '01-existing.ts',
          edits: [{ old_string: 'keep = 1', new_string: 'keep = 999' }]
        },
        {
          kind: 'edit',
          file_path: '02-failing.ts',
          edits: [{ old_string: '"before"', new_string: '"after"' }]
        }
      ]
    })

    // Simulate a partial write corruption + ENOSPC on the 3rd file during the first write attempt.
    let failingAttempts = 0
    const faultError = await expectPlanError(
      applyEditPlan({
        planHash: planned.summary.planHash,
        store,
        fileOperations: {
          async writeFile(targetPath, content) {
            if (targetPath.endsWith('02-failing.ts') && failingAttempts === 0) {
              failingAttempts += 1
              await defaultWriteOperations.writeFile(targetPath, 'PARTIAL_CORRUPT_CHUNK')
              throw new Error('Simulated ENOSPC mid-write')
            }
            await defaultWriteOperations.writeFile(targetPath, content)
          }
        }
      })
    )

    expect(faultError.code).toBe('apply_rolled_back')
    expect(faultError.message).toContain('02-failing.ts')
    expect(faultError.message).toContain('rolled back')

    // Newly created file and its newly created parent directory must be removed.
    expect(await pathExists(fileCreated)).toBe(false)
    expect(await pathExists(createdDir)).toBe(false)

    // Both the previously written file AND the partially corrupted failing file must match exact original bytes.
    expect(await readFile(fileExisting)).toEqual(originalExisting)
    expect(await readFile(fileFailing)).toEqual(originalFailing)

    // Because apply rolled back cleanly, the plan remains unconsumed and can succeed once disk recovers.
    const retryResult = await applyEditPlan({
      planHash: planned.summary.planHash,
      store,
      useGitSnapshotBackup: true
    })
    expect(retryResult.applied).toBe(true)
    expect(await pathExists(fileCreated)).toBe(true)
    expect(await readFile(fileExisting, 'utf8')).toBe(
      '\uFEFFexport const keep = 999\r\nexport const two = 2\r\n'
    )
    expect(await readFile(fileFailing, 'utf8')).toBe('export const target = "after"\n')
  })

  it('user re-applies a consumed, expired, or LRU-evicted planHash when calling apply, then store fails closed every time', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-store-')
    const fileA = join(cwd, 'a.ts')
    const fileB = join(cwd, 'b.ts')
    const fileC = join(cwd, 'c.ts')
    await writeFile(fileA, 'export const a = 1\n', 'utf8')
    await writeFile(fileB, 'export const b = 1\n', 'utf8')
    await writeFile(fileC, 'export const c = 1\n', 'utf8')

    let nowMs = 1_000_000
    const store = new EditPlanStore({
      maxPlans: 2,
      ttlMs: 5_000,
      now: () => nowMs
    })

    // Single-use consumption check.
    const planA = await planEdits({
      cwd,
      store,
      operations: [
        {
          kind: 'edit',
          file_path: 'a.ts',
          edits: [{ old_string: 'a = 1', new_string: 'a = 2' }]
        }
      ]
    })
    const appliedA = await applyEditPlan({ planHash: planA.summary.planHash, store })
    expect(appliedA.applied).toBe(true)

    const replayError = await expectPlanError(
      applyEditPlan({ planHash: planA.summary.planHash, store })
    )
    expect(replayError.code).toBe('plan_already_consumed')

    // LRU eviction check with maxPlans=2.
    const planB = await planEdits({
      cwd,
      store,
      operations: [
        {
          kind: 'edit',
          file_path: 'b.ts',
          edits: [{ old_string: 'b = 1', new_string: 'b = 2' }]
        }
      ]
    })
    const planC = await planEdits({
      cwd,
      store,
      operations: [
        {
          kind: 'edit',
          file_path: 'c.ts',
          edits: [{ old_string: 'c = 1', new_string: 'c = 2' }]
        }
      ]
    })
    // Touch planB so planC becomes least recently used.
    expect(store.get(planB.summary.planHash)).toBeDefined()
    const planA2 = await planEdits({
      cwd,
      store,
      operations: [
        {
          kind: 'edit',
          file_path: 'a.ts',
          edits: [{ old_string: 'a = 2', new_string: 'a = 3' }]
        }
      ]
    })
    expect(store.size).toBe(2)

    const evictedError = await expectPlanError(
      applyEditPlan({ planHash: planC.summary.planHash, store })
    )
    expect(evictedError.code).toBe('plan_not_found')

    // TTL expiration check with injected deterministic clock (no sleep).
    nowMs += 5_001
    const expiredError = await expectPlanError(
      applyEditPlan({ planHash: planA2.summary.planHash, store })
    )
    expect(expiredError.code).toBe('plan_expired')
  })

  it('user applies concurrent overlapping plans with reversed file order when executing in parallel, then sorted locks serialize without deadlock', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-concurrent-')
    const fileA = join(cwd, 'a.ts')
    const fileB = join(cwd, 'b.ts')
    await writeFile(fileA, 'export const a = 1\n', 'utf8')
    await writeFile(fileB, 'export const b = 1\n', 'utf8')

    const store = new EditPlanStore()
    const planOne = await planEdits({
      cwd,
      store,
      operations: [
        {
          kind: 'edit',
          file_path: 'a.ts',
          edits: [{ old_string: 'a = 1', new_string: 'a = 10' }]
        },
        {
          kind: 'edit',
          file_path: 'b.ts',
          edits: [{ old_string: 'b = 1', new_string: 'b = 10' }]
        }
      ]
    })
    const planTwo = await planEdits({
      cwd,
      store,
      operations: [
        {
          kind: 'edit',
          file_path: 'b.ts',
          edits: [{ old_string: 'b = 1', new_string: 'b = 20' }]
        },
        {
          kind: 'edit',
          file_path: 'a.ts',
          edits: [{ old_string: 'a = 1', new_string: 'a = 20' }]
        }
      ]
    })

    const enteredFirstWrite = Promise.withResolvers<void>()
    const releaseFirstWrite = Promise.withResolvers<void>()

    const firstApply = applyEditPlan({
      planHash: planOne.summary.planHash,
      store,
      fileOperations: {
        async writeFile(targetPath, content) {
          if (targetPath.endsWith('a.ts')) {
            enteredFirstWrite.resolve()
            await releaseFirstWrite.promise
          }
          await defaultWriteOperations.writeFile(targetPath, content)
        }
      }
    })

    await enteredFirstWrite.promise

    // Launch second plan touching the same files in reversed input order while first holds both locks.
    const secondApply = applyEditPlan({
      planHash: planTwo.summary.planHash,
      store
    })

    releaseFirstWrite.resolve()

    const firstResult = await firstApply
    expect(firstResult.applied).toBe(true)

    // Second plan serializes cleanly behind first, detects CAS drift on both files, and aborts without deadlock or partial writes.
    const secondError = await expectPlanError(secondApply)
    expect(secondError.code).toBe('cas_conflict')
    expect(await readFile(fileA, 'utf8')).toBe('export const a = 10\n')
    expect(await readFile(fileB, 'utf8')).toBe('export const b = 10\n')
  })

  it('user applies edits with checkSyntax when committing, then tracker and diagnostics update', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-syntax-')
    const validTs = join(cwd, 'valid.ts')
    const brokenJson = join(cwd, 'broken.json')
    const brokenTs = join(cwd, 'broken.ts')
    await writeFile(validTs, 'export const ok: number = 1\n', 'utf8')
    await writeFile(brokenJson, '{"valid": true}\n', 'utf8')
    await writeFile(brokenTs, 'export const value: number = 2\n', 'utf8')

    const store = new EditPlanStore()
    const tracker = new FileContentTracker()
    const canonicalValidTs = await realpath(validTs)
    const canonicalBrokenJson = await realpath(brokenJson)
    const canonicalBrokenTs = await realpath(brokenTs)
    tracker.record(canonicalValidTs, 'export const ok: number = 1\n')
    tracker.record(canonicalBrokenJson, '{"valid": true}\n')
    tracker.record(canonicalBrokenTs, 'export const value: number = 2\n')

    const planned = await planEdits({
      cwd,
      store,
      contentTracker: tracker,
      operations: [
        {
          kind: 'edit',
          file_path: 'valid.ts',
          edits: [{ old_string: '= 1', new_string: '= 42' }]
        },
        {
          kind: 'write',
          file_path: 'broken.json',
          content: '{ "unclosed": \n'
        },
        {
          kind: 'edit',
          file_path: 'broken.ts',
          edits: [{ old_string: 'export const value: number = 2', new_string: 'export const = ;' }]
        }
      ]
    })

    const applied = await applyEditPlan({
      planHash: planned.summary.planHash,
      store,
      contentTracker: tracker
    })

    expect(applied.applied).toBe(true)
    expect(applied.fileCount).toBe(3)
    expect(applied.syntaxDiagnostics.map((item) => item.filePath)).toEqual([
      'broken.json',
      'broken.ts'
    ])
    expect(applied.files[0].syntaxError).toBeUndefined()
    expect(applied.files[1].syntaxError).toBeDefined()
    expect(applied.files[2].syntaxError).toBeDefined()

    // FileContentTracker is synchronized with post-apply hashes for all committed files.
    expect(tracker.get(canonicalValidTs)?.sha256).toBe(
      computeContentHash('export const ok: number = 42\n')
    )
    expect(tracker.get(canonicalBrokenJson)?.sha256).toBe(computeContentHash('{ "unclosed": \n'))
    expect(tracker.get(canonicalBrokenTs)?.sha256).toBe(computeContentHash('export const = ;\n'))
  })

  it('user applies the same planHash concurrently or after deletion when racing, then duplicate apply and drift reject fail-closed', async () => {
    const cwd = await createTemporaryWorkspace('mico-edit-plan-races-')
    const fileA = join(cwd, 'a.ts')
    const fileB = join(cwd, 'b.ts')
    await writeFile(fileA, 'export const a = 1\n', 'utf8')
    await writeFile(fileB, 'export const b = 1\n', 'utf8')

    // Missing file on kind='edit' and expected_hash on nonexistent kind='write' both fail cleanly.
    const missingEditErr = await expectPlanError(
      planEdits({
        cwd,
        operations: [
          {
            kind: 'edit',
            file_path: 'does-not-exist.ts',
            edits: [{ old_string: 'x', new_string: 'y' }]
          }
        ]
      })
    )
    expect(missingEditErr.code).toBe('edit_failed')

    const missingWriteHashErr = await expectPlanError(
      planEdits({
        cwd,
        operations: [
          {
            kind: 'write',
            file_path: 'new.ts',
            content: 'export const x = 1\n',
            expected_hash: '0123456789abcdef'
          }
        ]
      })
    )
    expect(missingWriteHashErr.code).toBe('cas_conflict')

    const store = new EditPlanStore()
    const planned = await planEdits({
      cwd,
      store,
      operations: [
        {
          kind: 'edit',
          file_path: 'a.ts',
          edits: [{ old_string: 'a = 1', new_string: 'a = 2' }],
          expected_hash: computeContentHash('export const a = 1\n').slice(0, 16)
        }
      ]
    })

    // Deleting a planned file before apply triggers CAS conflict with zero writes.
    await rm(fileA)
    const deletedDriftErr = await expectPlanError(
      applyEditPlan({ planHash: planned.summary.planHash, store })
    )
    expect(deletedDriftErr.code).toBe('cas_conflict')

    // Recreate fileA and test concurrent double-apply of the exact same planHash.
    await writeFile(fileA, 'export const a = 1\n', 'utf8')
    const enteredWrite = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const firstApply = applyEditPlan({
      planHash: planned.summary.planHash,
      store,
      fileOperations: {
        async writeFile(targetPath, content) {
          enteredWrite.resolve()
          await releaseWrite.promise
          await defaultWriteOperations.writeFile(targetPath, content)
        }
      }
    })

    await enteredWrite.promise
    const concurrentSameHashErr = await expectPlanError(
      applyEditPlan({ planHash: planned.summary.planHash, store })
    )
    expect(concurrentSameHashErr.code).toBe('plan_already_consumed')

    releaseWrite.resolve()
    const committed = await firstApply
    expect(committed.applied).toBe(true)
    expect(await readFile(fileA, 'utf8')).toBe('export const a = 2\n')

    // Invalid planHash format fails closed before touching store.
    const invalidHashErr = await expectPlanError(
      applyEditPlan({ planHash: 'not-a-valid-sha256', store })
    )
    expect(invalidHashErr.code).toBe('invalid_input')

    // Mid-batch failure before modifying file B rolls back file A cleanly without touching pristine file B.
    await writeFile(fileA, 'export const a = 10\n', 'utf8')
    const rollbackPlan = await planEdits({
      cwd,
      store,
      operations: [
        {
          kind: 'edit',
          file_path: 'a.ts',
          edits: [{ old_string: 'a = 10', new_string: 'a = 11' }]
        },
        {
          kind: 'edit',
          file_path: 'b.ts',
          edits: [{ old_string: 'b = 1', new_string: 'b = 2' }]
        }
      ]
    })
    const pristineThrowErr = await expectPlanError(
      applyEditPlan({
        planHash: rollbackPlan.summary.planHash,
        store,
        fileOperations: {
          async writeFile(targetPath, content) {
            if (targetPath.endsWith('b.ts')) {
              throw new Error('Permission denied before write')
            }
            await defaultWriteOperations.writeFile(targetPath, content)
          }
        }
      })
    )
    expect(pristineThrowErr.code).toBe('apply_rolled_back')
    expect(await readFile(fileA, 'utf8')).toBe('export const a = 10\n')
    expect(await readFile(fileB, 'utf8')).toBe('export const b = 1\n')
  })
})

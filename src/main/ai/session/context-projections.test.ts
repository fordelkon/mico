import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CasBlobStore, computeArtifactHandle } from '@main/data/cas-blob-store'
import { SessionDatabase } from '@main/data/sessions/database'
import type { ContextProjectionSnapshot, ExecutionProfileSnapshot } from '@mico/protocol'
import {
  ContextProjectionArtifactPreviewSchema,
  ContextProjectionArtifactRequestSchema,
  SessionContextProjectionsSchema
} from '@shared/ipc/schemas/context-projection'
import { afterEach, describe, expect, it } from 'vitest'
import { MAX_ARTIFACT_PREVIEW_CHARS, MAX_STORED_PROJECTION_STEPS } from './context-projections'
import { SqliteSessionStore } from './sqlite-session-store'

const databases: SessionDatabase[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const db of databases.splice(0)) db.close()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const profile: ExecutionProfileSnapshot = {
  modelEntryId: 'model-1',
  providerId: 'anthropic',
  modelId: 'claude-sonnet-4-5',
  thinkingEffort: 'medium',
  configurationDigest: 'digest-1'
}

function createSnapshot(
  stepIndex: number,
  promptText: string,
  options: {
    systemText?: string
    extraPartText?: string
    duplicateSystemPart?: boolean
    createdAt?: number
  } = {}
): ContextProjectionSnapshot {
  const systemText = options.systemText ?? 'You are Mico.'
  const systemBytes = Buffer.byteLength(systemText, 'utf8')
  const promptBytes = Buffer.byteLength(promptText, 'utf8')
  const systemParts: ContextProjectionSnapshot['blocks'][number]['parts'] = [
    {
      type: 'text',
      text: systemText,
      rawBytes: systemBytes,
      projectedBytes: systemBytes,
      estimatedTokens: Math.max(4, Math.ceil(systemBytes / 4)),
      transforms: []
    }
  ]
  if (options.duplicateSystemPart) {
    systemParts.push({
      type: 'text',
      text: systemText,
      rawBytes: systemBytes,
      projectedBytes: systemBytes,
      estimatedTokens: Math.max(4, Math.ceil(systemBytes / 4)),
      transforms: []
    })
  }
  const userParts: ContextProjectionSnapshot['blocks'][number]['parts'] = [
    {
      type: 'text',
      text: promptText,
      rawBytes: promptBytes,
      projectedBytes: promptBytes,
      estimatedTokens: Math.max(12, Math.ceil(promptBytes / 4)),
      transforms: []
    }
  ]
  if (options.extraPartText !== undefined) {
    const extraBytes = Buffer.byteLength(options.extraPartText, 'utf8')
    userParts.push({
      type: 'text',
      text: options.extraPartText,
      rawBytes: extraBytes,
      projectedBytes: extraBytes,
      estimatedTokens: Math.max(4, Math.ceil(extraBytes / 4)),
      transforms: []
    })
  }
  return {
    schemaVersion: 1,
    stepIndex,
    createdAt: options.createdAt ?? 1_700_000_000_000 + stepIndex * 1_000,
    modelId: profile.modelId,
    providerId: profile.providerId,
    userPromptPreview: promptText.slice(0, 120),
    measurement: {
      policyId: 'unicode-heuristic-v1',
      estimatedInputTokens: 420 + stepIndex * 100,
      modelEntryId: profile.modelEntryId,
      contextWindow: 200_000,
      maxTokens: 8_192,
      applicationInputBudgetTokens: 48_000,
      breakdown: {
        systemAndTools: 300,
        workspaceGuidance: 40,
        skillsAndMcpCatalog: 20,
        recalledMemory: 10,
        conversationText: 50 + stepIndex * 100,
        toolObservations: 0,
        reasoning: 0
      }
    },
    pipeline: {
      promptPreset: 'standard',
      taskPhase: 'planning_or_qa',
      cacheRetention: 'short',
      toolChoice: 'auto',
      toolsAllowed: true,
      toolsPinnedForCache: false,
      toolCount: 1,
      thinkingEffort: 'medium',
      idleTtlExpired: false,
      midTurnSnipEnabled: false,
      snippedCount: 0,
      foldedCount: 0,
      shortenedToolResults: 0,
      archivedToolInputs: 0,
      reclaimedObservationTokens: 0,
      calibrationFactor: 1,
      calibrationSamples: 0,
      firstDivergenceIndex: null,
      toolsDigestChanged: false,
      prefixCacheStableBlocks: stepIndex > 1 ? 2 : 0,
      budgetExceeded: false,
      wireProtocol: 'anthropic-compatible',
      anthropicCacheBreakpointIndices: [1]
    },
    decisions: [
      {
        source: 'root_guidance',
        label: 'Root project guidance',
        status: 'admitted',
        tokens: 40,
        reason: 'Admitted in Ring-1 immutable prefix'
      }
    ],
    tools: [{ name: 'Read', tokens: 90, descriptionPreview: 'Read a workspace file.' }],
    blocks: [
      {
        index: 0,
        role: 'system',
        ring: 'ring1_system',
        source: 'system_prompt',
        bucket: 'systemAndTools',
        label: 'System prompt (standard)',
        estimatedTokens: 210,
        rawBytes: systemBytes,
        projectedBytes: systemBytes,
        transforms: [],
        parts: systemParts
      },
      {
        index: 1,
        role: 'user',
        ring: 'history',
        source: 'user_message',
        bucket: 'conversationText',
        label: 'User prompt #1',
        estimatedTokens: 50,
        rawBytes: promptBytes,
        projectedBytes: promptBytes,
        transforms: [],
        parts: userParts
      }
    ]
  }
}

async function openStore(): Promise<{ database: SessionDatabase; store: SqliteSessionStore }> {
  const dir = await mkdtemp(join(tmpdir(), 'mico-ctx-proj-'))
  tempDirs.push(dir)
  const database = new SessionDatabase({ getUserDataPath: () => dir })
  databases.push(database)
  await database.initialize()
  let counter = 0
  const store = new SqliteSessionStore({
    database,
    createId: () => `id-${++counter}`,
    now: () => 1_700_000_000_000 + counter * 10
  })
  return { database, store }
}

describe('Session context projection persistence', () => {
  it('user inspects step projections when a turn runs and settles, then usage pairs and delete prunes blobs', async () => {
    const { database, store } = await openStore()
    const session = store.createSession({
      title: 'Projection Test',
      defaultProfile: profile,
      projectId: 'proj-1',
      cwd: '/tmp/workspace'
    })

    const handle = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-1',
      userMessage: {
        role: 'user',
        parts: [{ type: 'text', text: 'Explain how context projection works.' }]
      },
      profile,
      retry: false
    })

    // Step 1 recorded pre-call while run is still active.
    handle.recordContextProjection?.(1, createSnapshot(1, 'Explain how context projection works.'))
    // Idempotent overwrite with identical payload keeps CAS blob ref_count exact.
    handle.recordContextProjection?.(1, createSnapshot(1, 'Explain how context projection works.'))

    const midRun = store.getSessionContextProjections(session.id)
    expect(midRun.steps).toHaveLength(1)
    expect(midRun.steps[0]).toMatchObject({
      runId: handle.runId,
      turnOrdinal: 1,
      stepIndex: 1,
      runStatus: 'running',
      estimatedInputTokens: 520,
      reportedInputTokens: null,
      hasDetail: true,
      userPromptPreview: 'Explain how context projection works.',
      thinkingEffort: 'medium',
      taskPhase: 'planning_or_qa',
      wireProtocol: 'anthropic-compatible',
      calibrationFactor: 1,
      idleTtlExpired: false,
      toolsDigestChanged: false,
      budgetExceeded: false
    })

    // Step 1 settles with provider-reported usage.
    handle.recordModelStep({
      index: 1,
      assistant: { role: 'assistant', parts: [{ type: 'text', text: 'Here is how it works.' }] },
      usage: {
        inputTokens: 480,
        cachedInputTokens: 320,
        outputTokens: 65,
        totalTokens: 545
      }
    })
    handle.complete({
      role: 'assistant',
      parts: [{ type: 'text', text: 'Here is how it works.' }]
    })

    // Late write on a settled run must be ignored cleanly.
    handle.recordContextProjection?.(2, createSnapshot(2, 'Late step after settlement'))

    const settled = store.getSessionContextProjections(session.id)
    expect(settled.steps).toHaveLength(1)
    expect(settled.steps[0]).toMatchObject({
      runId: handle.runId,
      stepIndex: 1,
      runStatus: 'completed',
      estimatedInputTokens: 520,
      reportedInputTokens: 480,
      reportedCachedInputTokens: 320,
      reportedOutputTokens: 65,
      hasDetail: true
    })

    const detail = store.getStepContextProjectionDetail({
      sessionId: session.id,
      runId: handle.runId,
      stepIndex: 1
    })
    expect(detail?.blocks).toHaveLength(2)
    expect(detail?.reportedUsage).toEqual({
      inputTokens: 480,
      outputTokens: 65,
      reasoningTokens: null,
      cachedInputTokens: 320,
      cacheWriteTokens: null,
      totalTokens: 545
    })

    // Deleting the session cascades projection rows, blob refs, and prunes every CAS blob.
    store.deleteSession(session.id)
    expect(
      database.connection.prepare('SELECT COUNT(*) FROM model_step_projections').pluck().get()
    ).toBe(0)
    expect(
      database.connection.prepare('SELECT COUNT(*) FROM projection_blob_refs').pluck().get()
    ).toBe(0)
    expect(database.connection.prepare('SELECT COUNT(*) FROM blobs').pluck().get()).toBe(0)
  })

  it('user loads projections when a historical model step predates projection capture, then step metadata lists gracefully with hasDetail false', async () => {
    const { store } = await openStore()
    const session = store.createSession({
      title: 'Legacy Step Session',
      defaultProfile: profile,
      projectId: 'proj-1',
      cwd: '/tmp/workspace'
    })

    const handle = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-legacy',
      userMessage: {
        role: 'user',
        parts: [{ type: 'text', text: 'Legacy prompt' }]
      },
      profile,
      retry: false
    })
    handle.recordModelStep({
      index: 1,
      assistant: { role: 'assistant', parts: [{ type: 'text', text: 'Legacy reply' }] },
      usage: { inputTokens: 150, outputTokens: 25, totalTokens: 175 }
    })
    handle.complete({
      role: 'assistant',
      parts: [{ type: 'text', text: 'Legacy reply' }]
    })

    const overview = store.getSessionContextProjections(session.id)
    expect(overview.steps).toHaveLength(1)
    expect(overview.steps[0]).toMatchObject({
      runId: handle.runId,
      stepIndex: 1,
      hasDetail: false,
      estimatedInputTokens: null,
      reportedInputTokens: 150,
      reportedOutputTokens: 25
    })
    expect(
      store.getStepContextProjectionDetail({
        sessionId: session.id,
        runId: handle.runId,
        stepIndex: 1
      })
    ).toBeNull()
  })

  it('user records multi-step projections when system prompt and tools repeat, then CAS stores each once and delete prunes all blobs', async () => {
    const { database, store } = await openStore()
    const session = store.createSession({
      title: 'CAS Dedup Session',
      defaultProfile: profile,
      projectId: 'proj-1',
      cwd: '/tmp/workspace'
    })
    const handle = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-dedup',
      userMessage: {
        role: 'user',
        parts: [{ type: 'text', text: 'Run multi-step workflow.' }]
      },
      profile,
      retry: false
    })

    const sharedSystemPrompt = `Shared system prompt instructions. ${'Follow every repository invariant carefully. '.repeat(12)}`
    const replaceablePart = `Initial step-3 body. ${'ephemeral-content-before-overwrite '.repeat(12)}`
    const updatedPart = `Updated step-3 body. ${'replacement-content-after-overwrite '.repeat(12)}`

    handle.recordContextProjection?.(
      1,
      createSnapshot(1, 'Step 1 user message', { systemText: sharedSystemPrompt })
    )
    // Duplicate identical large part twice inside step 2 to prove same-step ref dedup.
    handle.recordContextProjection?.(
      2,
      createSnapshot(2, 'Step 2 user message', {
        systemText: sharedSystemPrompt,
        duplicateSystemPart: true
      })
    )
    // Record step 3 and then overwrite with changed large part text to prove orphan pruning.
    handle.recordContextProjection?.(
      3,
      createSnapshot(3, 'Step 3 initial', {
        systemText: sharedSystemPrompt,
        extraPartText: replaceablePart
      })
    )
    handle.recordContextProjection?.(
      3,
      createSnapshot(3, 'Step 3 updated', {
        systemText: sharedSystemPrompt,
        extraPartText: updatedPart
      })
    )

    const blobs = new CasBlobStore(database.connection)
    const db = database.connection

    // Find the shared system prompt blob and tools blob directly in CAS.
    const allBlobs = db
      .prepare<[], { digest: string; ref_count: number }>('SELECT digest, ref_count FROM blobs')
      .all()
    const systemBlobs = allBlobs.filter((row) => blobs.getText(row.digest) === sharedSystemPrompt)
    const expectedToolsJson = JSON.stringify([
      { name: 'Read', tokens: 90, descriptionPreview: 'Read a workspace file.' }
    ])
    const toolsBlobs = allBlobs.filter((row) => blobs.getText(row.digest) === expectedToolsJson)
    const replacedBlobs = allBlobs.filter((row) => blobs.getText(row.digest) === replaceablePart)
    const updatedBlobs = allBlobs.filter((row) => blobs.getText(row.digest) === updatedPart)

    expect(systemBlobs).toHaveLength(1)
    expect(systemBlobs[0]?.ref_count).toBe(3)
    expect(toolsBlobs).toHaveLength(1)
    expect(toolsBlobs[0]?.ref_count).toBe(3)
    expect(replacedBlobs).toHaveLength(0)
    expect(updatedBlobs).toHaveLength(1)
    expect(updatedBlobs[0]?.ref_count).toBe(1)

    // Hydrated details return full original texts and tools cleanly across all 3 steps.
    const detail1 = store.getStepContextProjectionDetail({
      sessionId: session.id,
      runId: handle.runId,
      stepIndex: 1
    })
    const detail2 = store.getStepContextProjectionDetail({
      sessionId: session.id,
      runId: handle.runId,
      stepIndex: 2
    })
    const detail3 = store.getStepContextProjectionDetail({
      sessionId: session.id,
      runId: handle.runId,
      stepIndex: 3
    })
    expect(detail1?.blocks[0]?.parts[0]?.text).toBe(sharedSystemPrompt)
    expect(detail1?.tools).toEqual([
      { name: 'Read', tokens: 90, descriptionPreview: 'Read a workspace file.' }
    ])
    expect(detail2?.blocks[0]?.parts).toHaveLength(2)
    expect(detail2?.blocks[0]?.parts[1]?.text).toBe(sharedSystemPrompt)
    expect(detail3?.blocks[1]?.parts[1]?.text).toBe(updatedPart)

    handle.complete({
      role: 'assistant',
      parts: [{ type: 'text', text: 'Done.' }]
    })
    store.deleteSession(session.id)
    expect(db.prepare('SELECT COUNT(*) FROM projection_blob_refs').pluck().get()).toBe(0)
    expect(db.prepare('SELECT COUNT(*) FROM model_step_projections').pluck().get()).toBe(0)
    expect(db.prepare('SELECT COUNT(*) FROM blobs').pluck().get()).toBe(0)
  })

  it('user records steps beyond retention limit when a session grows long, then oldest projections and unreferenced blobs are pruned', async () => {
    const { database, store } = await openStore()
    const session = store.createSession({
      title: 'Retention Session',
      defaultProfile: profile,
      projectId: 'proj-1',
      cwd: '/tmp/workspace'
    })
    const handle = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-retention',
      userMessage: {
        role: 'user',
        parts: [{ type: 'text', text: 'Long running turn.' }]
      },
      profile,
      retry: false
    })

    const sharedSystemPrompt = `Retention shared system prompt. ${'Invariant block content. '.repeat(14)}`
    const totalSteps = MAX_STORED_PROJECTION_STEPS + 5
    const step1UniquePrompt = `Step #1 unique long payload ${'alpha-one-'.repeat(35)}`

    for (let step = 1; step <= totalSteps; step++) {
      const prompt =
        step === 1
          ? step1UniquePrompt
          : `Step #${step} unique long payload ${`token-${step}-`.repeat(30)}`
      handle.recordContextProjection?.(
        step,
        createSnapshot(step, prompt, { systemText: sharedSystemPrompt })
      )
    }

    const db = database.connection
    const blobs = new CasBlobStore(db)
    expect(
      db
        .prepare<[string], number>(
          'SELECT COUNT(*) FROM model_step_projections WHERE session_id = ?'
        )
        .pluck()
        .get(session.id)
    ).toBe(MAX_STORED_PROJECTION_STEPS)

    // Oldest 5 steps (1..5) were pruned; newest 120 (6..125) remain readable.
    expect(
      store.getStepContextProjectionDetail({
        sessionId: session.id,
        runId: handle.runId,
        stepIndex: 1
      })
    ).toBeNull()
    expect(
      store.getStepContextProjectionDetail({
        sessionId: session.id,
        runId: handle.runId,
        stepIndex: 6
      })?.stepIndex
    ).toBe(6)
    expect(
      store.getStepContextProjectionDetail({
        sessionId: session.id,
        runId: handle.runId,
        stepIndex: totalSteps
      })?.stepIndex
    ).toBe(totalSteps)

    // Shared system prompt ref_count matches retained count exactly; pruned step 1 blob is gone.
    const allBlobs = db
      .prepare<[], { digest: string; ref_count: number }>('SELECT digest, ref_count FROM blobs')
      .all()
    const sharedSystemRows = allBlobs.filter(
      (row) => blobs.getText(row.digest) === sharedSystemPrompt
    )
    expect(sharedSystemRows).toHaveLength(1)
    expect(sharedSystemRows[0]?.ref_count).toBe(MAX_STORED_PROJECTION_STEPS)
    expect(allBlobs.some((row) => blobs.getText(row.digest) === step1UniquePrompt)).toBe(false)
    expect(allBlobs.some((row) => row.ref_count <= 0)).toBe(false)
  })

  it('user loads projections when blobs are corrupt or legacy metadata is null, then overview falls back and detail returns null', async () => {
    const { database, store } = await openStore()
    const session = store.createSession({
      title: 'Resilience Session',
      defaultProfile: profile,
      projectId: 'proj-1',
      cwd: '/tmp/workspace'
    })

    // Turn 1: historical model step with legacy NULL provider_id and model_id on runs.
    const legacyTurn = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-null-meta',
      userMessage: {
        role: 'user',
        parts: [{ type: 'text', text: 'Null metadata turn' }]
      },
      profile,
      retry: false
    })
    legacyTurn.recordModelStep({
      index: 1,
      assistant: { role: 'assistant', parts: [{ type: 'text', text: 'Reply' }] },
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
    })
    legacyTurn.complete({
      role: 'assistant',
      parts: [{ type: 'text', text: 'Reply' }]
    })
    const db = database.connection
    db.prepare('UPDATE runs SET model_id = NULL, provider_id = NULL WHERE id = ?').run(
      legacyTurn.runId
    )

    // Turn 2: record 3 steps: one corrupt gzip, one corrupt JSON, and one legacy v1 inline snapshot.
    const turn2 = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-corrupt',
      userMessage: {
        role: 'user',
        parts: [{ type: 'text', text: 'Corrupt blob turn' }]
      },
      profile,
      retry: false
    })
    turn2.recordContextProjection?.(1, createSnapshot(1, 'Corrupt gzip step'))
    turn2.recordContextProjection?.(2, createSnapshot(2, 'Corrupt json step'))
    turn2.recordContextProjection?.(3, createSnapshot(3, 'Legacy v1 inline step'))

    const step1Digest = db
      .prepare<[string, number], string>(
        'SELECT projection_blob_digest FROM model_step_projections WHERE run_id = ? AND step_index = ?'
      )
      .pluck()
      .get(turn2.runId, 1)
    const step2Digest = db
      .prepare<[string, number], string>(
        'SELECT projection_blob_digest FROM model_step_projections WHERE run_id = ? AND step_index = ?'
      )
      .pluck()
      .get(turn2.runId, 2)

    db.prepare("UPDATE blobs SET compression = 'gzip', payload = ? WHERE digest = ?").run(
      Buffer.from('corrupt-not-gzip-bytes'),
      step1Digest
    )
    db.prepare("UPDATE blobs SET compression = 'none', payload = ? WHERE digest = ?").run(
      Buffer.from('{not valid json'),
      step2Digest
    )

    // Replace step 3 manifest with a legacy v1 inline snapshot (no manifestVersion field).
    const blobs = new CasBlobStore(db)
    const legacyV1Snapshot = createSnapshot(3, 'Legacy v1 inline payload')
    const legacyBlob = blobs.putText(JSON.stringify(legacyV1Snapshot), {
      encoding: 'json',
      txId: 1,
      now: legacyV1Snapshot.createdAt
    })
    db.prepare(
      'UPDATE model_step_projections SET projection_blob_digest = ? WHERE run_id = ? AND step_index = ?'
    ).run(legacyBlob.digest, turn2.runId, 3)

    const overview = store.getSessionContextProjections(session.id)
    const legacyRow = overview.steps.find((step) => step.runId === legacyTurn.runId)
    expect(legacyRow).toMatchObject({
      modelId: 'unknown',
      providerId: 'unknown',
      hasDetail: false
    })

    // Corrupt gzip & corrupt JSON return null without throwing across IPC.
    expect(
      store.getStepContextProjectionDetail({
        sessionId: session.id,
        runId: turn2.runId,
        stepIndex: 1
      })
    ).toBeNull()
    expect(
      store.getStepContextProjectionDetail({
        sessionId: session.id,
        runId: turn2.runId,
        stepIndex: 2
      })
    ).toBeNull()

    // Legacy v1 inline snapshot still hydrates cleanly.
    const v1Detail = store.getStepContextProjectionDetail({
      sessionId: session.id,
      runId: turn2.runId,
      stepIndex: 3
    })
    expect(v1Detail?.userPromptPreview).toBe('Legacy v1 inline payload')
    expect(v1Detail?.blocks[1]?.parts[0]?.text).toBe('Legacy v1 inline payload')
  })

  it('user switches branches when forked runs have projections, then only the active branch steps appear in overview', async () => {
    const { database, store } = await openStore()
    const session = store.createSession({
      title: 'Branch Isolation Session',
      defaultProfile: profile,
      projectId: 'proj-1',
      cwd: '/tmp/workspace'
    })

    const mainRun = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-main',
      userMessage: {
        role: 'user',
        parts: [{ type: 'text', text: 'Main branch prompt' }]
      },
      profile,
      retry: false
    })
    mainRun.recordContextProjection?.(1, createSnapshot(1, 'Main branch prompt'))
    mainRun.complete({
      role: 'assistant',
      parts: [{ type: 'text', text: 'Main reply' }]
    })

    const targetNodeId = database.connection
      .prepare<[string], string>(
        'SELECT id FROM session_nodes WHERE session_id = ? ORDER BY session_sequence DESC LIMIT 1'
      )
      .pluck()
      .get(session.id)
    expect(targetNodeId).toBeDefined()

    const forkedBranch = store.branchSession(session.id, targetNodeId!, {
      name: 'experiment',
      activate: true
    })
    const forkedRun = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-fork',
      userMessage: {
        role: 'user',
        parts: [{ type: 'text', text: 'Forked branch prompt' }]
      },
      profile,
      retry: false
    })
    forkedRun.recordContextProjection?.(1, createSnapshot(1, 'Forked branch prompt'))
    forkedRun.complete({
      role: 'assistant',
      parts: [{ type: 'text', text: 'Forked reply' }]
    })

    const forkedOverview = store.getSessionContextProjections(session.id)
    expect(forkedOverview.steps.map((step) => step.runId)).toEqual([forkedRun.runId])

    store.switchBranch(session.id, 'main')
    const mainOverview = store.getSessionContextProjections(session.id)
    expect(mainOverview.steps.map((step) => step.runId)).toEqual([mainRun.runId])
    expect(
      store.getStepContextProjectionDetail({
        sessionId: session.id,
        runId: forkedRun.runId,
        stepIndex: 1
      })
    ).toBeNull()

    store.switchBranch(session.id, forkedBranch.id)
    expect(store.getSessionContextProjections(session.id).steps.map((step) => step.runId)).toEqual([
      forkedRun.runId
    ])
  })

  it('user inspects auxiliary steps and raw artifacts when reading previews, then auxiliary usage lists and secrets are redacted', async () => {
    const { store } = await openStore()
    const session = store.createSession({
      title: 'Auxiliary & Artifact Session',
      defaultProfile: profile,
      projectId: 'proj-1',
      cwd: '/tmp/workspace'
    })
    const handle = store.beginTurn({
      sessionId: session.id,
      requestId: 'req-aux',
      userMessage: {
        role: 'user',
        parts: [{ type: 'text', text: 'Inspect auxiliary usage and artifacts.' }]
      },
      profile,
      retry: false
    })

    store.auxiliaryUsage.recordStep({
      id: 'aux-1',
      sessionId: session.id,
      runId: handle.runId,
      sourceKind: 'subagent_step',
      traceId: 'trace-1',
      spanId: 'span-1',
      role: 'research',
      providerId: 'anthropic',
      modelId: 'claude-haiku-4-5',
      usage: {
        inputTokens: 1_200,
        outputTokens: 300,
        cachedInputTokens: 400,
        cacheWriteTokens: 100,
        totalTokens: 1_500
      },
      durationMs: 850,
      createdAt: 1_700_000_001_000
    })
    store.auxiliaryUsage.recordStep({
      id: 'aux-2',
      sessionId: session.id,
      runId: handle.runId,
      sourceKind: 'critic_step',
      traceId: 'trace-1',
      spanId: 'span-2',
      role: 'critic',
      providerId: 'openai',
      modelId: 'gpt-5',
      usage: {
        inputTokens: 900,
        outputTokens: 180,
        totalTokens: 1_080
      },
      durationMs: 420,
      createdAt: 1_700_000_002_000
    })

    const overview = SessionContextProjectionsSchema.parse(
      store.getSessionContextProjections(session.id)
    )
    expect(overview.auxiliarySteps).toEqual([
      {
        id: 'aux-2',
        runId: handle.runId,
        sourceKind: 'critic_step',
        role: 'critic',
        modelId: 'gpt-5',
        providerId: 'openai',
        inputTokens: 900,
        outputTokens: 180,
        cachedInputTokens: null,
        cacheWriteTokens: null,
        totalTokens: 1_080,
        durationMs: 420,
        createdAt: 1_700_000_002_000
      },
      {
        id: 'aux-1',
        runId: handle.runId,
        sourceKind: 'subagent_step',
        role: 'research',
        modelId: 'claude-haiku-4-5',
        providerId: 'anthropic',
        inputTokens: 1_200,
        outputTokens: 300,
        cachedInputTokens: 400,
        cacheWriteTokens: 100,
        totalTokens: 1_500,
        durationMs: 850,
        createdAt: 1_700_000_001_000
      }
    ])

    const backing = store.getObservationBackingStore(session.id)
    const rawSecretArtifact = [
      'Config dump:',
      'ANTHROPIC_API_KEY=sk-ant-api03-1234567890abcdef1234',
      'GOOGLE_KEY=AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe',
      'DATABASE_URL=postgres://admin:SuperSecretPass99@db.internal:5432/prod'
    ].join('\n')
    const artifactHandle = computeArtifactHandle(rawSecretArtifact)
    backing.put(artifactHandle, rawSecretArtifact, {
      runId: handle.runId,
      toolCallId: 'call-1',
      toolName: 'Read'
    })

    const request = ContextProjectionArtifactRequestSchema.parse({
      sessionId: session.id,
      handle: artifactHandle
    })
    const preview = ContextProjectionArtifactPreviewSchema.parse(store.readArtifactPreview(request))
    expect(preview.handle).toBe(artifactHandle)
    expect(preview.rawBytes).toBe(Buffer.byteLength(rawSecretArtifact, 'utf8'))
    expect(preview.truncated).toBe(false)
    expect(preview.redactedSecretsCount).toBeGreaterThanOrEqual(3)
    expect(preview.text).toContain('[REDACTED_SECRET]')
    expect(preview.text).not.toContain('sk-ant-api03-1234567890abcdef1234')
    expect(preview.text).not.toContain('AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe')
    expect(preview.text).not.toContain('SuperSecretPass99')

    // Oversized artifact caps cleanly at MAX_ARTIFACT_PREVIEW_CHARS without splitting surrogate pairs.
    const oversizedArtifact = `${'x'.repeat(MAX_ARTIFACT_PREVIEW_CHARS - 1)}😀 trailing sk-ant-api03-secretvalue1234`
    const oversizedHandle = computeArtifactHandle(oversizedArtifact)
    backing.put(oversizedHandle, oversizedArtifact, {
      runId: handle.runId,
      toolCallId: 'call-2',
      toolName: 'Read'
    })
    const truncatedPreview = store.readArtifactPreview({
      sessionId: session.id,
      handle: oversizedHandle
    })
    expect(truncatedPreview).not.toBeNull()
    expect(truncatedPreview?.truncated).toBe(true)
    expect(truncatedPreview?.text.length).toBe(MAX_ARTIFACT_PREVIEW_CHARS - 1)
    expect(truncatedPreview?.redactedSecretsCount).toBe(1)

    expect(
      store.readArtifactPreview({
        sessionId: session.id,
        handle: '000000000000000000000000'
      })
    ).toBeNull()
  })
})

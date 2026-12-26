import { describe, expect, it } from 'vitest'
import { ContextBuilder } from '../context-builder'
import { mergeWorldStateUpdates, splitPrefixUpdates, WorldStateEngine } from './engine'
import type { WorldStateSection, WorldStateUpdate } from './types'

describe('WorldStateEngine', () => {
  it('user receives initial prefix anchor when emitting once, then subsequent prefix drift is suppressed for KV-cache stability', () => {
    let guidanceText = 'Root guidance v1'
    const prefixSection: WorldStateSection<string> = {
      id: 'root-guidance',
      placement: 'prefix',
      ring: 'ring1_static',
      source: 'root_guidance',
      bucket: 'workspaceGuidance',
      label: 'Root project guidance',
      snapshot: () => guidanceText,
      renderDiff: (prev, next) => (prev === next ? null : next)
    }

    const engine = new WorldStateEngine().register(prefixSection)

    const first = engine.emit()
    expect(first.hasChanges).toBe(true)
    expect(first.prefixUpdates).toHaveLength(1)
    expect(first.prefixUpdates[0]?.text).toBe('Root guidance v1')
    expect(first.dynamicUpdates).toHaveLength(0)
    expect(first.suppressedPrefixChanges).toEqual([])
    expect(engine.isPrefixFrozen('root-guidance')).toBe(true)
    expect(engine.worldStateBaseline.get('root-guidance')).toEqual({
      sectionId: 'root-guidance',
      placement: 'prefix',
      revision: 1,
      frozenPrefix: true
    })

    // Mutate the underlying prefix snapshot mid-session; the engine must keep the prefix frozen.
    guidanceText = 'Root guidance v2'
    const second = engine.emit()
    expect(second.hasChanges).toBe(false)
    expect(second.prefixUpdates).toEqual([])
    expect(second.messages).toEqual([])
    expect(second.suppressedPrefixChanges).toEqual(['root-guidance'])
    expect(engine.worldStateBaseline.get('root-guidance')?.revision).toBe(1)
  })

  it('user receives only incremental diffs when standalone and mergeable world-state sections change, then unchanged steps emit nothing', () => {
    let cwdState = '/repo/app'
    let branchState = 'main'
    let dirtyCount = 0

    const engine = new WorldStateEngine()
      .register<{ readonly cwd: string }>({
        id: 'cwd',
        placement: 'standalone',
        snapshot: () => ({ cwd: cwdState }),
        isEqual: (prev, next) => prev.cwd === next.cwd,
        renderDiff: (prev, next) =>
          prev === undefined
            ? `Working directory: ${next.cwd}`
            : `Working directory changed: ${prev.cwd} -> ${next.cwd}`
      })
      .register<{ readonly branch: string }>({
        id: 'git-branch',
        placement: 'mergeable',
        snapshot: () => ({ branch: branchState }),
        isEqual: (prev, next) => prev.branch === next.branch,
        renderDiff: (prev, next) =>
          prev === undefined
            ? `Git branch: ${next.branch}`
            : `Git branch switched: ${prev.branch} -> ${next.branch}`
      })
      .register<number>({
        id: 'dirty-files',
        placement: 'mergeable',
        snapshot: () => dirtyCount,
        renderDiff: (prev, next) =>
          prev === undefined
            ? next > 0
              ? `Dirty files: ${next}`
              : null
            : `Dirty files: ${prev} -> ${next}`
      })

    const step1 = engine.emit()
    expect(step1.hasChanges).toBe(true)
    expect(step1.standaloneUpdates.map((u) => u.text)).toEqual(['Working directory: /repo/app'])
    expect(step1.mergeableUpdates.map((u) => u.text)).toEqual(['Git branch: main'])
    expect(step1.mergedText).toBe('Git branch: main')
    expect(step1.messages).toHaveLength(2)

    // Unchanged snapshot must short-circuit and emit zero updates.
    const step2 = engine.emit()
    expect(step2.hasChanges).toBe(false)
    expect(step2.allUpdates).toEqual([])
    expect(step2.messages).toEqual([])

    // Mutate both mergeable sections; they coalesce into a single compact delta message.
    branchState = 'feat/world-state'
    dirtyCount = 3
    const step3 = engine.emit()
    expect(step3.hasChanges).toBe(true)
    expect(step3.standaloneUpdates).toEqual([])
    expect(step3.mergeableUpdates).toHaveLength(2)
    expect(step3.mergedText).toBe(
      'Git branch switched: main -> feat/world-state\n\nDirty files: 0 -> 3'
    )
    expect(step3.messages).toHaveLength(1)
    expect(step3.messages[0]?.parts).toEqual([
      {
        type: 'text',
        text: 'Git branch switched: main -> feat/world-state\n\nDirty files: 0 -> 3'
      }
    ])

    // Mutate only standalone section; incremental diff receives exact previous snapshot.
    cwdState = '/repo/packages/coding-agent'
    const step4 = engine.emit()
    expect(step4.standaloneUpdates.map((u) => u.text)).toEqual([
      'Working directory changed: /repo/app -> /repo/packages/coding-agent'
    ])
    expect(step4.mergeableUpdates).toEqual([])
    expect(step4.mergedText).toBeUndefined()
  })

  it('user gets refreshed prefix and baseline diffs when compaction resets the world-state baseline, then prefix locks again', () => {
    let guidance = 'AGENTS.md v1'
    let activePlan = 'Step A'

    const engine = new WorldStateEngine()
      .register<string>({
        id: 'guidance',
        placement: 'prefix',
        snapshot: () => guidance,
        renderDiff: (prev, next) => (prev === next ? null : `[Guidance] ${next}`)
      })
      .register<string>({
        id: 'plan',
        placement: 'standalone',
        snapshot: () => activePlan,
        renderDiff: (prev, next) =>
          prev === undefined ? `[Plan baseline] ${next}` : `[Plan delta] ${prev} -> ${next}`
      })

    const initial = engine.emit()
    expect(initial.prefixUpdates[0]?.text).toBe('[Guidance] AGENTS.md v1')
    expect(initial.standaloneUpdates[0]?.text).toBe('[Plan baseline] Step A')
    expect(engine.compactionGeneration).toBe(0)

    guidance = 'AGENTS.md v2'
    activePlan = 'Step B'
    const midSession = engine.emit()
    expect(midSession.prefixUpdates).toEqual([])
    expect(midSession.suppressedPrefixChanges).toEqual(['guidance'])
    expect(midSession.standaloneUpdates[0]?.text).toBe('[Plan delta] Step A -> Step B')

    // Compaction clears baselines and unfreezes prefix sections.
    engine.resetBaseline()
    expect(engine.compactionGeneration).toBe(1)
    expect(engine.worldStateBaseline.size).toBe(0)
    expect(engine.isPrefixFrozen('guidance')).toBe(false)

    const postCompaction = engine.emit()
    expect(postCompaction.prefixUpdates[0]?.text).toBe('[Guidance] AGENTS.md v2')
    expect(postCompaction.standaloneUpdates[0]?.text).toBe('[Plan baseline] Step B')
    expect(postCompaction.suppressedPrefixChanges).toEqual([])
    expect(engine.isPrefixFrozen('guidance')).toBe(true)

    // Subsequent prefix change after post-compaction anchor is suppressed again.
    guidance = 'AGENTS.md v3'
    const afterRelock = engine.emit()
    expect(afterRelock.prefixUpdates).toEqual([])
    expect(afterRelock.suppressedPrefixChanges).toEqual(['guidance'])
  })

  it('user sees prefix separated from dynamic updates when splitting updates, then ContextBuilder preserves ring tags', () => {
    const updates: WorldStateUpdate[] = [
      {
        sectionId: 'root',
        placement: 'prefix',
        text: 'Project instructions supplied by the user\nKeep API stable.'
      },
      {
        sectionId: 'memory',
        placement: 'standalone',
        text: 'Saved memory reference for this request.\n{"key":"k1","summary":"rule"}'
      },
      {
        sectionId: 'delta-a',
        placement: 'mergeable',
        text: 'Branch: main'
      },
      {
        sectionId: 'delta-b',
        placement: 'mergeable',
        text: 'Node: 22'
      }
    ]

    const split = splitPrefixUpdates(updates)
    expect(split.prefixUpdates.map((u) => u.sectionId)).toEqual(['root'])
    expect(split.standaloneUpdates.map((u) => u.sectionId)).toEqual(['memory'])
    expect(split.mergeableUpdates.map((u) => u.sectionId)).toEqual(['delta-a', 'delta-b'])
    expect(split.dynamicUpdates.map((u) => u.sectionId)).toEqual(['memory', 'delta-a', 'delta-b'])
    expect(mergeWorldStateUpdates(split.mergeableUpdates)).toBe('Branch: main\n\nNode: 22')

    const engine = new WorldStateEngine()
    for (const update of updates) {
      engine.register<string>({
        id: update.sectionId,
        placement: update.placement,
        snapshot: () => update.text,
        renderDiff: (prev, next) => (prev === undefined ? next : null)
      })
    }

    const builder = new ContextBuilder()
    builder.applyWorldState(engine.emit())
    const entries = builder.getEntries()
    expect(entries).toHaveLength(3)
    expect(entries[0]?.ring).toBe('ring1_static')
    expect(entries[0]?.source).toBe('root_guidance')
    expect(entries[1]?.ring).toBe('dynamic')
    expect(entries[1]?.source).toBe('recalled_memory')
    expect(entries[2]?.ring).toBe('dynamic')
    expect(entries[2]?.label).toContain('delta-a')
    expect(entries[2]?.label).toContain('delta-b')
  })

  it('user receives an error when registering a duplicate section id, then can re-register after unregistering', () => {
    const engine = new WorldStateEngine()
    const section: WorldStateSection<string> = {
      id: 'workspace-env',
      placement: 'prefix',
      snapshot: () => 'env=v1',
      renderDiff: (prev, next) => (prev === undefined ? next : null)
    }

    engine.register(section)
    expect(engine.hasSection('workspace-env')).toBe(true)
    expect(() => engine.register(section)).toThrow(/already registered/)

    expect(engine.unregister('workspace-env')).toBe(true)
    expect(engine.hasSection('workspace-env')).toBe(false)
    expect(engine.getSectionIds()).toEqual([])

    engine.register(section)
    expect(engine.getSectionIds()).toEqual(['workspace-env'])
  })
})

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  loadProjectInstructions,
  loadRootProjectGuidance,
  loadScopedGuidanceForPath,
  MAX_DESIGN_GUIDANCE_BYTES,
  MAX_SCOPED_GUIDANCE_BYTES,
  RECOMMENDED_GUIDANCE_MAX_BYTES
} from './project-guidance'

describe('loadProjectInstructions', () => {
  it('user starts work when the workspace was deleted, then receives recovery guidance', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mico-guidance-'))
    await rm(root, { recursive: true, force: true })

    const context = await loadProjectInstructions(root)

    expect(context).toContain(root)
    expect(context).toContain('Project instruction diagnostic')
    expect(context).toContain('Select an available workspace or restore the directory')
  })

  it('user starts work when root guidance exists, then only the highest priority file applies', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mico-guidance-'))
    try {
      await writeFile(join(root, 'CLAUDE.md'), 'Claude guidance')
      await writeFile(join(root, 'AGENTS.md'), 'Agent guidance')
      await writeFile(join(root, 'AGENTS.override.md'), 'Override guidance')
      const context = await loadProjectInstructions(root)
      expect(context).toContain('Override guidance')
      expect(context).toContain(join(root, 'AGENTS.override.md'))
      expect(context).not.toContain('Agent guidance')
      expect(context).not.toContain('Claude guidance')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('user starts work when guidance escapes the root, then receives a diagnostic without leaked content', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mico-guidance-'))
    const outside = await mkdtemp(join(tmpdir(), 'mico-outside-'))
    try {
      await writeFile(join(outside, 'private.md'), 'Private content')
      await symlink(join(outside, 'private.md'), join(root, 'AGENTS.md'))
      const context = await loadProjectInstructions(root)
      expect(context).toContain('outside the project root')
      expect(context).not.toContain('Private content')
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })

  it.each([Buffer.alloc(64 * 1024 + 1, 'a'), Buffer.from([0xff])])(
    'user starts work when guidance is unreadable, then receives an actionable diagnostic',
    async (bytes) => {
      const root = await mkdtemp(join(tmpdir(), 'mico-guidance-'))
      try {
        await writeFile(join(root, 'CLAUDE.md'), bytes)
        expect(await loadProjectInstructions(root)).toContain('Fix the file and start a new turn')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  )
})

describe('loadRootProjectGuidance', () => {
  it('user loads root guidance when AGENTS.md exceeds 32 KiB, then diagnostics report exact bytes and threshold breach', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mico-root-diag-'))
    try {
      const empty = await loadRootProjectGuidance(root)
      expect(empty).toEqual({
        content: null,
        rootBytes: 0,
        sourcePath: null,
        exceedsRecommendedBytes: false
      })

      const compactText = 'Compact map of the repository.'
      await writeFile(join(root, 'AGENTS.md'), compactText)
      const compact = await loadRootProjectGuidance(root)
      expect(compact.rootBytes).toBe(Buffer.byteLength(compactText, 'utf8'))
      expect(compact.exceedsRecommendedBytes).toBe(false)
      expect(compact.sourcePath).toContain('AGENTS.md')
      expect(compact.content).toContain(compactText)

      const bloatedText = 'x'.repeat(RECOMMENDED_GUIDANCE_MAX_BYTES + 1)
      await writeFile(join(root, 'AGENTS.md'), bloatedText)
      const bloated = await loadRootProjectGuidance(root)
      expect(bloated.rootBytes).toBe(RECOMMENDED_GUIDANCE_MAX_BYTES + 1)
      expect(bloated.exceedsRecommendedBytes).toBe(true)
      expect(bloated.sourcePath).toContain('AGENTS.md')
      expect(bloated.content).toContain(bloatedText)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('loadScopedGuidanceForPath', () => {
  it('user touches a nested file when subdirectory AGENTS.md files exist, then scoped instructions load once without repeating root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mico-scoped-'))
    try {
      await mkdir(join(root, 'packages', 'foo', 'src'), { recursive: true })
      await writeFile(join(root, 'AGENTS.md'), 'Root guidance stays in Ring-1')
      await writeFile(join(root, 'packages', 'AGENTS.md'), 'Packages shared rules')
      await writeFile(join(root, 'packages', 'foo', 'AGENTS.md'), 'Foo base rules')
      await writeFile(join(root, 'packages', 'foo', 'AGENTS.override.md'), 'Foo override rules')
      await writeFile(join(root, 'packages', 'foo', 'src', 'index.ts'), 'export const x = 1\n')

      const loadedKeys = new Set<string>()
      const first = await loadScopedGuidanceForPath(root, 'packages/foo/src/index.ts', loadedKeys)

      expect(first.map((entry) => entry.key)).toEqual([
        'agents:packages/AGENTS.md',
        'agents:packages/foo/AGENTS.override.md'
      ])
      expect(first[0]?.kind).toBe('scoped-agents')
      expect(first[0]?.attributedMessageText).toBe(
        'Scoped project instructions from packages/AGENTS.md:\nPackages shared rules'
      )
      expect(first[1]?.attributedMessageText).toBe(
        'Scoped project instructions from packages/foo/AGENTS.override.md:\nFoo override rules'
      )
      // Root AGENTS.md is never duplicated and Foo base is shadowed by AGENTS.override.md.
      expect(first.some((entry) => entry.attributedMessageText.includes('Root guidance'))).toBe(
        false
      )
      expect(first.some((entry) => entry.attributedMessageText.includes('Foo base rules'))).toBe(
        false
      )

      for (const entry of first) loadedKeys.add(entry.key)
      // Second touch in the same subtree deduplicates and preserves override shadowing.
      const second = await loadScopedGuidanceForPath(root, 'packages/foo/src/other.ts', loadedKeys)
      expect(second).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('user touches frontend and backend files when DESIGN.md exists, then design tokens load only for frontend extensions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mico-design-'))
    try {
      await mkdir(join(root, 'packages', 'ui', 'src'), { recursive: true })
      const rootDesign = [
        '---',
        'brand_primary: "#2563EB"',
        'font_sans: "Inter"',
        '---',
        '# Design System',
        '## Color Palette',
        '- Primary: #2563EB',
        '## Narrative Notes',
        'A'.repeat(6_000)
      ].join('\n')
      await writeFile(join(root, 'DESIGN.md'), rootDesign)
      await writeFile(
        join(root, 'packages', 'ui', 'DESIGN.md'),
        '## Surface Tokens\n--ui-surface: #fafafa\n--ui-radius: 8px\n'
      )
      await writeFile(join(root, 'packages', 'ui', 'src', 'api.ts'), 'export const api = true\n')
      await writeFile(
        join(root, 'packages', 'ui', 'src', 'Button.tsx'),
        'export const B = () => null\n'
      )
      await writeFile(join(root, 'packages', 'ui', 'src', 'styles.css'), '.btn { color: red; }\n')

      const loadedKeys = new Set<string>()
      const backend = await loadScopedGuidanceForPath(root, 'packages/ui/src/api.ts', loadedKeys)
      expect(backend.filter((entry) => entry.kind === 'design-tokens')).toEqual([])

      const frontend = await loadScopedGuidanceForPath(
        root,
        'packages/ui/src/Button.tsx',
        loadedKeys
      )
      expect(frontend.map((entry) => entry.key)).toEqual([
        'design:DESIGN.md',
        'design:packages/ui/DESIGN.md'
      ])
      expect(frontend[0]?.kind).toBe('design-tokens')
      expect(frontend[0]?.attributedMessageText.startsWith('Design tokens from DESIGN.md:\n')).toBe(
        true
      )
      expect(frontend[0]?.attributedMessageText).toContain('brand_primary: "#2563EB"')
      const rootSummary = frontend[0]!.attributedMessageText.slice(
        'Design tokens from DESIGN.md:\n'.length
      )
      expect(Buffer.byteLength(rootSummary, 'utf8')).toBeLessThanOrEqual(MAX_DESIGN_GUIDANCE_BYTES)
      expect(frontend[1]?.attributedMessageText).toBe(
        'Design tokens from packages/ui/DESIGN.md:\n## Surface Tokens\n--ui-surface: #fafafa\n--ui-radius: 8px'
      )

      for (const entry of frontend) loadedKeys.add(entry.key)
      const secondFrontend = await loadScopedGuidanceForPath(
        root,
        'packages/ui/src/styles.css',
        loadedKeys
      )
      expect(secondFrontend).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('user passes an escaping or symlinked path when loading scoped guidance, then outside files are never read', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mico-scoped-safe-'))
    const outside = await mkdtemp(join(tmpdir(), 'mico-scoped-outside-'))
    try {
      await mkdir(join(root, 'packages', 'linked'), { recursive: true })
      await writeFile(join(outside, 'AGENTS.md'), 'Outside secret instructions')
      await writeFile(join(outside, 'DESIGN.md'), 'Outside secret design tokens')
      await writeFile(join(outside, 'Widget.tsx'), 'export const W = () => null\n')
      await symlink(outside, join(root, 'escape-dir'))
      await symlink(join(outside, 'AGENTS.md'), join(root, 'packages', 'linked', 'AGENTS.md'))
      await writeFile(join(root, 'packages', 'linked', 'index.ts'), 'export const y = 1\n')

      expect(await loadScopedGuidanceForPath(root, '../outside/Widget.tsx', new Set())).toEqual([])
      expect(await loadScopedGuidanceForPath(root, join(outside, 'Widget.tsx'), new Set())).toEqual(
        []
      )
      expect(await loadScopedGuidanceForPath(root, 'escape-dir/Widget.tsx', new Set())).toEqual([])
      expect(await loadScopedGuidanceForPath(root, 'packages/linked/index.ts', new Set())).toEqual(
        []
      )
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('user touches a file when scoped AGENTS.md exceeds 16 KiB, then scoped guidance is safely capped', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mico-scoped-cap-'))
    try {
      await mkdir(join(root, 'packages', 'big'), { recursive: true })
      await writeFile(join(root, 'packages', 'big', 'AGENTS.md'), 'S'.repeat(20 * 1024))
      await writeFile(join(root, 'packages', 'big', 'index.ts'), 'export const big = true\n')

      const entries = await loadScopedGuidanceForPath(root, 'packages/big/index.ts', new Set())
      expect(entries).toHaveLength(1)
      const prefix = 'Scoped project instructions from packages/big/AGENTS.md:\n'
      expect(entries[0]?.attributedMessageText.startsWith(prefix)).toBe(true)
      const body = entries[0]!.attributedMessageText.slice(prefix.length)
      expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(MAX_SCOPED_GUIDANCE_BYTES)
      expect(body).toContain('truncated at 16 KiB budget')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

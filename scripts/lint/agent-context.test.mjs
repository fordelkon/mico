import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../../', import.meta.url))
const documents = [
  'docs/agent-guide.md',
  'docs/testing.md',
  'docs/styling.md',
  'docs/design.md',
  'docs/agent-context-loading.md',
  'packages/ui/README.md',
  'packages/ai-providers/README.md',
  'packages/agent-core/README.md',
  'packages/coding-agent/README.md',
  'packages/plugin-governance/README.md',
  'packages/plugin-code-mode/README.md',
  'packages/plugin-context/README.md',
  'packages/plugin-knowledge/README.md',
  'packages/plugin-subagents/README.md',
  'packages/agent-runtime/README.md',
  'packages/protocol/README.md',
  'packages/eval/README.md',
  'tests/e2e/README.md'
]

// Keep the reference's subprocess boundary, with synthetic contracts and isolated temp state.
function fixture(t) {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'mico-context-test-')))
  const project = path.join(directory, 'project')
  const hook = path.join(project, '.claude/hooks/context.mjs')
  const temporary = path.join(directory, 'tmp')
  mkdirSync(path.dirname(hook), { recursive: true })
  mkdirSync(temporary)
  copyFileSync(path.join(root, '.claude/hooks/context.mjs'), hook)
  function doc(name, text) {
    const file = path.join(project, name)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, text)
  }
  for (const document of documents) doc(document, `CONTRACT ${document}`)
  t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  return {
    directory,
    project,
    temporary,
    doc,
    run(file, { session = randomUUID(), tool = 'Read', cwd = project } = {}) {
      const input = { tool_name: tool, tool_input: { file_path: file }, cwd }
      if (session !== null) input.session_id = session
      const result = spawnSync(process.execPath, [hook], {
        cwd: directory,
        env: {
          ...process.env,
          CLAUDE_PROJECT_DIR: project,
          TMPDIR: temporary,
          TMP: temporary,
          TEMP: temporary
        },
        input: JSON.stringify(input),
        encoding: 'utf8',
        timeout: 5_000
      })
      expect(result.error).toBeUndefined()
      expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' })
      if (!result.stdout) return ''
      const output = JSON.parse(result.stdout)
      expect(Object.keys(output)).toEqual(['hookSpecificOutput'])
      expect(Object.keys(output.hookSpecificOutput).sort()).toEqual([
        'additionalContext',
        'hookEventName'
      ])
      expect(output.hookSpecificOutput.hookEventName).toBe('PreToolUse')
      return output.hookSpecificOutput.additionalContext
    }
  }
}

describe('Project context hook', () => {
  it('user opens project files when contracts apply, then receives matching guidance', (t) => {
    const f = fixture(t)
    expect(f.run('src/main/new.ts')).toContain('CONTRACT docs/agent-guide.md')
    expect(f.run('electron.vite.config.ts')).toContain('CONTRACT docs/agent-guide.md')
    expect(f.run('tsconfig.node.json')).toContain('CONTRACT docs/agent-guide.md')
    expect(f.run('package.json')).toContain('CONTRACT docs/agent-guide.md')
    const ui = f.run('packages/ui/src/button.css', { tool: 'Edit' })
    expect(ui).toContain('CONTRACT docs/agent-guide.md')
    expect(ui).toContain('CONTRACT docs/styling.md')
    expect(ui).toContain('CONTRACT packages/ui/README.md')
    const provider = f.run('packages/ai-providers/src/example.spec.ts', { tool: 'Write' })
    expect(provider).toContain('CONTRACT packages/ai-providers/README.md')
    expect(provider).toContain('CONTRACT docs/testing.md')
    const e2e = f.run('tests/e2e/specs/chat.spec.ts')
    expect(e2e).toContain('CONTRACT docs/testing.md')
    expect(e2e).toContain('CONTRACT tests/e2e/README.md')
    expect(f.run('src/main/ai/models/index.ts')).toContain('CONTRACT docs/design.md')
    expect(f.run('src/shared/ipc/contracts.ts')).toContain('CONTRACT docs/design.md')
    expect(f.run('src/shared/IpcChannel.ts')).toContain('CONTRACT docs/design.md')
    expect(f.run('src/renderer/api/desktop-client.ts')).toContain('CONTRACT docs/design.md')
    expect(f.run('scripts/lint/architecture.mjs')).toContain('CONTRACT docs/design.md')
  })

  it('user opens agent package sources when package contracts apply, then receives package guidance', (t) => {
    const f = fixture(t)
    const core = f.run('packages/agent-core/src/loop/model-loop.ts')
    expect(core).toContain('CONTRACT docs/agent-guide.md')
    expect(core).toContain('CONTRACT packages/agent-core/README.md')
    expect(core).not.toContain('CONTRACT packages/coding-agent/README.md')

    const coding = f.run('packages/coding-agent/src/kernel/session.ts', {
      tool: 'Edit'
    })
    expect(coding).toContain('CONTRACT docs/agent-guide.md')
    expect(coding).toContain('CONTRACT packages/coding-agent/README.md')
    expect(coding).not.toContain('CONTRACT packages/agent-core/README.md')

    const coreIndex = f.run('packages/agent-core/src/index.ts')
    expect(coreIndex).toContain('CONTRACT packages/agent-core/README.md')
    expect(coreIndex).toContain('CONTRACT docs/design.md')

    const codingTest = f.run('packages/coding-agent/src/kernel/kernel.test.ts', {
      tool: 'Write'
    })
    expect(codingTest).toContain('CONTRACT packages/coding-agent/README.md')
    expect(codingTest).toContain('CONTRACT docs/testing.md')

    const governance = f.run('packages/plugin-governance/src/approval.ts')
    expect(governance).toContain('CONTRACT docs/agent-guide.md')
    expect(governance).toContain('CONTRACT packages/plugin-governance/README.md')
    expect(governance).not.toContain('CONTRACT packages/coding-agent/README.md')
    expect(governance).not.toContain('CONTRACT packages/agent-runtime/README.md')

    for (const plugin of [
      'plugin-code-mode',
      'plugin-context',
      'plugin-knowledge',
      'plugin-subagents'
    ]) {
      const output = f.run(`packages/${plugin}/src/index.ts`, { tool: 'Edit' })
      expect(output).toContain(`CONTRACT packages/${plugin}/README.md`)
      expect(output).toContain('CONTRACT docs/design.md')
      expect(output).not.toContain('CONTRACT packages/plugin-governance/README.md')
    }

    const runtime = f.run('packages/agent-runtime/src/runtime/session-runtime.ts', {
      tool: 'Edit'
    })
    expect(runtime).toContain('CONTRACT docs/agent-guide.md')
    expect(runtime).toContain('CONTRACT packages/agent-runtime/README.md')
    expect(runtime).not.toContain('CONTRACT packages/coding-agent/README.md')
    expect(runtime).not.toContain('CONTRACT packages/plugin-governance/README.md')

    const protocol = f.run('packages/protocol/src/schemas/ipc-result.test.ts')
    expect(protocol).toContain('CONTRACT packages/protocol/README.md')
    expect(protocol).toContain('CONTRACT docs/testing.md')
    expect(protocol).not.toContain('CONTRACT packages/eval/README.md')
    const evaluation = f.run('packages/eval/src/runner.ts')
    expect(evaluation).toContain('CONTRACT packages/eval/README.md')
    expect(evaluation).not.toContain('CONTRACT packages/protocol/README.md')
    expect(f.run('scripts/eval/run.mjs')).toContain('CONTRACT packages/eval/README.md')
    expect(f.run('packages/eval-extra/src/runner.ts')).not.toContain('CONTRACT packages/eval/')
  })

  it('user revisits guidance when its content changes, then receives the updated contract', (t) => {
    const f = fixture(t)
    const session = randomUUID()
    expect(f.run('src/new.ts', { session })).toContain('CONTRACT docs/agent-guide.md')
    expect(f.run('package.json', { session })).toBe('')
    f.doc('docs/agent-guide.md', 'UPDATED CONTRACT')
    expect(f.run('src/new.ts', { session })).toContain('UPDATED CONTRACT')
    expect(f.run('src/new.ts')).toContain('UPDATED CONTRACT')
    expect(f.run('src/new.ts', { session: null })).toContain('UPDATED CONTRACT')
    expect(f.run('src/new.ts', { session: null })).toContain('UPDATED CONTRACT')
  })

  it('user maintains agent context when opening its files, then receives loading guidance', (t) => {
    const f = fixture(t)
    for (const file of [
      '.agents/skills/mico/SKILL.md',
      '.claude/hooks/context.mjs',
      '.claude/settings.json',
      'AGENTS.md',
      'docs/agent-guide.md',
      'docs/agent-context-references.md'
    ]) {
      const text = f.run(file, { tool: 'Edit' })
      expect(text).toContain('CONTRACT docs/agent-context-loading.md')
      expect(text).toContain('CONTRACT docs/agent-guide.md')
    }
    const settings = JSON.parse(readFileSync(path.join(root, '.claude/settings.json'), 'utf8'))
    expect(settings).toEqual({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Read|Edit|Write',
            hooks: [
              {
                type: 'command',
                command: 'node "${CLAUDE_PROJECT_DIR}/.claude/hooks/context.mjs"',
                timeout: 5
              }
            ]
          }
        ]
      }
    })
  })

  it('user reads a guide when the hook also selects it, then sees only related context', (t) => {
    const f = fixture(t)
    const session = randomUUID()
    const context = f.run('docs/agent-guide.md', { session })
    expect(context).toContain('CONTRACT docs/agent-context-loading.md')
    expect(context).not.toContain('CONTRACT docs/agent-guide.md')
    expect(f.run('src/main/main.ts', { session })).toContain('CONTRACT docs/agent-guide.md')
    expect(f.run('docs/agent-guide.md', { tool: 'Edit' })).toContain('CONTRACT docs/agent-guide.md')
  })

  it('user opens unrelated paths when no contract applies, then receives no context', (t) => {
    const f = fixture(t)
    expect(f.run('LICENSE')).toBe('')
    expect(f.run('docs/other.md')).toBe('')
    expect(f.run('docs/agent-harness.md')).toBe('')
    expect(f.run('docs/architecture/session-runtime.md')).toBe('')
    expect(f.run('../src/outside.ts')).toBe('')
    expect(f.run('src/new.ts', { tool: 'Bash' })).toBe('')
    expect(f.run(undefined)).toBe('')
  })

  it('user follows links when writing new paths, then guidance respects canonical containment', (t) => {
    const f = fixture(t)
    mkdirSync(path.join(f.project, 'src'))
    const outside = path.join(f.directory, 'outside')
    mkdirSync(outside)
    writeFileSync(path.join(outside, 'existing.ts'), 'export {}\n')
    symlinkSync(path.join(f.project, 'src'), path.join(f.project, 'alias'))
    expect(f.run('alias/new/deep.ts', { tool: 'Write' })).toContain('CONTRACT docs/agent-guide.md')
    symlinkSync(outside, path.join(f.project, 'src/external'))
    expect(f.run('src/external/existing.ts')).toBe('')
    expect(f.run('src/external/new/deep.ts', { tool: 'Write' })).toBe('')
    symlinkSync(path.join(outside, 'new.ts'), path.join(f.project, 'src/new.ts'))
    expect(f.run('src/new.ts', { tool: 'Write' })).toBe('')
    symlinkSync(path.join(outside, 'missing'), path.join(f.project, 'src/directory'))
    expect(f.run('src/directory/new/deep.ts', { tool: 'Write' })).toBe('')
    symlinkSync('../tests/new.spec.ts', path.join(f.project, 'src/target.ts'))
    symlinkSync('target.ts', path.join(f.project, 'src/chain.ts'))
    const text = f.run('src/chain.ts', { tool: 'Write' })
    expect(text).toContain('CONTRACT docs/testing.md')
    expect(text).not.toContain('CONTRACT docs/agent-guide.md')
  })

  it('user needs multiple large contracts, then all matching documents are emitted in full', (t) => {
    const f = fixture(t)
    const guide = `GUIDE ${'g'.repeat(9_000)}`
    const ui = `UI ${'u'.repeat(9_000)}`
    const design = `DESIGN ${'d'.repeat(17_000)}`
    f.doc('docs/agent-guide.md', guide)
    f.doc('packages/ui/README.md', ui)
    f.doc('docs/design.md', design)
    const text = f.run('packages/ui/src/index.ts')
    expect(text).toContain(guide)
    expect(text).toContain(ui)
    expect(text).toContain(design)
  })

  it('user opens guarded sources when real contracts load, then full design and package READMEs are emitted', (t) => {
    const f = fixture(t)
    for (const realDoc of [
      'docs/agent-guide.md',
      'docs/design.md',
      'packages/ui/README.md',
      'packages/ai-providers/README.md',
      'packages/agent-core/README.md',
      'packages/protocol/README.md',
      'packages/eval/README.md',
      'packages/coding-agent/README.md'
    ]) {
      f.doc(realDoc, readFileSync(path.join(root, realDoc), 'utf8'))
    }
    const ipc = f.run('src/shared/ipc/contracts.ts')
    expect(ipc).toContain('Project context from docs/design.md:')

    const ui = f.run('packages/ui/src/button.tsx')
    expect(ui).toContain('Project context from packages/ui/README.md:')

    const providers = f.run('packages/ai-providers/src/create-provider.ts')
    expect(providers).toContain('Project context from packages/ai-providers/README.md:')

    const core = f.run('packages/agent-core/src/loop/model-loop.ts')
    expect(core).toContain('Project context from packages/agent-core/README.md:')

    const coding = f.run('packages/coding-agent/src/kernel/session.ts')
    expect(coding).toContain('Project context from packages/coding-agent/README.md:')

    expect(f.run('packages/protocol/src/ipc-result.ts')).toContain(
      'Project context from packages/protocol/README.md:'
    )
    expect(f.run('packages/eval/src/trial-execution.ts')).toContain(
      'Project context from packages/eval/README.md:'
    )
  })
})

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as z from 'zod'

import { defineAgentTool, registerTool } from './contract'
import { createTemporaryWorkspace, removeTemporaryPaths } from './test-helpers'
import { createWorkspaceTools } from './workspace-tools'

describe('createWorkspaceTools', () => {
  afterEach(() => removeTemporaryPaths())

  it('user selects a named tool profile when creating workspace tools, then the exact tool subset is registered', async () => {
    const cwd = await createTemporaryWorkspace('mico-workspace-tools-')

    expect(
      createWorkspaceTools(cwd, { toolProfile: 'minimal' }).definitions.map((tool) => tool.name)
    ).toEqual(['Read', 'Write', 'Edit', 'Bash'])

    expect(
      createWorkspaceTools(cwd, { toolProfile: 'read-only' }).definitions.map((tool) => tool.name)
    ).toEqual(['Read', 'Glob', 'Grep'])

    expect(
      createWorkspaceTools(cwd, { toolProfile: 'standard' }).definitions.map((tool) => tool.name)
    ).toEqual(['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep'])

    expect(
      createWorkspaceTools(cwd, { toolProfile: 'full' })
        .definitions.map((tool) => tool.name)
        .sort()
    ).toEqual(
      createWorkspaceTools(cwd)
        .definitions.map((tool) => tool.name)
        .sort()
    )
  })

  it('user filters and extends tools when configuring a profile, then include, exclude, and custom tools apply', async () => {
    const cwd = await createTemporaryWorkspace('mico-workspace-tools-')
    const customEcho = registerTool(
      defineAgentTool({
        name: 'Echo',
        description: 'Echo a message.',
        promptSnippet: 'Echo back input text.',
        inputSchema: z.strictObject({ text: z.string() }),
        isConcurrencySafe: () => true,
        operation: () => ({ kind: 'read-only' }),
        async execute({ text }) {
          return { output: text, details: { echoed: text } }
        }
      })
    )

    const narrowed = createWorkspaceTools(cwd, {
      toolProfile: 'standard',
      includeTools: ['Read', 'Write', 'Bash'],
      excludeTools: ['Bash'],
      customTools: [customEcho]
    })

    expect(narrowed.definitions.map((tool) => tool.name)).toEqual(['Read', 'Write', 'Echo'])

    const execution = await narrowed.execute(
      { toolCallId: 'echo-1', toolName: 'Echo', input: { text: 'hello' } },
      new AbortController().signal
    )
    expect(execution.result).toMatchObject({ isError: false, output: 'hello' })
    expect(execution.trace.details).toEqual({ echoed: 'hello' })

    const noWorkspace = createWorkspaceTools(null, {
      toolProfile: 'minimal',
      customTools: [customEcho]
    })
    expect(noWorkspace.definitions.map((tool) => tool.name)).toEqual(['Echo'])
  })

  it('user supplies custom operations and interceptors when creating workspace tools, then calls route through them', async () => {
    const cwd = await createTemporaryWorkspace('mico-workspace-tools-')
    await writeFile(join(cwd, 'note.txt'), 'disk-content')
    const intercepted: string[] = []

    const registry = createWorkspaceTools(cwd, {
      toolProfile: 'read-only',
      operations: {
        read: {
          async readWindow() {
            return { text: 'virtual-content', linesReturned: 1, hasMore: false }
          }
        }
      },
      interceptors: {
        async beforeToolCall(context) {
          intercepted.push(`before:${context.toolName}`)
          return { action: 'allow' }
        },
        async afterToolCall(context) {
          intercepted.push(`after:${context.toolName}`)
          return { output: `${context.output}:tagged` }
        }
      }
    })

    expect(registry.definitions.map((tool) => tool.name)).toEqual(['Read', 'Glob', 'Grep'])
    const execution = await registry.execute(
      { toolCallId: 'read-1', toolName: 'Read', input: { file_path: 'note.txt' } },
      new AbortController().signal
    )
    expect(execution.result).toMatchObject({ isError: false, output: 'virtual-content:tagged' })
    expect(intercepted).toEqual(['before:Read', 'after:Read'])
  })
})

import { describe, it, expect } from 'vitest'
import { TurnObservations } from '../context/observations'
import { createWorkspaceTools } from './workspace-tools'

describe('ReadToolResult', () => {
  it('user pages through Unicode evidence when the boundary splits a pair, then no character is lost or repeated', async () => {
    const observations = new TurnObservations()
    const output = 'A😀B'
    const handle = observations.index({
      type: 'tool-result',
      toolCallId: 'r',
      toolName: 'Read',
      output,
      isError: false
    })!
    const registry = createWorkspaceTools(process.cwd(), { observations })
    const page = async (offset: number, find?: string) =>
      (
        await registry.execute(
          {
            toolName: 'ReadToolResult',
            toolCallId: 'read',
            input: { handle, offset, limit: 2, ...(find && { find }) }
          },
          new AbortController().signal
        )
      ).result
    expect(JSON.parse((await page(0)).output)).toEqual({ offset: 0, text: 'A', nextOffset: 1 })
    expect(JSON.parse((await page(1)).output)).toEqual({ offset: 1, text: '😀', nextOffset: 3 })
    expect(JSON.parse((await page(3)).output)).toEqual({ offset: 3, text: 'B', nextOffset: null })
    expect((await page(2)).isError).toBe(true)
    expect((await page(5)).isError).toBe(true)
    expect((await page(1, 'A')).isError).toBe(true)
    const other = createWorkspaceTools(process.cwd(), { observations: new TurnObservations() })
    const { result } = await other.execute(
      { toolName: 'ReadToolResult', toolCallId: 'same', input: { handle } },
      new AbortController().signal
    )
    expect(result.isError).toBe(true)
    expect(result.output).not.toContain(output)
  })
})

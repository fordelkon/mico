import * as z from 'zod'
import { splitsPair, type TurnObservations } from '../context/observations'
import { defineAgentTool } from './contract'

const pageInput = z.strictObject({
  handle: z.string().regex(/^[a-f0-9]{24}$/),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(2).max(4096).optional(),
  find: z.string().min(1).max(256).optional()
})

function createReadToolResult(observations: TurnObservations) {
  return defineAgentTool({
    name: 'ReadToolResult',
    description:
      'Recover a page from a shortened workspace result or archived edit arguments by handle without repeating the action. Only sources in this turn’s history are available. Use nextOffset to continue or find to start at a literal match at or after offset. Offsets and limit use UTF-16 units, starting at 0.',
    inputSchema: pageInput,
    isConcurrencySafe: () => true,
    operation: () => ({ kind: 'read-only' }),
    async execute({ handle, offset = 0, limit = 4096, find }, { signal }) {
      signal.throwIfAborted()
      const output = observations.get(handle)
      if (output === undefined)
        throw new Error('Unknown observation. Use a handle from this request.')
      if (offset > output.length || splitsPair(output, offset))
        throw new Error('Invalid offset. Use the previous page’s nextOffset or start at 0.')
      const start = find ? output.indexOf(find, offset) : offset
      if (start < 0 || splitsPair(output, start))
        throw new Error('No matching text in this observation. Change find or offset.')
      let end = Math.min(start + limit, output.length)
      if (splitsPair(output, end)) end--
      return {
        output: JSON.stringify({
          offset: start,
          text: output.slice(start, end),
          nextOffset: end < output.length ? end : null
        })
      }
    }
  })
}

export { createReadToolResult }

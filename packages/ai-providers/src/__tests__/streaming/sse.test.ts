import { describe, expect, it } from 'vitest'

import { parseSse } from '../../streaming/wire-codec'

function streamFrom(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    }
  })
}

describe('parseSse', () => {
  it.each(['\n', '\r\n', '\r'])(
    'user receives SSE with %j line breaks when bytes are split anywhere, then complete events skip comments',
    async (newline) => {
      const bytes = new TextEncoder().encode(
        'event: message.delta\ndata: {"delta":"Héllo"}\ndata: \n\n: keep-alive\n\nevent: chat.end\ndata: {}\n\n'.replaceAll(
          '\n',
          newline
        )
      )
      const expected = [
        { event: 'message.delta', data: '{"delta":"Héllo"}\n' },
        { event: 'chat.end', data: '{}' }
      ]
      for (let i = 1; i < bytes.length; i++) {
        const stream = streamFrom([bytes.subarray(0, i), bytes.subarray(i)])
        expect(await Array.fromAsync(parseSse(stream)), `split at byte ${i}`).toEqual(expected)
      }
      const fragmented = streamFrom(Array.from(bytes, (_, i) => bytes.subarray(i, i + 1)))
      expect(await Array.fromAsync(parseSse(fragmented))).toEqual(expected)
    }
  )
})

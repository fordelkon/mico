import * as z from 'zod'
import { ProviderError } from '../contracts/errors'

type SseEvent = {
  event: string
  data: string
}

async function* readUtf8Chunks(stream: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      const chunk = decoder.decode(value, { stream: true })
      if (chunk) yield chunk
    }

    const tail = decoder.decode()
    if (tail) yield tail
  } finally {
    // Native completion can stop consumption before EOF; release the connection
    // without allowing cleanup failures to replace the primary result.
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function parseFrame(frame: string): SseEvent | null {
  let event = 'message'
  const dataLines: string[] = []

  for (const line of frame.split('\n')) {
    if (!line || line.startsWith(':')) continue

    const separatorIndex = line.indexOf(':')
    const field = separatorIndex === -1 ? line : line.slice(0, separatorIndex)
    const value = separatorIndex === -1 ? '' : line.slice(separatorIndex + 1).replace(/^ /, '')

    if (field === 'event') event = value
    if (field === 'data') dataLines.push(value)
  }

  // SSE permits multiple data lines in one event; their newline join is part of
  // the wire format, not a JSON formatting choice.
  return dataLines.length > 0 ? { event, data: dataLines.join('\n') } : null
}

async function* parseSse(stream: ReadableStream<Uint8Array>): AsyncIterable<SseEvent> {
  let buffer = ''
  let endedWithCR = false

  for await (const rawChunk of readUtf8Chunks(stream)) {
    let chunk = rawChunk
    // A CR already terminated the line, even if its paired LF arrives later.
    if (endedWithCR && chunk.startsWith('\n')) chunk = chunk.slice(1)
    endedWithCR = chunk.endsWith('\r')
    buffer += chunk.replace(/\r\n?/g, '\n')
    // Frames may be split across arbitrary ReadableStream chunks, so consume
    // only complete blank-line-delimited frames.
    let boundary = buffer.indexOf('\n\n')
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      const event = parseFrame(frame)
      if (event) yield event
      boundary = buffer.indexOf('\n\n')
    }
  }

  const event = parseFrame(buffer)
  if (event) yield event
}

async function* parseNdjson(stream: ReadableStream<Uint8Array>): AsyncIterable<unknown> {
  let buffer = ''

  for await (const chunk of readUtf8Chunks(stream)) {
    buffer += chunk
    const lines = buffer.split(/\r?\n/)
    // A network chunk can end mid-JSON value; keep only the incomplete tail
    // so every yielded line is independently parseable NDJSON.
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line.trim()) yield JSON.parse(line)
    }
  }

  if (buffer.trim()) yield JSON.parse(buffer)
}

// Keep field diagnostics without retaining provider payloads, which can contain
// conversation content or credentials echoed by a gateway.
function parseEvent<T extends z.ZodType>(schema: T, provider: string, data: string): z.output<T> {
  const describe = (reason: string) =>
    `The ${provider} streaming response contained invalid event data: ${reason}.`
  let value: unknown
  try {
    value = JSON.parse(data)
  } catch {
    throw new ProviderError('provider', { detail: describe('JSON parse failed') })
  }
  const result = schema.safeParse(value)
  if (!result.success) {
    const issue = result.error.issues[0]
    const location = issue && issue.path.length > 0 ? issue.path.join('.') : '(root)'
    throw new ProviderError('provider', {
      detail: describe(`schema validation failed at ${location}`)
    })
  }
  return result.data
}

export type { SseEvent }
export { parseEvent, parseNdjson, parseSse }

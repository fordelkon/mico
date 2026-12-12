import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'

const headerName = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)
const headerType = z.enum(['integer', 'boolean', 'string'])
const headerValue = z.union([z.string(), z.boolean(), z.number().int()])

function record(value?: JsonValue): value is JsonObject {
  return value instanceof Object && !Array.isArray(value)
}

function encode(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value) && value.trim() === value && !/^=\?base64\?.*\?=$/.test(value))
    return value
  return `=?base64?${Buffer.from(value).toString('base64')}?=`
}

/** Only annotations reachable through a chain of properties may mirror approved arguments. */
function parameterHeaders(schema: JsonObject, args: JsonObject = {}): Headers | null {
  const names = new Set<string>()
  const headers = new Headers()
  function visit(node: JsonValue, path?: string[]): boolean {
    if (Array.isArray(node)) return node.every((child) => visit(child))
    if (!record(node)) return true
    if (Object.hasOwn(node, 'x-mcp-header')) {
      const name = headerName.safeParse(node['x-mcp-header']).data?.toLowerCase()
      if (!path?.length || !name || names.has(name) || !headerType.safeParse(node.type).success)
        return false
      names.add(name)
      let value: JsonValue | undefined = args
      for (const key of path) {
        value = record(value) && Object.hasOwn(value, key) ? value[key] : undefined
      }
      if (value !== undefined) {
        const primitive = headerValue.safeParse(value)
        if (!primitive.success) return false
        headers.set(`Mcp-Param-${name}`, encode(String(primitive.data)))
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (path && key === 'properties' && record(child)) {
        for (const [property, subSchema] of Object.entries(child)) {
          if (!visit(subSchema, [...path, property])) return false
        }
      } else if (!visit(child)) return false
    }
    return true
  }
  return visit(schema, []) ? headers : null
}

export { parameterHeaders }

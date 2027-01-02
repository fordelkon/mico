import { canonicalizeJson, type JsonObject } from '@mico/protocol'

/** Compare the requested operation independently of the provider's call ID and object key order. */
function toolRequestKey(toolName: string, input: JsonObject | null): string {
  return `[${JSON.stringify(toolName)},${canonicalizeJson(input)}]`
}

export { toolRequestKey }

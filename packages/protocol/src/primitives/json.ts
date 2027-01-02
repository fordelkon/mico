type JsonValue = boolean | JsonObject | JsonValue[] | null | number | string

type JsonObject = { [key: string]: JsonValue }

type ProviderMetadataValue =
  | boolean
  | null
  | number
  | string
  | readonly ProviderMetadataValue[]
  | { readonly [key: string]: ProviderMetadataValue | undefined }

/** Provider-namespaced opaque metadata attached to messages or reasoning blocks. */
type ProviderMetadata = Record<
  string,
  { readonly [key: string]: ProviderMetadataValue | undefined }
>

/** Deterministic key-sorted JSON serialization for schema digests and approval hashes. */
function canonicalizeJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalizeJson).join(',')}]`
  if (Object.prototype.toString.call(value) === '[object Object]') {
    // SAFETY: JsonValue permits plain objects only through JsonObject.
    const object = value as JsonObject
    return `{${Object.entries(object)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalizeJson(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

export type { JsonObject, JsonValue, ProviderMetadata }
export { canonicalizeJson }

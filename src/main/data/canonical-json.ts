type JsonValue = boolean | JsonObject | JsonValue[] | null | number | string
type JsonObject = { [key: string]: JsonValue }

type ToJsonHost = {
  toJSON: (propertyKey: string) => JsonValue | undefined
}

// Reuse a single default-locale collator instance to preserve exact ECMA-402
// `String.prototype.localeCompare` key ordering for persisted SHA-256 digests
// without constructing a fresh ICU collator on every comparison.
const compareCanonicalKeys = new Intl.Collator().compare

function getObjectTag<T>(value: T): string {
  return Object.prototype.toString.call(value)
}

function isFunctionTag(tag: string): boolean {
  return (
    tag === '[object Function]' ||
    tag === '[object AsyncFunction]' ||
    tag === '[object GeneratorFunction]'
  )
}

function isOmittedTag<T>(value: T, tag: string): boolean {
  return value === undefined || tag === '[object Symbol]' || isFunctionTag(tag)
}

function resolveToJson<T>(value: T, key: string): T | JsonValue | undefined {
  if (value === null || value === undefined || Object(value) !== value) {
    return value
  }
  // SAFETY: Object(value) === value confirmed a non-null object reference.
  const obj = value as object
  if ('toJSON' in obj) {
    // SAFETY: `'toJSON' in obj` confirmed property presence; tag check below verifies callable function.
    const candidate = obj as Partial<ToJsonHost>
    if (isFunctionTag(getObjectTag(candidate.toJSON))) {
      // SAFETY: getObjectTag confirmed `toJSON` is a callable function.
      return (obj as ToJsonHost).toJSON(key)
    }
  }
  return value
}

function serializeCanonicalValue<T>(rawValue: T, key: string): string {
  const value = resolveToJson(rawValue, key)
  if (value === null) return 'null'
  if (value === true) return 'true'
  if (value === false) return 'false'

  const tag = getObjectTag(value)
  if (tag === '[object String]' || tag === '[object Boolean]') {
    return JSON.stringify(value)
  }
  if (tag === '[object Number]') {
    // SAFETY: getObjectTag confirmed a numeric value.
    const num = value as number
    return Number.isFinite(num) ? JSON.stringify(num) : 'null'
  }
  if (tag === '[object BigInt]') {
    throw new TypeError('Cannot serialize BigInt to canonical JSON.')
  }
  if (isOmittedTag(value, tag)) {
    throw new TypeError('Top-level value is not JSON-serializable.')
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]'
    const items: string[] = []
    for (let i = 0; i < value.length; i += 1) {
      const item = resolveToJson(value[i], String(i))
      const itemTag = getObjectTag(item)
      items.push(isOmittedTag(item, itemTag) ? 'null' : serializeCanonicalValue(item, ''))
    }
    return `[${items.join(',')}]`
  }

  // SAFETY: non-null, non-array, non-primitive values have enumerable own string keys normalized via resolveToJson.
  const record = value as JsonObject
  const keys = Object.keys(record)
  if (keys.length === 0) return '{}'
  if (keys.length > 1) keys.sort(compareCanonicalKeys)
  const entries: string[] = []
  for (let i = 0; i < keys.length; i += 1) {
    const propKey = keys[i]
    const propVal = resolveToJson(record[propKey], propKey)
    const propTag = getObjectTag(propVal)
    if (isOmittedTag(propVal, propTag)) continue
    entries.push(`${JSON.stringify(propKey)}:${serializeCanonicalValue(propVal, '')}`)
  }
  return `{${entries.join(',')}}`
}

// Key ordering is part of the persisted session format. Preserve it for existing digests.
function canonicalJson(value: JsonValue): string {
  return serializeCanonicalValue(value, '')
}

function canonicalJsonFromUnknown<T>(value: T): string {
  return serializeCanonicalValue(resolveToJson(value, ''), '')
}

export { canonicalJson, canonicalJsonFromUnknown }

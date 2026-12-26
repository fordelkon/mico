type JsonValue = boolean | JsonObject | JsonValue[] | null | number | string

type JsonObject = { [key: string]: JsonValue }

export type { JsonObject, JsonValue }

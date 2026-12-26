import type {
  McpMarketplaceMethod,
  McpMarketplaceServer,
  McpSecretEnv,
  McpSecretHeader,
  McpServer
} from '@shared/ipc/schemas/mcp'

import { validateMcpServer } from './mcp-validation'

function substitutePlaceholders(
  template: string,
  values: Readonly<Record<string, string>>
): string {
  return template.replace(/\$\{([A-Za-z0-9_.-]+)\}/g, (_match, key: string) => values[key] ?? '')
}

type BuildDraftResult =
  { readonly ok: true; readonly server: McpServer } | { readonly ok: false; readonly error: string }

/** Builds and validates a Mico `McpServer` draft from a marketplace preset and parameter inputs. */
function buildMcpServerDraftFromMethod(
  preset: McpMarketplaceServer,
  method: McpMarketplaceMethod,
  paramValues: Readonly<Record<string, string>>,
  secretIds: Readonly<Record<string, string>>,
  serverId: string = crypto.randomUUID()
): BuildDraftResult {
  const effectiveValues: Record<string, string> = {}
  for (const param of method.parameters) {
    if (param.secret || param.kind === 'secret') continue
    const raw = paramValues[param.key]
    effectiveValues[param.key] = (raw !== undefined ? raw : (param.defaultValue ?? '')).trim()
  }

  const allowedTools: string[] = []
  const baseFields = {
    id: serverId,
    name: preset.name.trim().slice(0, 64),
    enabled: false,
    allowedTools
  }
  const description = preset.description.trim().slice(0, 256)

  if (method.transport === 'http') {
    const url = substitutePlaceholders(method.url ?? '', effectiveValues).trim()
    const secretHeaders: McpSecretHeader[] = []
    const secretHeaderNames = new Set<string>()
    const plainHeaders: Record<string, string> = {}

    for (const param of method.parameters) {
      if (!param.headerName) continue
      if (param.secret || param.kind === 'secret') {
        const secretId = secretIds[param.key]
        if (secretId) {
          secretHeaders.push({
            name: param.headerName,
            secretId,
            prefix: param.headerPrefix ?? ''
          })
          secretHeaderNames.add(param.headerName.toLowerCase())
        }
      } else {
        const val = effectiveValues[param.key]
        if (val) plainHeaders[param.headerName] = val
      }
    }

    if (method.headers) {
      for (const [key, rawValue] of Object.entries(method.headers)) {
        if (secretHeaderNames.has(key.toLowerCase())) continue
        const resolved = substitutePlaceholders(rawValue, effectiveValues).trim()
        if (resolved) plainHeaders[key] = resolved
      }
    }

    const candidate: McpServer = {
      ...baseFields,
      transport: 'http',
      url
    }
    if (description) candidate.description = description
    if (Object.keys(plainHeaders).length > 0) candidate.headers = plainHeaders
    if (secretHeaders.length > 0) candidate.secretHeaders = secretHeaders

    const parsed = validateMcpServer(candidate)
    if (!parsed.ok) return { ok: false, error: parsed.error }
    return { ok: true, server: parsed.data }
  }

  const command = substitutePlaceholders(method.command ?? '', effectiveValues).trim()
  const builtArgs: string[] = []
  for (const rawArg of method.args ?? []) {
    const purePlaceholder = /^\$\{([A-Za-z0-9_.-]+)\}$/.exec(rawArg.trim())
    if (purePlaceholder) {
      const value = effectiveValues[purePlaceholder[1]] ?? ''
      if (!value) {
        // Drop a preceding paired CLI flag (e.g. `--repository` before empty `${REPO_PATH}`).
        const prev = builtArgs.at(-1)
        if (prev && prev.startsWith('-') && !prev.includes('=')) {
          builtArgs.pop()
        }
        continue
      }
      builtArgs.push(value)
      continue
    }
    const resolved = substitutePlaceholders(rawArg, effectiveValues)
    if (resolved.length > 0) builtArgs.push(resolved)
  }

  const secretEnv: McpSecretEnv[] = []
  const secretEnvNames = new Set<string>()
  const plainEnv: Record<string, string> = {}

  for (const param of method.parameters) {
    if (!param.envVar) continue
    if (param.secret || param.kind === 'secret') {
      const secretId = secretIds[param.key]
      if (secretId) {
        secretEnv.push({ envVar: param.envVar, secretId })
        secretEnvNames.add(param.envVar)
      }
    } else {
      const val = effectiveValues[param.key]
      if (val) plainEnv[param.envVar] = val
    }
  }

  if (method.env) {
    for (const [key, rawValue] of Object.entries(method.env)) {
      if (secretEnvNames.has(key)) continue
      const resolved = substitutePlaceholders(rawValue, effectiveValues).trim()
      if (resolved) plainEnv[key] = resolved
    }
  }

  const candidate: McpServer = {
    ...baseFields,
    transport: 'stdio',
    command,
    args: builtArgs
  }
  if (description) candidate.description = description
  if (Object.keys(plainEnv).length > 0) candidate.env = plainEnv
  if (secretEnv.length > 0) candidate.secretEnv = secretEnv

  const parsed = validateMcpServer(candidate)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  return { ok: true, server: parsed.data }
}

function initialParamValuesForMethod(method?: McpMarketplaceMethod): Record<string, string> {
  return Object.fromEntries(
    (method?.parameters ?? []).flatMap((param) =>
      param.defaultValue !== undefined ? [[param.key, param.defaultValue]] : []
    )
  )
}

export { buildMcpServerDraftFromMethod, initialParamValuesForMethod, type BuildDraftResult }

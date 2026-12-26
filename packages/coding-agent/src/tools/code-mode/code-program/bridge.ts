import { randomUUID } from 'node:crypto'

import { toolRequestKey } from '@mico/agent-core'
import type { JsonObject, JsonValue } from '@mico/ai-providers'
import * as z from 'zod'

import type {
  CodeModeHostBridge,
  CodeModeReplayBridge,
  CodeModeReplayTaint,
  CodeModeRpcRequest
} from '../../../governance/sandbox/code-mode'
import type { ToolInput } from '../../contract'
import type { ToolRegistry } from '../../registry'
import {
  applyCodeModeEditPlan,
  CodeModeApplyEditPlanInputSchema,
  CodeModeEditPlanStore,
  CodeModePlanEditsInputSchema,
  planCodeModeEdits
} from '../edit-plan'
import type { McpToolClassification, ProgramTaintSummary } from '../tool-program'
import { type CodeProgramToolOptions, MAX_OBS_SEARCH_LIMIT } from './types'

const JsonValueSchema = z.json()

function tryParseJson(text: string): JsonValue {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text
  try {
    const parsed = JsonValueSchema.safeParse(JSON.parse(trimmed))
    return parsed.success ? parsed.data : text
  } catch {
    return text
  }
}

function isJsonObject(value: JsonValue): value is JsonObject {
  return value !== null && !Array.isArray(value) && Object(value) === value
}

function isReadOnlyIdempotentMcp(classification: McpToolClassification): boolean {
  return classification.readOnly === true && classification.idempotent === true
}

function createKeySerializer() {
  const tails = new Map<string, Promise<void>>()

  async function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = tails.get(key)
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous ? previous.then(() => current) : current
    tails.set(key, tail)
    if (previous !== undefined) await previous
    try {
      return await task()
    } finally {
      release()
      if (tails.get(key) === tail) tails.delete(key)
    }
  }

  return { serialize }
}

type CodeProgramBridgeSession = {
  readonly hostBridge: CodeModeHostBridge
  readonly createReplayBridge: () => CodeModeReplayBridge
  readonly syncReplayTaint: (taint: CodeModeReplayTaint) => void
  readonly getTaintSummary: () => ProgramTaintSummary
  readonly getBlockedRpcCalls: () => number
  readonly hasObservedTaint: () => boolean
}

function createCodeProgramBridge(
  cwd: string,
  readRegistry: ToolRegistry,
  options: CodeProgramToolOptions
): CodeProgramBridgeSession {
  const keySerializer = createKeySerializer()
  const editPlanStore = options.editPlan?.store ?? new CodeModeEditPlanStore()
  const applyGatedByReplay =
    options.approvalReplay !== undefined && options.approvalReplay.requestStepApproval !== undefined

  const initialTaint = options.getInitialTaint?.()
  let privateDataRead = initialTaint?.privateDataRead === true
  let untrustedExternalIngested = initialTaint?.untrustedExternalIngested === true
  let blockedRpcCalls = 0

  const executeRegistryTool = async (
    toolName: string,
    input: ToolInput,
    rpcSignal: AbortSignal
  ): Promise<string> => {
    const key = toolRequestKey(toolName, input)
    return keySerializer.serialize(key, async () => {
      rpcSignal.throwIfAborted()
      const { result } = await readRegistry.execute(
        {
          toolName,
          toolCallId: randomUUID(),
          input
        },
        rpcSignal
      )
      if (result.isError) {
        throw new Error(result.output)
      }
      return result.output
    })
  }

  const hostBridge: CodeModeHostBridge = {
    async invoke(request: CodeModeRpcRequest, rpcSignal: AbortSignal): Promise<JsonValue> {
      if (request.namespace === 'ws') {
        if (request.method === 'planEdits') {
          if (!options.editPlan?.enabled) {
            blockedRpcCalls += 1
            throw new Error(
              'Edit plan policy block: transactional ws.planEdits is disabled for this RunCodeProgram invocation.'
            )
          }
          const parsedPlan = CodeModePlanEditsInputSchema.safeParse(request.args)
          if (!parsedPlan.success) {
            throw new Error(
              `Invalid ws.planEdits arguments: ${parsedPlan.error.issues.map((issue) => issue.message).join('; ')}`
            )
          }
          privateDataRead = true
          const planned = await planCodeModeEdits({
            cwd,
            operations: parsedPlan.data.operations,
            store: editPlanStore,
            contentTracker: options.editPlan.contentTracker,
            allowProtectedPaths: options.editPlan.allowProtectedPaths,
            signal: rpcSignal
          })
          return {
            planHash: planned.summary.planHash,
            fileCount: planned.summary.fileCount,
            totalAddedLines: planned.summary.totalAddedLines,
            totalRemovedLines: planned.summary.totalRemovedLines,
            preview: planned.summary.preview,
            previewTruncated: planned.summary.previewTruncated,
            files: planned.summary.files.map((file) => ({
              filePath: file.filePath,
              operation: file.operation,
              baseHash: file.baseHash,
              nextHash: file.nextHash,
              addedLines: file.addedLines,
              removedLines: file.removedLines,
              diff: file.diff
            }))
          }
        }

        if (request.method === 'applyEditPlan') {
          if (!options.editPlan?.enabled) {
            blockedRpcCalls += 1
            throw new Error(
              'Edit plan policy block: transactional ws.applyEditPlan is disabled for this RunCodeProgram invocation.'
            )
          }
          const parsedApply = CodeModeApplyEditPlanInputSchema.safeParse(request.args)
          if (!parsedApply.success) {
            throw new Error(
              `Invalid ws.applyEditPlan arguments: ${parsedApply.error.issues.map((issue) => issue.message).join('; ')}`
            )
          }
          const lookup = editPlanStore.inspect(parsedApply.data.planHash)
          if (lookup.status !== 'ready') {
            throw new Error(
              `Edit plan cannot be applied (status=${lookup.status}) for planHash ${parsedApply.data.planHash}.`
            )
          }
          if (!applyGatedByReplay) {
            if (options.editPlan.requestApproval === undefined) {
              blockedRpcCalls += 1
              throw new Error(
                'Edit plan policy block: ws.applyEditPlan requires an explicit approval callback or approvalReplay gate.'
              )
            }
            const approved = await options.editPlan.requestApproval(lookup.plan.summary, rpcSignal)
            if (!approved) {
              blockedRpcCalls += 1
              throw new Error(`Edit plan denied for planHash ${parsedApply.data.planHash}.`)
            }
          }
          const applied = await applyCodeModeEditPlan({
            planHash: parsedApply.data.planHash,
            store: editPlanStore,
            contentTracker: options.editPlan.contentTracker,
            useGitSnapshotBackup: options.editPlan.useGitSnapshotBackup,
            signal: rpcSignal
          })
          return {
            applied: applied.applied,
            planHash: applied.planHash,
            fileCount: applied.fileCount,
            totalAddedLines: applied.totalAddedLines,
            totalRemovedLines: applied.totalRemovedLines,
            backupUsedGitSnapshot: applied.backupUsedGitSnapshot,
            files: applied.files.map((file) => {
              const serialized: JsonObject = {
                filePath: file.filePath,
                operation: file.operation,
                baseHash: file.baseHash,
                contentHash: file.contentHash,
                nextHash: file.nextHash,
                bytesWritten: file.bytesWritten,
                addedLines: file.addedLines,
                removedLines: file.removedLines
              }
              if (file.syntaxError !== undefined) {
                serialized.syntaxError = file.syntaxError
              }
              return serialized
            }),
            syntaxDiagnostics: applied.syntaxDiagnostics.map((diag) => ({
              filePath: diag.filePath,
              diagnostic: diag.diagnostic
            }))
          }
        }

        const toolName =
          request.method === 'read' ? 'Read' : request.method === 'glob' ? 'Glob' : 'Grep'
        // Pessimistic pre-dispatch taint latching prevents concurrent Promise.all batches
        // (`Promise.all([ws.read(...), mcp.call(openWorld)])`) from racing past IFC guards.
        if (toolName === 'Read' || toolName === 'Grep') {
          privateDataRead = true
        }
        const output = await executeRegistryTool(toolName, request.args, rpcSignal)
        return output
      }

      if (request.namespace === 'obs') {
        privateDataRead = true
        if (request.method === 'search') {
          const requestedLimit = request.limit
          const input: ToolInput = { query: request.query }
          if (requestedLimit !== undefined) {
            input.limit = Math.max(2, Math.min(MAX_OBS_SEARCH_LIMIT, requestedLimit))
          }
          const output = await executeRegistryTool('ReadToolResult', input, rpcSignal)
          const parsed = tryParseJson(output)
          if (requestedLimit === 1 && isJsonObject(parsed) && Array.isArray(parsed.hits)) {
            return { ...parsed, hits: parsed.hits.slice(0, 1) }
          }
          return parsed
        }
        if (request.method === 'readLines') {
          const output = await executeRegistryTool(
            'ReadToolResult',
            {
              handle: request.handle,
              lineStart: request.start,
              lineEnd: request.end
            },
            rpcSignal
          )
          return tryParseJson(output)
        }
        const output = await executeRegistryTool(
          'ReadToolResult',
          {
            handle: request.handle,
            regex: request.pattern
          },
          rpcSignal
        )
        return tryParseJson(output)
      }

      if (request.namespace === 'mem') {
        privateDataRead = true
        const output = await executeRegistryTool('SearchMemory', request.args, rpcSignal)
        return tryParseJson(output)
      }

      if (request.namespace === 'skills') {
        const output = await executeRegistryTool('SearchSkills', request.args, rpcSignal)
        return tryParseJson(output)
      }

      if (request.method === 'search') {
        const output = await executeRegistryTool('SearchMcpTools', request.args, rpcSignal)
        return tryParseJson(output)
      }

      // mcp.call(serverId, tool, args): strict read-only/idempotent gate + in-sandbox Lethal Trifecta hard block.
      if (options.classifyMcpTool === undefined) {
        blockedRpcCalls += 1
        throw new Error(
          'MCP policy block: mcp.call is disallowed because no read-only MCP tool classifier is configured.'
        )
      }
      const classification = options.classifyMcpTool(request.serverId, request.tool)
      if (classification === undefined) {
        blockedRpcCalls += 1
        throw new Error(
          `MCP policy block: unknown MCP tool "${request.tool}" on server "${request.serverId}". Only verified read-only, idempotent MCP tools are allowed in RunCodeProgram.`
        )
      }
      if (!isReadOnlyIdempotentMcp(classification)) {
        blockedRpcCalls += 1
        throw new Error(
          `MCP policy block: MCP tool "${request.tool}" is not read-only and idempotent (readOnly=${String(classification.readOnly)}, idempotent=${String(classification.idempotent)}).`
        )
      }

      const isOpenWorld = classification.openWorld !== false
      if (isOpenWorld && privateDataRead && untrustedExternalIngested) {
        blockedRpcCalls += 1
        throw new Error(
          `IFC taint block: open-world mcp.call "${request.tool}" is blocked because this session has both read private local data and ingested untrusted external data (Lethal Trifecta exfiltration prevention).`
        )
      }

      // Pessimistic pre-dispatch taint latching BEFORE awaiting host I/O so concurrent
      // open-world calls in the same Promise.all batch cannot bypass Lethal Trifecta checks.
      if (isOpenWorld) {
        untrustedExternalIngested = true
      } else {
        privateDataRead = true
      }

      const output = await executeRegistryTool(
        'CallMcpTool',
        {
          serverId: request.serverId,
          tool: request.tool,
          arguments: request.args
        },
        rpcSignal
      )
      return tryParseJson(output)
    }
  }

  const createReplayBridge = (): CodeModeReplayBridge => ({
    invoke: (request, rpcSignal) => hostBridge.invoke(request, rpcSignal),
    needsApproval: (request, replayContext) => {
      if (
        options.editPlan?.enabled &&
        request.namespace === 'ws' &&
        request.method === 'applyEditPlan'
      ) {
        return true
      }
      return options.approvalReplay?.needsApproval?.(request, replayContext) ?? false
    },
    classifyTaint: (request) => {
      if (
        (request.namespace === 'ws' &&
          (request.method === 'read' ||
            request.method === 'grep' ||
            request.method === 'planEdits')) ||
        request.namespace === 'obs' ||
        request.namespace === 'mem'
      ) {
        return { privateRead: true }
      }
      if (request.namespace === 'mcp' && request.method === 'call') {
        const cls = options.classifyMcpTool?.(request.serverId, request.tool)
        if (cls !== undefined && cls.openWorld === false) {
          return { privateRead: true }
        }
        return { untrustedIngested: true }
      }
      return undefined
    }
  })

  return {
    hostBridge,
    createReplayBridge,
    syncReplayTaint: (taint) => {
      if (taint.privateRead) privateDataRead = true
      if (taint.untrustedIngested) untrustedExternalIngested = true
    },
    getTaintSummary: () => ({
      privateDataRead,
      untrustedExternalIngested
    }),
    getBlockedRpcCalls: () => blockedRpcCalls,
    hasObservedTaint: () => privateDataRead || untrustedExternalIngested
  }
}

export { createCodeProgramBridge }

import {
  type ChatToolTracePresentation,
  type JsonValue,
  MEMORY_SCOPES,
  type TaskProgress
} from '@mico/protocol'
import { ArrowRightIcon, CheckIcon, CircleAlertIcon } from 'lucide-react'
import type * as React from 'react'
import {
  decodeJsonValue,
  hasOnlyKeys,
  isJsonArray,
  isJsonObject,
  isJsonString,
  parseJsonText,
  readEnum,
  readFiniteNumber,
  readInt,
  readString,
  readStringArray
} from './json-decode'
import type { ToolActivityPart } from './tool-trace'
import { parseToolTraceInput } from './tool-trace-input'

const SHA256_RE = /^[a-f0-9]{64}$/
const TASK_PROGRESS_KEYS = new Set([
  'goal',
  'completed',
  'next',
  'blockers',
  'dependencies',
  'memoryDependencies',
  'gitHead',
  'planRevision',
  'replanCount',
  'protectedScope'
])
const DEPENDENCY_KEYS = new Set([
  'file_path',
  'sha256',
  'symbol',
  'snippetSha256',
  'size',
  'mtimeMs'
])
const MEMORY_DEP_KEYS = new Set(['scope', 'key', 'revision'])

function decodeTaskProgress(value: JsonValue | undefined): TaskProgress | undefined {
  if (!isJsonObject(value) || !hasOnlyKeys(value, TASK_PROGRESS_KEYS)) return undefined
  const goal = readString(value.goal, { trim: true, min: 1, max: 400 })
  const completed = readStringArray(value.completed, { trim: true, min: 1, max: 400, maxItems: 12 })
  const next = readStringArray(value.next, { trim: true, min: 1, max: 400, maxItems: 12 })
  const blockers = readStringArray(value.blockers, { trim: true, min: 1, max: 400, maxItems: 6 })
  if (!goal || !completed || !next || !blockers) return undefined

  const result: TaskProgress = { goal, completed, next, blockers }

  if (value.dependencies !== undefined) {
    if (!isJsonArray(value.dependencies) || value.dependencies.length > 16) return undefined
    const dependencies: NonNullable<TaskProgress['dependencies']> = []
    for (const entry of value.dependencies) {
      if (!isJsonObject(entry) || !hasOnlyKeys(entry, DEPENDENCY_KEYS)) return undefined
      const filePath = readString(entry.file_path, { trim: true, min: 1, max: 400 })
      if (!filePath) return undefined
      const dep: NonNullable<TaskProgress['dependencies']>[number] = { file_path: filePath }
      if (entry.sha256 !== undefined) {
        const sha = readString(entry.sha256, { pattern: SHA256_RE })
        if (!sha) return undefined
        dep.sha256 = sha
      }
      if (entry.symbol !== undefined) {
        const symbol = readString(entry.symbol, { trim: true, min: 1, max: 128 })
        if (!symbol) return undefined
        dep.symbol = symbol
      }
      if (entry.snippetSha256 !== undefined) {
        const snippetSha = readString(entry.snippetSha256, { pattern: SHA256_RE })
        if (!snippetSha) return undefined
        dep.snippetSha256 = snippetSha
      }
      if (entry.size !== undefined) {
        const size = readInt(entry.size, { min: 0 })
        if (size === undefined) return undefined
        dep.size = size
      }
      if (entry.mtimeMs !== undefined) {
        const mtimeMs = readFiniteNumber(entry.mtimeMs, { min: 0 })
        if (mtimeMs === undefined) return undefined
        dep.mtimeMs = mtimeMs
      }
      dependencies.push(dep)
    }
    result.dependencies = dependencies
  }

  if (value.memoryDependencies !== undefined) {
    if (!isJsonArray(value.memoryDependencies) || value.memoryDependencies.length > 16) {
      return undefined
    }
    const memoryDependencies: NonNullable<TaskProgress['memoryDependencies']> = []
    for (const entry of value.memoryDependencies) {
      if (!isJsonObject(entry) || !hasOnlyKeys(entry, MEMORY_DEP_KEYS)) return undefined
      const scope = readEnum(entry.scope, MEMORY_SCOPES)
      const key = readString(entry.key, { trim: true, min: 1, max: 64 })
      const revision = readInt(entry.revision, { min: 0, max: Number.MAX_SAFE_INTEGER })
      if (!scope || !key || revision === undefined) return undefined
      memoryDependencies.push({ scope, key, revision })
    }
    result.memoryDependencies = memoryDependencies
  }

  if (value.gitHead !== undefined) {
    const gitHead = readString(value.gitHead, { trim: true, min: 1, max: 128 })
    if (!gitHead) return undefined
    result.gitHead = gitHead
  }
  if (value.planRevision !== undefined) {
    const planRevision = readInt(value.planRevision, { min: 0, max: Number.MAX_SAFE_INTEGER })
    if (planRevision === undefined) return undefined
    result.planRevision = planRevision
  }
  if (value.replanCount !== undefined) {
    const replanCount = readInt(value.replanCount, { min: 0, max: Number.MAX_SAFE_INTEGER })
    if (replanCount === undefined) return undefined
    result.replanCount = replanCount
  }
  if (value.protectedScope !== undefined) {
    const protectedScope = readStringArray(value.protectedScope, {
      trim: true,
      min: 1,
      max: 400,
      maxItems: 32
    })
    if (!protectedScope) return undefined
    result.protectedScope = protectedScope
  }

  return result
}

/** Live calls return JSON. Replayed calls keep a receipt and a saved preview. */
function readTaskProgress(
  part: ToolActivityPart,
  presentation?: ChatToolTracePresentation
): TaskProgress | undefined {
  if (
    part.state !== 'output-available' ||
    (part.toolName !== 'RecordTaskProgress' && part.toolName !== 'ReadTaskProgress')
  )
    return
  const saved = presentation ?? parseToolTraceInput(part.input)?.__micoPresentation
  if (saved?.isTruncated) return
  const decodedOutput = decodeJsonValue(part.output)
  const content =
    saved?.type === 'read' ? saved.content : isJsonString(decodedOutput) ? decodedOutput : undefined
  if (!content) return
  return decodeTaskProgress(parseJsonText(content))
}

function TaskProgressDetails({ progress }: { progress: TaskProgress }): React.JSX.Element {
  const totalItems = progress.completed.length + progress.next.length

  return (
    <div className="min-w-0 space-y-4 wrap-anywhere text-xs leading-relaxed text-text-secondary">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="min-w-0 flex-1 whitespace-pre-wrap text-sm font-medium text-foreground">
          {progress.goal}
        </p>
        {totalItems > 0 && (
          <span className="shrink-0 text-xs tabular-nums text-text-tertiary">
            {progress.completed.length}/{totalItems} done
          </span>
        )}
      </div>

      {progress.blockers.length > 0 && (
        <div className="space-y-1.5 rounded-lg bg-danger-surface px-3 py-2.5 text-xs" role="note">
          <p className="flex items-center gap-1.5 font-medium text-destructive">
            <CircleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
            Blockers
          </p>
          <ul aria-label="Blockers" className="list-disc space-y-1 pl-4 text-destructive/95">
            {progress.blockers.map((note, index) => (
              <li className="whitespace-pre-wrap" key={index}>
                {note}
              </li>
            ))}
          </ul>
        </div>
      )}

      {progress.next.length > 0 && (
        <div className="space-y-1.5">
          <p className="flex items-center gap-1.5 font-medium text-foreground">
            <ArrowRightIcon aria-hidden="true" className="size-3.5 text-brand" />
            Next steps
          </p>
          <ul aria-label="Next steps" className="list-disc space-y-1 pl-4">
            {progress.next.map((note, index) => (
              <li className="whitespace-pre-wrap" key={index}>
                {note}
              </li>
            ))}
          </ul>
        </div>
      )}

      {progress.completed.length > 0 && (
        <div className="space-y-1.5">
          <p className="flex items-center gap-1.5 font-medium text-foreground">
            <CheckIcon aria-hidden="true" className="size-3.5 text-success" />
            Completed
          </p>
          <ul aria-label="Completed" className="list-disc space-y-1 pl-4">
            {progress.completed.map((note, index) => (
              <li className="whitespace-pre-wrap" key={index}>
                {note}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

export { readTaskProgress, TaskProgressDetails }

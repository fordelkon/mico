import type { JsonObject } from '@mico/ai-providers'
import type { SubagentOutputFormat, SubagentPremise } from '@mico/protocol'
import * as z from 'zod'

interface RequiredMemoryPremise {
  readonly key: string
  readonly label: string
}

const ASSERTED_PREMISE_LINE_RE = /^\s*(?:[-*•]\s*|\d+[.)]\s*)?(Fact|Memory)\s*:\s*(.*)$/i
const PREMISE_TAG_RE =
  /\[(?:checked\s*:[^\]]+|verified\s*:[^\]]+|memory\s*:[^\]]+|hypothesis(?:\s*:[^\]]+)?)\]/i
const MEMORY_TAG_RE = /\[memory\s*:[^\]]+\]/i
const MEMORY_TAG_CAPTURE_RE = /\[memory\s*:\s*([^\]]+)\]/gi
const PREMISE_VERDICTS_HEADING_RE =
  /(?:^|\n)\s*(?:#{1,6}\s*|\*{1,2})?Premise Verdicts\s*(?:\*{1,2})?\s*:/i
const VERDICT_TOKEN_RE = /\b(?:confirmed|contradicted|not\s+checked)\b/i
const BULLET_LINE_RE = /^\s*(?:[-*•]\s+|\d+[.)]\s+)/
const MARKDOWN_HEADING_RE = /^\s*#{1,3}\s+\S/

const PREMISE_VERDICTS_REQUIREMENT =
  'End your report with a "Premise Verdicts:" section listing each [memory] item with one of: "confirmed", "contradicted (evidence)", or "not checked".'
const JSON_OUTPUT_REQUIREMENT =
  'Return your final response strictly as valid JSON (no markdown fences or surrounding prose).'
const JSON_PREMISE_VERDICTS_REQUIREMENT =
  'Include a "premiseVerdicts" JSON object mapping each [memory: ...] source key to "confirmed", "contradicted (evidence)", or "not checked".'

const JsonObjectRecordSchema = z.record(z.string(), z.json())
const JsonStringRecordSchema = z.record(z.string(), z.string())
const JsonVerdictRecordSchema = z.object({
  premiseVerdicts: JsonStringRecordSchema
})
const JsonVerdictStringArraySchema = z.object({
  premiseVerdicts: z.array(z.string())
})
const JsonVerdictEntrySchema = z.object({
  premise: z.string().optional(),
  source: z.string().optional(),
  key: z.string().optional(),
  verdict: z.string().optional(),
  status: z.string().optional()
})
const JsonVerdictObjectArraySchema = z.object({
  premiseVerdicts: z.array(JsonVerdictEntrySchema)
})

function buildPremiseVerdictInstructions(
  requirePremiseVerdicts: boolean,
  outputFormat: SubagentOutputFormat
): string {
  if (outputFormat === 'json') {
    return requirePremiseVerdicts
      ? `${JSON_OUTPUT_REQUIREMENT} ${JSON_PREMISE_VERDICTS_REQUIREMENT}`
      : JSON_OUTPUT_REQUIREMENT
  }
  return requirePremiseVerdicts ? PREMISE_VERDICTS_REQUIREMENT : ''
}

/**
 * Deterministic Premise-Guard: fails closed when a delegation prompt asserts unlabelled
 * `Fact:` or `Memory:` lines without a `[checked: ...]`, `[memory: ...]`, or `[hypothesis]`
 * tag (or a non-empty structured `premises` array).
 */
function validateSubagentPremises(
  tasks: readonly string[],
  premises?: readonly SubagentPremise[]
): string | null {
  if (premises && premises.length > 0) return null
  for (let index = 0; index < tasks.length; index += 1) {
    const lines = tasks[index].split(/\r?\n/)
    for (const line of lines) {
      const match = ASSERTED_PREMISE_LINE_RE.exec(line)
      if (!match) continue
      if (PREMISE_TAG_RE.test(line)) continue
      const label = match[1]
      const rawClaim = match[2].trim()
      const snippet = rawClaim.length > 80 ? `${rawClaim.slice(0, 77)}...` : rawClaim
      return `Premise-Guard rejected task ${index + 1}: unlabelled "${label}:" assertion${snippet ? ` ("${snippet}")` : ''}. Tag each asserted premise with [checked: path:line], [memory: scope/key], or [hypothesis], or pass structured premises: [{ kind, source, claim }].`
    }
  }
  return null
}

function formatStructuredPremises(premises: readonly SubagentPremise[]): string {
  const lines = premises.map((premise) => {
    const tag =
      premise.kind === 'hypothesis'
        ? `[hypothesis: ${premise.source}]`
        : `[${premise.kind}: ${premise.source}]`
    return `- ${tag} ${premise.claim}`
  })
  return `Structured premises:\n${lines.join('\n')}`
}

function extractRequiredMemoryPremises(
  task: string,
  premises?: readonly SubagentPremise[]
): RequiredMemoryPremise[] {
  const seen = new Set<string>()
  const required: RequiredMemoryPremise[] = []
  const add = (rawKey: string): void => {
    const key = rawKey.trim()
    if (!key) return
    const normalized = key.toLowerCase()
    if (seen.has(normalized)) return
    seen.add(normalized)
    required.push({ key, label: `[memory: ${key}]` })
  }
  if (premises) {
    for (const premise of premises) {
      if (premise.kind === 'memory') add(premise.source)
    }
  }
  const matcher = new RegExp(MEMORY_TAG_CAPTURE_RE.source, 'gi')
  let match = matcher.exec(task)
  while (match !== null) {
    add(match[1])
    match = matcher.exec(task)
  }
  return required
}

function stripOptionalJsonFence(text: string): string {
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(trimmed)
  return fenced ? fenced[1].trim() : trimmed
}

function tryParseJsonObject(text: string): z.infer<typeof JsonObjectRecordSchema> | undefined {
  const unwrapped = stripOptionalJsonFence(text)
  if (!unwrapped.startsWith('{')) return undefined
  try {
    const parsed = JsonObjectRecordSchema.safeParse(JSON.parse(unwrapped))
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function findMissingJsonPremiseVerdicts(
  jsonReport: z.infer<typeof JsonObjectRecordSchema>,
  required: readonly RequiredMemoryPremise[]
): RequiredMemoryPremise[] | undefined {
  const asRecord = JsonVerdictRecordSchema.safeParse(jsonReport)
  if (asRecord.success) {
    const entries = Object.entries(asRecord.data.premiseVerdicts)
    return required.filter((premise) => {
      const needle = premise.key.toLowerCase()
      return !entries.some(
        ([entryKey, verdict]) =>
          entryKey.toLowerCase().includes(needle) && VERDICT_TOKEN_RE.test(verdict)
      )
    })
  }
  const asStringArray = JsonVerdictStringArraySchema.safeParse(jsonReport)
  if (asStringArray.success) {
    const entries = asStringArray.data.premiseVerdicts
    return required.filter((premise) => {
      const needle = premise.key.toLowerCase()
      return !entries.some(
        (entry) => entry.toLowerCase().includes(needle) && VERDICT_TOKEN_RE.test(entry)
      )
    })
  }
  const asObjectArray = JsonVerdictObjectArraySchema.safeParse(jsonReport)
  if (asObjectArray.success) {
    const entries = asObjectArray.data.premiseVerdicts
    return required.filter((premise) => {
      const needle = premise.key.toLowerCase()
      return !entries.some((entry) => {
        const keyText = entry.premise ?? entry.source ?? entry.key ?? ''
        const verdictText = entry.verdict ?? entry.status ?? ''
        return keyText.toLowerCase().includes(needle) && VERDICT_TOKEN_RE.test(verdictText)
      })
    })
  }
  return undefined
}

/**
 * Mechanically checks whether a worker report contains a `Premise Verdicts:` section
 * (or structured JSON `premiseVerdicts`) classifying every required `[memory]` premise
 * as `confirmed`, `contradicted`, or `not checked`.
 */
function findMissingPremiseVerdicts(
  report: string,
  required: readonly RequiredMemoryPremise[],
  outputFormat: SubagentOutputFormat = 'markdown'
): RequiredMemoryPremise[] {
  if (required.length === 0) return []

  const jsonReport = tryParseJsonObject(report)
  if (jsonReport !== undefined) {
    const jsonMissing = findMissingJsonPremiseVerdicts(jsonReport, required)
    if (jsonMissing !== undefined) return jsonMissing
    if (outputFormat === 'json') return [...required]
  }

  const headingMatch = PREMISE_VERDICTS_HEADING_RE.exec(report)
  if (!headingMatch) return [...required]

  const sectionTail = report.slice(headingMatch.index + headingMatch[0].length)
  const rawLines = sectionTail.split(/\r?\n/)
  const entries: string[] = []
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index]
    const trimmed = line.trim()
    if (!trimmed) continue
    if (index > 0 && MARKDOWN_HEADING_RE.test(line)) break
    if (
      entries.length === 0 ||
      BULLET_LINE_RE.test(line) ||
      MEMORY_TAG_RE.test(line) ||
      line.indexOf(':') >= 0
    ) {
      entries.push(trimmed)
    } else {
      entries[entries.length - 1] = `${entries[entries.length - 1]} ${trimmed}`
    }
  }

  return required.filter((premise) => {
    const needle = premise.key.toLowerCase()
    return !entries.some(
      (entry) => entry.toLowerCase().includes(needle) && VERDICT_TOKEN_RE.test(entry)
    )
  })
}

function mergePremiseVerdictsFollowUp(
  report: string,
  followUp: string,
  outputFormat: SubagentOutputFormat
): string {
  const trimmedFollowUp = followUp.trim()
  if (!trimmedFollowUp) return report

  if (outputFormat === 'json') {
    const baseJson = tryParseJsonObject(report)
    const followUpJson = tryParseJsonObject(trimmedFollowUp)
    if (baseJson && followUpJson) {
      const followUpVerdicts = JsonVerdictRecordSchema.safeParse(followUpJson)
      if (followUpVerdicts.success) {
        const existing = JsonStringRecordSchema.safeParse(baseJson.premiseVerdicts)
        const mergedVerdicts: JsonObject = {}
        if (existing.success) {
          for (const [key, value] of Object.entries(existing.data)) {
            mergedVerdicts[key] = value
          }
        }
        for (const [key, value] of Object.entries(followUpVerdicts.data.premiseVerdicts)) {
          mergedVerdicts[key] = value
        }
        return JSON.stringify({ ...baseJson, premiseVerdicts: mergedVerdicts })
      }
    }
  }

  const hasExistingHeading = PREMISE_VERDICTS_HEADING_RE.test(report)
  const followUpHeading = PREMISE_VERDICTS_HEADING_RE.exec(trimmedFollowUp)
  if (hasExistingHeading) {
    const appendedBody = followUpHeading
      ? trimmedFollowUp.slice(followUpHeading.index + followUpHeading[0].length).trim()
      : trimmedFollowUp
    return appendedBody ? `${report.trimEnd()}\n${appendedBody}` : report
  }
  if (followUpHeading) {
    return `${report.trimEnd()}\n\n${trimmedFollowUp}`
  }
  return `${report.trimEnd()}\n\nPremise Verdicts:\n${trimmedFollowUp}`
}

export {
  buildPremiseVerdictInstructions,
  extractRequiredMemoryPremises,
  findMissingPremiseVerdicts,
  formatStructuredPremises,
  mergePremiseVerdictsFollowUp,
  stripOptionalJsonFence,
  validateSubagentPremises,
  type RequiredMemoryPremise
}

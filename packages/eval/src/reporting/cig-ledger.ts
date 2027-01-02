import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import * as z from 'zod'
import { isMissingFileError } from '../shared/fs'

type CigLedgerOutcome = 'accepted' | 'rejected' | 'inconclusive'

interface CigLedgerMetricsSummary {
  readonly solveRateDelta: number | null
  readonly tokenRatio: number | null
  readonly latencyRatio: number | null
  readonly costRatio?: number | null
  readonly effectiveDeliveryRate?: number
  readonly conditionalQuality?: number
  readonly regressedCount?: number
}

interface CigLedgerEntry {
  readonly id: string
  readonly timestamp: string
  readonly hypothesis: string
  readonly intervention: string
  readonly gitSha: string
  readonly evidence: readonly string[]
  readonly outcome: CigLedgerOutcome
  readonly metricsSummary: CigLedgerMetricsSummary
}

const CigLedgerMetricsSummarySchema: z.ZodType<CigLedgerMetricsSummary> = z.object({
  solveRateDelta: z.number().finite().nullable(),
  tokenRatio: z.number().finite().nullable(),
  latencyRatio: z.number().finite().nullable(),
  costRatio: z.number().finite().nullable().optional(),
  effectiveDeliveryRate: z.number().finite().min(0).max(1).optional(),
  conditionalQuality: z.number().finite().min(0).max(1).optional(),
  regressedCount: z.number().int().nonnegative().optional()
})

const CigLedgerEntrySchema: z.ZodType<CigLedgerEntry> = z.object({
  id: z.string().min(1),
  timestamp: z.string().min(1),
  hypothesis: z.string().min(1),
  intervention: z.string().min(1),
  gitSha: z.string().min(1),
  evidence: z.array(z.string()),
  outcome: z.enum(['accepted', 'rejected', 'inconclusive']),
  metricsSummary: CigLedgerMetricsSummarySchema
})

/**
 * Atomically appends one validated Causal Intervention Graph ledger entry in JSONL format
 * (`O_APPEND` single-line write after creating parent directories).
 */
async function appendCigLedgerEntry(filePath: string, entry: CigLedgerEntry): Promise<void> {
  const validated = CigLedgerEntrySchema.parse(entry)
  await mkdir(dirname(filePath), { recursive: true })
  const line = `${JSON.stringify(validated)}\n`
  await appendFile(filePath, line, { encoding: 'utf8', flag: 'a' })
}

/** Reads and validates all Causal Intervention Graph ledger entries from a JSONL file. */
async function readCigLedger(filePath: string): Promise<CigLedgerEntry[]> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (error) {
    if (error instanceof Error && isMissingFileError(error)) return []
    throw error
  }
  const entries: CigLedgerEntry[] = []
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    entries.push(CigLedgerEntrySchema.parse(JSON.parse(trimmed)))
  }
  return entries
}

export {
  appendCigLedgerEntry,
  type CigLedgerEntry,
  CigLedgerEntrySchema,
  type CigLedgerMetricsSummary,
  CigLedgerMetricsSummarySchema,
  type CigLedgerOutcome,
  readCigLedger
}

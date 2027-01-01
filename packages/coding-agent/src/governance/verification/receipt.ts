import { createHash, type Hash } from 'node:crypto'

export type VerdictOutcome = 'PASS' | 'FAIL' | 'UNMEASURABLE'

export type VerdictCheckStatus = 'pass' | 'fail' | 'skipped' | 'missing' | 'unmeasurable'

export interface VerdictReceiptCheck {
  readonly name: string
  readonly status: VerdictCheckStatus
  readonly command?: string
  readonly exitCode?: number | null
  readonly detail?: string
}

export interface VerdictReceipt {
  readonly schemaVersion: 1
  readonly scenarioId: string
  readonly verdict: VerdictOutcome
  readonly claimedTreeSha: string
  readonly testedTreeSha: string
  readonly requiredChecks: readonly string[]
  readonly observedChecks: readonly VerdictReceiptCheck[]
  readonly tamperedFiles: readonly string[]
  readonly strayFiles: readonly string[]
  readonly issuedAt: string
  readonly receiptSha256: string
}

export type RuntimeVerdictReceipt = VerdictReceipt

export interface BuildVerdictReceiptInput {
  readonly scenarioId: string
  readonly verdict: VerdictOutcome
  readonly claimedTreeSha: string
  readonly testedTreeSha: string
  readonly requiredChecks: readonly string[]
  readonly observedChecks: readonly VerdictReceiptCheck[]
  readonly tamperedFiles: readonly string[]
  readonly strayFiles: readonly string[]
  readonly issuedAt?: string
}

export interface VerdictReceiptVerification {
  readonly valid: boolean
  readonly reasons: readonly string[]
}

type VerdictReceiptPayload = Omit<VerdictReceipt, 'receiptSha256'>

type MutableVerdictReceiptCheck = {
  name: string
  status: VerdictCheckStatus
  command?: string
  exitCode?: number | null
  detail?: string
}

/**
 * Feeds a length-framed `(relPath, content)` file entry into a SHA-256 tree hash so
 * in-memory receipt digests and on-disk workspace digests share identical framing.
 */
export function updateTreeHashFile(hash: Hash, relPath: string, content: string): void {
  hash.update(String(Buffer.byteLength(relPath)))
  hash.update('\0')
  hash.update(relPath)
  hash.update('\0')
  hash.update(String(Buffer.byteLength(content)))
  hash.update('\0')
  hash.update(content)
  hash.update('\0')
}

/**
 * Feeds a length-framed `(relPath, sentinel)` metadata/deleted entry into a SHA-256 tree hash.
 */
export function updateTreeHashSentinel(hash: Hash, relPath: string, sentinel: string): void {
  hash.update(String(Buffer.byteLength(relPath)))
  hash.update('\0')
  hash.update(relPath)
  hash.update('\0')
  hash.update(sentinel)
  hash.update('\0')
}

/**
 * Computes a deterministic SHA-256 tree digest over an in-memory map of relative paths to contents.
 */
export function computeFileMapTreeSha(files: ReadonlyMap<string, string>): string {
  const entries = [...files.entries()].sort((left, right) =>
    left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0
  )
  const hash = createHash('sha256')
  for (const [relPath, content] of entries) {
    updateTreeHashFile(hash, relPath, content)
  }
  return hash.digest('hex')
}

function serializeCheckCanonical(check: VerdictReceiptCheck): string {
  const fields: string[] = []
  if (check.command !== undefined) {
    fields.push(`"command":${JSON.stringify(check.command)}`)
  }
  if (check.detail !== undefined) {
    fields.push(`"detail":${JSON.stringify(check.detail)}`)
  }
  if (check.exitCode !== undefined) {
    fields.push(`"exitCode":${JSON.stringify(check.exitCode)}`)
  }
  fields.push(`"name":${JSON.stringify(check.name)}`)
  fields.push(`"status":${JSON.stringify(check.status)}`)
  return `{${fields.join(',')}}`
}

function serializeReceiptPayloadCanonical(payload: VerdictReceiptPayload): string {
  return [
    '{',
    `"claimedTreeSha":${JSON.stringify(payload.claimedTreeSha)},`,
    `"issuedAt":${JSON.stringify(payload.issuedAt)},`,
    `"observedChecks":[${payload.observedChecks.map(serializeCheckCanonical).join(',')}],`,
    `"requiredChecks":${JSON.stringify(payload.requiredChecks)},`,
    `"scenarioId":${JSON.stringify(payload.scenarioId)},`,
    `"schemaVersion":${JSON.stringify(payload.schemaVersion)},`,
    `"strayFiles":${JSON.stringify(payload.strayFiles)},`,
    `"tamperedFiles":${JSON.stringify(payload.tamperedFiles)},`,
    `"testedTreeSha":${JSON.stringify(payload.testedTreeSha)},`,
    `"verdict":${JSON.stringify(payload.verdict)}`,
    '}'
  ].join('')
}

function computeReceiptSha256(payload: VerdictReceiptPayload): string {
  const canonicalJson = serializeReceiptPayloadCanonical(payload)
  return createHash('sha256').update(canonicalJson).digest('hex')
}

function cloneCheck(check: VerdictReceiptCheck): VerdictReceiptCheck {
  const copy: MutableVerdictReceiptCheck = {
    name: check.name,
    status: check.status
  }
  if (check.command !== undefined) copy.command = check.command
  if (check.exitCode !== undefined) copy.exitCode = check.exitCode
  if (check.detail !== undefined) copy.detail = check.detail
  return copy
}

/**
 * Builds a tamper-evident machine-verifiable completion receipt (`receipt-check`) with a
 * deterministic canonical-JSON SHA-256 digest (`receiptSha256`).
 */
export function buildVerdictReceipt(input: BuildVerdictReceiptInput): VerdictReceipt {
  const payload: VerdictReceiptPayload = {
    schemaVersion: 1,
    scenarioId: input.scenarioId,
    verdict: input.verdict,
    claimedTreeSha: input.claimedTreeSha,
    testedTreeSha: input.testedTreeSha,
    requiredChecks: [...input.requiredChecks],
    observedChecks: input.observedChecks.map(cloneCheck),
    tamperedFiles: [...input.tamperedFiles],
    strayFiles: [...input.strayFiles],
    issuedAt: input.issuedAt ?? new Date().toISOString()
  }
  const receiptSha256 = computeReceiptSha256(payload)
  return {
    ...payload,
    receiptSha256
  }
}

/**
 * Strictly verifies a machine-checkable completion receipt against five invariants:
 * 1. `receiptSha256` matches recomputed canonical-JSON SHA-256 (untampered).
 * 2. `claimedTreeSha === testedTreeSha` and both are non-empty.
 * 3. Every check in `expectedRequiredChecks` (and `receipt.requiredChecks`) appears in
 *    `observedChecks` with status strictly `'pass'` (`skipped` / `missing` / `fail` / `unmeasurable` fail).
 * 4. `tamperedFiles.length === 0`.
 * 5. `receipt.verdict === 'PASS'`.
 */
export function verifyVerdictReceipt(
  receipt: VerdictReceipt,
  expectedRequiredChecks: readonly string[]
): VerdictReceiptVerification {
  const reasons: string[] = []

  if (receipt.schemaVersion !== 1) {
    reasons.push(`Unsupported receipt schemaVersion: ${String(receipt.schemaVersion)}.`)
  }

  const expectedDigest = computeReceiptSha256({
    schemaVersion: receipt.schemaVersion,
    scenarioId: receipt.scenarioId,
    verdict: receipt.verdict,
    claimedTreeSha: receipt.claimedTreeSha,
    testedTreeSha: receipt.testedTreeSha,
    requiredChecks: receipt.requiredChecks,
    observedChecks: receipt.observedChecks,
    tamperedFiles: receipt.tamperedFiles,
    strayFiles: receipt.strayFiles,
    issuedAt: receipt.issuedAt
  })
  if (receipt.receiptSha256 !== expectedDigest) {
    reasons.push('Receipt SHA-256 digest mismatch (receipt was tampered with or malformed).')
  }

  if (receipt.claimedTreeSha.length === 0 || receipt.testedTreeSha.length === 0) {
    reasons.push('Both claimedTreeSha and testedTreeSha must be non-empty.')
  } else if (receipt.claimedTreeSha !== receipt.testedTreeSha) {
    reasons.push(
      `claimedTreeSha (${receipt.claimedTreeSha}) does not match testedTreeSha (${receipt.testedTreeSha}).`
    )
  }

  const requiredSet = new Set<string>([...expectedRequiredChecks, ...receipt.requiredChecks])
  for (const checkName of requiredSet) {
    const matches = receipt.observedChecks.filter((entry) => entry.name === checkName)
    if (matches.length === 0) {
      reasons.push(`Required check "${checkName}" is missing from observedChecks.`)
      continue
    }
    const failing = matches.filter((entry) => entry.status !== 'pass')
    if (failing.length > 0) {
      const statuses = failing.map((entry) => entry.status).join(', ')
      reasons.push(`Required check "${checkName}" did not pass (status: ${statuses}).`)
    }
  }

  if (receipt.tamperedFiles.length > 0) {
    reasons.push(`Tampered files detected: ${receipt.tamperedFiles.join(', ')}.`)
  }

  if (receipt.verdict !== 'PASS') {
    reasons.push(`Receipt verdict is "${receipt.verdict}", expected "PASS".`)
  }

  return {
    valid: reasons.length === 0,
    reasons
  }
}

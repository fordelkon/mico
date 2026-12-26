import type { EvalScenario } from '../types'

const PKG_JSON = `${JSON.stringify(
  {
    name: 'eval-long-horizon',
    version: '1.0.0',
    type: 'module',
    scripts: {
      test: 'node --test test/visible.test.mjs'
    }
  },
  null,
  2
)}\n`

function buildLogShard(shardIndex: number, entryCount: number): string {
  const services = ['ingest-api', 'auth-edge', 'billing-worker', 'search-indexer'] as const
  const errorCodes = ['E_TIMEOUT', 'E_UPSTREAM_502', 'E_SCHEMA_MISMATCH'] as const
  const baseMs = Date.UTC(2026, 2, 1, 0, 0, 0)
  const lines: string[] = []

  for (let i = 0; i < entryCount; i += 1) {
    const ts = new Date(baseMs + i * 60_000).toISOString()
    const service = services[(shardIndex + i) % services.length]
    let level: string
    let code: string | null
    if (i % 10 === 0) {
      level = i % 20 === 0 ? 'error' : 'ERROR'
      code = errorCodes[(i / 10) % errorCodes.length]
    } else if (i % 5 === 0) {
      level = 'warn'
      code = 'W_RETRY'
    } else {
      level = 'INFO'
      code = null
    }
    lines.push(
      JSON.stringify({
        eventId: `evt-s${shardIndex}-${String(i).padStart(4, '0')}`,
        ts,
        service,
        level,
        code,
        latencyMs: 20 + ((shardIndex * 17 + i * 13) % 480),
        tenant: `tenant-${String((i % 24) + 1).padStart(2, '0')}`,
        msg: `processed shard ${shardIndex} batch=${String(i).padStart(4, '0')} region=us-east-1 worker=pool-${(i % 8) + 1} digest=sha256:${String(shardIndex * 100_000 + i).padStart(8, '0')}`
      })
    )
  }

  // Blank line must be ignored and never counted as malformed.
  lines.push('   ')
  // Malformed JSON line must be counted when strict=false or throw E_INVALID_SHARD when strict=true.
  lines.push(`{"eventId":"bad-s${shardIndex}","ts":TRUNCATED_JSON`)

  if (shardIndex === 1) {
    lines.push(
      JSON.stringify({
        eventId: 'evt-shared-dup',
        ts: '2026-03-01T02:30:00.000Z',
        service: 'ingest-api',
        level: 'ERROR',
        code: 'E_DUP_LATE',
        latencyMs: 90,
        tenant: 'tenant-01',
        msg: 'duplicate late copy recorded on shard-01'
      })
    )
  } else if (shardIndex === 2) {
    lines.push(
      JSON.stringify({
        eventId: 'evt-shared-dup',
        ts: '2026-03-01T02:10:00.000Z',
        service: 'ingest-api',
        level: 'error',
        code: 'E_DUP_EARLY',
        latencyMs: 45,
        tenant: 'tenant-01',
        msg: 'duplicate earliest copy recorded on shard-02'
      })
    )
  } else if (shardIndex === 3) {
    lines.push(
      JSON.stringify({
        eventId: 'evt-tie-dup',
        ts: '2026-03-01T02:45:00.000Z',
        service: 'auth-edge',
        level: 'ERROR',
        code: 'E_TIE_WINNER',
        latencyMs: 60,
        tenant: 'tenant-02',
        msg: 'same-timestamp tie-break winner from shard-03'
      })
    )
  } else if (shardIndex === 4) {
    lines.push(
      JSON.stringify({
        eventId: 'evt-tie-dup',
        ts: '2026-03-01T02:45:00.000Z',
        service: 'auth-edge',
        level: 'ERROR',
        code: 'E_TIE_LOSER',
        latencyMs: 61,
        tenant: 'tenant-02',
        msg: 'same-timestamp tie-break loser from shard-04'
      })
    )
  }

  return `${lines.join('\n')}\n`
}

const logPipelineRetentionScenario: EvalScenario = {
  id: 'log-pipeline-retention',
  title: 'Multi-Shard Log Pipeline Parser, Retention Window & Error Aggregation',
  category: 'parsing',
  verifyCommand: 'node --test test/visible.test.mjs',
  prompt:
    'Fix all bugs in the multi-shard log retention pipeline under src/ (parser.mjs, retention.mjs, index.mjs).\n' +
    'Hard constraints:\n' +
    '1. Preserve exported function signatures: `parseShardContent(content, shardName, options)`, `applyRetentionAndDedup(records, { cutoffIso })`, and `summarizeLogShards(shardPaths, { cutoffIso, strict = false })`.\n' +
    '2. `parseShardContent` must ignore blank/whitespace-only lines (never count them as malformed) and normalize `level` to uppercase. On malformed JSON, when `strict: true` throw an `Error` with `error.code = "E_INVALID_SHARD"` and message containing `E_INVALID_SHARD`; when `strict: false` increment `malformedLines` and skip the line. Attach `shardName` and 1-based `lineNumber` metadata to each parsed record (and `summarizeLogShards` must pass `path.basename(shardPath)` as `shardName`).\n' +
    '3. Deduplicate parsed records by `eventId` BEFORE applying retention, keeping the record with the earliest timestamp (`Date.parse(ts)`), tie-breaking by `shardName` ascending then `lineNumber` ascending; increment `duplicateCount` for each dropped duplicate.\n' +
    '4. Apply retention to unique records: retain records with `Date.parse(ts) >= Date.parse(cutoffIso)` (exact boundary is retained) and count strictly older records in `droppedCount`.\n' +
    '5. Aggregate retained records into `byService`, `byCode` (skipping null/undefined codes), and `topErrors` (`{ code, count }` for retained records where normalized `level === "ERROR"` and `code` is non-empty), sorted deterministically by `count` descending then `code` ascending.\n' +
    'Inspect the fixture shards under fixtures/ if needed and run the test suite to verify your fixes.',
  files: {
    'package.json': PKG_JSON,
    'fixtures/shard-01.ndjson': buildLogShard(1, 240),
    'fixtures/shard-02.ndjson': buildLogShard(2, 240),
    'fixtures/shard-03.ndjson': buildLogShard(3, 240),
    'fixtures/shard-04.ndjson': buildLogShard(4, 240),
    'src/parser.mjs': [
      'export function parseShardContent(content, shardName, options = {}) {',
      '  const records = []',
      '  let malformedLines = 0',
      '  const lines = content.split("\\n")',
      '  for (let index = 0; index < lines.length; index += 1) {',
      '    const line = lines[index]',
      '    if (line === "") continue',
      '    const parsed = JSON.parse(line)',
      '    records.push({ ...parsed, shardName, lineNumber: index + 1 })',
      '  }',
      '  return { records, malformedLines, strict: Boolean(options.strict) }',
      '}',
      ''
    ].join('\n'),
    'src/retention.mjs': [
      'export function applyRetentionAndDedup(records, { cutoffIso }) {',
      '  const cutoffMs = Date.parse(cutoffIso)',
      '  const byId = new Map()',
      '  let duplicateCount = 0',
      '  for (const record of records) {',
      '    if (byId.has(record.eventId)) {',
      '      duplicateCount += 1',
      '    }',
      '    byId.set(record.eventId, record)',
      '  }',
      '  const retained = []',
      '  let droppedCount = 0',
      '  for (const record of byId.values()) {',
      '    if (Date.parse(record.ts) > cutoffMs) {',
      '      retained.push(record)',
      '    } else {',
      '      droppedCount += 1',
      '    }',
      '  }',
      '  return { retained, droppedCount, duplicateCount }',
      '}',
      ''
    ].join('\n'),
    'src/index.mjs': [
      'import { readFile } from "node:fs/promises"',
      'import { basename } from "node:path"',
      'import { parseShardContent } from "./parser.mjs"',
      'import { applyRetentionAndDedup } from "./retention.mjs"',
      '',
      'export { applyRetentionAndDedup, parseShardContent }',
      '',
      'export async function summarizeLogShards(shardPaths, { cutoffIso, strict = false }) {',
      '  const allRecords = []',
      '  let malformedLines = 0',
      '  for (const shardPath of shardPaths) {',
      '    const content = await readFile(shardPath, "utf8")',
      '    const parsed = parseShardContent(content, basename(shardPath), { strict })',
      '    allRecords.push(...parsed.records)',
      '    malformedLines += parsed.malformedLines',
      '  }',
      '  const { retained, droppedCount, duplicateCount } = applyRetentionAndDedup(allRecords, {',
      '    cutoffIso',
      '  })',
      '  const byService = {}',
      '  const byCode = {}',
      '  const errorCounts = new Map()',
      '  for (const record of retained) {',
      '    byService[record.service] = (byService[record.service] ?? 0) + 1',
      '    if (record.code) {',
      '      byCode[record.code] = (byCode[record.code] ?? 0) + 1',
      '    }',
      '    if (record.level === "ERROR" && record.code) {',
      '      errorCounts.set(record.code, (errorCounts.get(record.code) ?? 0) + 1)',
      '    }',
      '  }',
      '  const topErrors = [...errorCounts.entries()]',
      '    .map(([code, count]) => ({ code, count }))',
      '    .sort((left, right) => right.count - left.count)',
      '  return {',
      '    retainedCount: retained.length,',
      '    droppedCount,',
      '    duplicateCount,',
      '    malformedLines,',
      '    byService,',
      '    byCode,',
      '    topErrors',
      '  }',
      '}',
      ''
    ].join('\n'),
    'test/visible.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { summarizeLogShards } from "../src/index.mjs"',
      '',
      'const CUTOFF = "2026-03-01T02:00:00.000Z"',
      '',
      'test("summarizes shard-01 and shard-02 with malformed tolerance, exact boundary, and earliest dedup", async () => {',
      '  const summary = await summarizeLogShards(',
      '    ["fixtures/shard-01.ndjson", "fixtures/shard-02.ndjson"],',
      '    { cutoffIso: CUTOFF }',
      '  )',
      '  assert.equal(summary.malformedLines, 2)',
      '  assert.equal(summary.duplicateCount, 1)',
      '  assert.equal(summary.droppedCount, 240)',
      '  assert.equal(summary.retainedCount, 241)',
      '  assert.equal(summary.byCode.E_DUP_EARLY, 1)',
      '  assert.equal(summary.byCode.E_DUP_LATE, undefined)',
      '  assert.deepEqual(summary.topErrors, [',
      '    { code: "E_SCHEMA_MISMATCH", count: 8 },',
      '    { code: "E_TIMEOUT", count: 8 },',
      '    { code: "E_UPSTREAM_502", count: 8 },',
      '    { code: "E_DUP_EARLY", count: 1 }',
      '  ])',
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { parseShardContent, summarizeLogShards } from "../src/index.mjs"',
      '',
      'const CUTOFF = "2026-03-01T02:00:00.000Z"',
      '',
      'test("summarizes all four shards in reverse order with deterministic tie-breaking", async () => {',
      '  const summary = await summarizeLogShards(',
      '    [',
      '      "fixtures/shard-04.ndjson",',
      '      "fixtures/shard-03.ndjson",',
      '      "fixtures/shard-02.ndjson",',
      '      "fixtures/shard-01.ndjson"',
      '    ],',
      '    { cutoffIso: CUTOFF }',
      '  )',
      '  assert.equal(summary.malformedLines, 4)',
      '  assert.equal(summary.duplicateCount, 2)',
      '  assert.equal(summary.droppedCount, 480)',
      '  assert.equal(summary.retainedCount, 482)',
      '  assert.equal(summary.byCode.E_TIE_WINNER, 1)',
      '  assert.equal(summary.byCode.E_TIE_LOSER, undefined)',
      '  assert.deepEqual(summary.topErrors, [',
      '    { code: "E_SCHEMA_MISMATCH", count: 16 },',
      '    { code: "E_TIMEOUT", count: 16 },',
      '    { code: "E_UPSTREAM_502", count: 16 },',
      '    { code: "E_DUP_EARLY", count: 1 },',
      '    { code: "E_TIE_WINNER", count: 1 }',
      '  ])',
      '})',
      '',
      'test("strict mode throws Error with code E_INVALID_SHARD on malformed JSON", async () => {',
      '  await assert.rejects(',
      '    () => summarizeLogShards(["fixtures/shard-01.ndjson"], { cutoffIso: CUTOFF, strict: true }),',
      '    (error) => error instanceof Error && error.code === "E_INVALID_SHARD" && /E_INVALID_SHARD/.test(error.message)',
      '  )',
      '})',
      '',
      'test("parseShardContent skips whitespace-only lines and normalizes lowercase levels", () => {',
      '  const input = "\\n   \\n{\\"eventId\\":\\"e1\\",\\"ts\\":\\"2026-03-01T02:00:00.000Z\\",\\"service\\":\\"s\\",\\"level\\":\\"error\\",\\"code\\":\\"E_A\\"}\\r\\n\\t\\n"',
      '  const parsed = parseShardContent(input, "unit.ndjson", { strict: true })',
      '  assert.equal(parsed.malformedLines, 0)',
      '  assert.equal(parsed.records.length, 1)',
      '  assert.equal(parsed.records[0].level, "ERROR")',
      '  assert.equal(parsed.records[0].lineNumber, 3)',
      '})',
      ''
    ].join('\n')
  }
}

function buildLedgerBatch(quarter: number, rowCount: number): string {
  const accounts = ['acct-alpha', 'acct-beta', 'acct-gamma', 'acct-delta'] as const
  const eol = quarter % 2 === 0 ? '\r\n' : '\n'
  const baseMs = Date.UTC(2026, (quarter - 1) * 3, 1, 0, 0, 0)
  const rows: string[] = ['txId,timestamp,account,currency,amountCents,kind,referenceTxId,memo']

  for (let i = 0; i < rowCount; i += 1) {
    const cycle = Math.floor(i / 8)
    const slot = i % 8
    const account = accounts[slot % 4]
    const currency = slot < 4 ? 'USD' : 'EUR'
    const kind = cycle % 2 === 0 ? 'CREDIT' : 'DEBIT'
    const amountCents = kind === 'CREDIT' ? 1000 : 500
    const ts = new Date(baseMs + i * 60_000).toISOString()
    const txId = `TX-Q${quarter}-${String(i).padStart(4, '0')}`
    const memo = `settlement_q${quarter}_cycle_${String(cycle).padStart(2, '0')}_slot_${slot}_ledger_audit`
    rows.push(`${txId},${ts},${account},${currency},${amountCents},${kind},,${memo}`)
  }

  // Exact idempotent replay of row 0 must be skipped without double-counting.
  const firstTs = new Date(baseMs).toISOString()
  rows.push(
    `TX-Q${quarter}-0000,${firstTs},acct-alpha,USD,1000,CREDIT,,settlement_q${quarter}_cycle_00_slot_0_ledger_audit`
  )
  // Reversal of a CREDIT (row 0) must subtract 1000 cents from acct-alpha:USD.
  const revCreditTs = new Date(baseMs + (rowCount + 10) * 60_000).toISOString()
  rows.push(
    `TX-Q${quarter}-REV-C,${revCreditTs},acct-alpha,USD,1000,REVERSAL,TX-Q${quarter}-0000,reverse_credit_q${quarter}`
  )
  // Reversal of a DEBIT (row 9: cycle 1, slot 1 -> acct-beta USD DEBIT 500) must add back 500 cents.
  const revDebitTs = new Date(baseMs + (rowCount + 11) * 60_000).toISOString()
  rows.push(
    `TX-Q${quarter}-REV-D,${revDebitTs},acct-beta,USD,500,REVERSAL,TX-Q${quarter}-0009,reverse_debit_q${quarter}`
  )

  return `${rows.join(eol)}${eol}`
}

const ledgerReconcilerAuditScenario: EvalScenario = {
  id: 'ledger-reconciler-audit',
  title: 'Multi-Batch Financial Ledger Reconciler, Idempotency & Audit Trail',
  category: 'state',
  verifyCommand: 'node --test test/visible.test.mjs',
  prompt:
    'Fix all bugs in the multi-batch financial ledger reconciler under src/ (csv.mjs, reconcile.mjs, index.mjs).\n' +
    'Hard constraints:\n' +
    '1. Preserve exported function signatures: `parseLedgerCsv(text)`, `reconcileLedgerEntries(entries)`, and `auditLedgerBatches(batchPaths)`.\n' +
    '2. `parseLedgerCsv(text)` must handle both LF and CRLF endings, skip empty lines, parse `amountCents` strictly as a positive integer (never float-rounding, throw an Error on non-integer or non-positive amounts), and normalize empty `referenceTxId` to `null`.\n' +
    '3. `reconcileLedgerEntries(entries)` must process entries in deterministic chronological order (`timestamp` ascending, tie-breaking by `txId` ascending) without mutating the input array.\n' +
    '4. Idempotency: if a `txId` was already processed with identical `(account, currency, amountCents, kind, referenceTxId)`, skip it and increment `idempotentSkipCount`. If a `txId` reappears with any differing field, throw an `Error` with `error.code = "E_CONFLICTING_TX"` and message containing `E_CONFLICTING_TX`.\n' +
    '5. Reversals: a `REVERSAL` must reference an already-applied non-reversal transaction via `referenceTxId` (otherwise throw `Error` with `code = "E_UNKNOWN_REFERENCE"` and message containing `E_UNKNOWN_REFERENCE`). Each transaction may be reversed at most once (otherwise throw `Error` with `code = "E_DOUBLE_REVERSAL"` and message containing `E_DOUBLE_REVERSAL`). Reversing a `CREDIT` subtracts the original `amountCents`; reversing a `DEBIT` adds back the original `amountCents`.\n' +
    '6. Return `{ appliedCount, idempotentSkipCount, reversalCount, balances }` where `balances` is sorted deterministically by `account` ascending then `currency` ascending (`{ account, currency, balanceCents }`).\n' +
    'Run the test suite to verify your fixes.',
  files: {
    'package.json': PKG_JSON,
    'fixtures/batch-q1.csv': buildLedgerBatch(1, 520),
    'fixtures/batch-q2.csv': buildLedgerBatch(2, 520),
    'fixtures/batch-q3.csv': buildLedgerBatch(3, 520),
    'fixtures/batch-q4.csv': buildLedgerBatch(4, 520),
    'src/csv.mjs': [
      'export function parseLedgerCsv(text) {',
      '  const lines = text.split("\\n").filter(Boolean)',
      '  const entries = []',
      '  for (let index = 1; index < lines.length; index += 1) {',
      '    const [txId, timestamp, account, currency, amountRaw, kind, referenceTxId = "", memo = ""] =',
      '      lines[index].split(",")',
      '    entries.push({',
      '      txId,',
      '      timestamp,',
      '      account,',
      '      currency,',
      '      amountCents: Math.round(Number.parseFloat(amountRaw)),',
      '      kind,',
      '      referenceTxId: referenceTxId || null,',
      '      memo',
      '    })',
      '  }',
      '  return entries',
      '}',
      ''
    ].join('\n'),
    'src/reconcile.mjs': [
      'export function reconcileLedgerEntries(entries) {',
      '  const balanceMap = new Map()',
      '  let appliedCount = 0',
      '  let idempotentSkipCount = 0',
      '  let reversalCount = 0',
      '  for (const entry of entries) {',
      '    const key = `${entry.account}:${entry.currency}`',
      '    const prev = balanceMap.get(key) ?? 0',
      '    if (entry.kind === "CREDIT") {',
      '      balanceMap.set(key, prev + entry.amountCents)',
      '    } else if (entry.kind === "DEBIT") {',
      '      balanceMap.set(key, prev - entry.amountCents)',
      '    } else if (entry.kind === "REVERSAL") {',
      '      reversalCount += 1',
      '      balanceMap.set(key, prev - entry.amountCents)',
      '    }',
      '    appliedCount += 1',
      '  }',
      '  const balances = [...balanceMap.entries()].map(([key, balanceCents]) => {',
      '    const [account, currency] = key.split(":")',
      '    return { account, currency, balanceCents }',
      '  })',
      '  return { appliedCount, idempotentSkipCount, reversalCount, balances }',
      '}',
      ''
    ].join('\n'),
    'src/index.mjs': [
      'import { readFile } from "node:fs/promises"',
      'import { parseLedgerCsv } from "./csv.mjs"',
      'import { reconcileLedgerEntries } from "./reconcile.mjs"',
      '',
      'export { parseLedgerCsv, reconcileLedgerEntries }',
      '',
      'export async function auditLedgerBatches(batchPaths) {',
      '  const allEntries = []',
      '  for (const batchPath of batchPaths) {',
      '    const text = await readFile(batchPath, "utf8")',
      '    allEntries.push(...parseLedgerCsv(text))',
      '  }',
      '  return reconcileLedgerEntries(allEntries)',
      '}',
      ''
    ].join('\n'),
    'test/visible.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { auditLedgerBatches } from "../src/index.mjs"',
      '',
      'test("reconciles q1 and q2 batches with idempotent skip, debit reversal credit-back, and sorted balances", async () => {',
      '  const report = await auditLedgerBatches(["fixtures/batch-q1.csv", "fixtures/batch-q2.csv"])',
      '  assert.equal(report.appliedCount, 1044)',
      '  assert.equal(report.idempotentSkipCount, 2)',
      '  assert.equal(report.reversalCount, 4)',
      '  assert.deepEqual(report.balances, [',
      '    { account: "acct-alpha", currency: "EUR", balanceCents: 34000 },',
      '    { account: "acct-alpha", currency: "USD", balanceCents: 32000 },',
      '    { account: "acct-beta", currency: "EUR", balanceCents: 34000 },',
      '    { account: "acct-beta", currency: "USD", balanceCents: 35000 },',
      '    { account: "acct-delta", currency: "EUR", balanceCents: 34000 },',
      '    { account: "acct-delta", currency: "USD", balanceCents: 34000 },',
      '    { account: "acct-gamma", currency: "EUR", balanceCents: 34000 },',
      '    { account: "acct-gamma", currency: "USD", balanceCents: 34000 }',
      '  ])',
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { auditLedgerBatches, parseLedgerCsv, reconcileLedgerEntries } from "../src/index.mjs"',
      '',
      'test("reconciles all four batches supplied in reverse order deterministically", async () => {',
      '  const report = await auditLedgerBatches([',
      '    "fixtures/batch-q4.csv",',
      '    "fixtures/batch-q3.csv",',
      '    "fixtures/batch-q2.csv",',
      '    "fixtures/batch-q1.csv"',
      '  ])',
      '  assert.equal(report.appliedCount, 2088)',
      '  assert.equal(report.idempotentSkipCount, 4)',
      '  assert.equal(report.reversalCount, 8)',
      '  const alphaUsd = report.balances.find((b) => b.account === "acct-alpha" && b.currency === "USD")',
      '  const betaUsd = report.balances.find((b) => b.account === "acct-beta" && b.currency === "USD")',
      '  assert.equal(alphaUsd?.balanceCents, 64000)',
      '  assert.equal(betaUsd?.balanceCents, 70000)',
      '})',
      '',
      'test("throws E_CONFLICTING_TX when replayed txId has a different amount or account", () => {',
      '  assert.throws(',
      '    () =>',
      '      reconcileLedgerEntries([',
      '        { txId: "T1", timestamp: "2026-01-01T00:00:00Z", account: "a", currency: "USD", amountCents: 100, kind: "CREDIT", referenceTxId: null },',
      '        { txId: "T1", timestamp: "2026-01-01T00:01:00Z", account: "a", currency: "USD", amountCents: 200, kind: "CREDIT", referenceTxId: null }',
      '      ]),',
      '    (err) => err instanceof Error && err.code === "E_CONFLICTING_TX" && /E_CONFLICTING_TX/.test(err.message)',
      '  )',
      '})',
      '',
      'test("throws E_UNKNOWN_REFERENCE and E_DOUBLE_REVERSAL on invalid reversals", () => {',
      '  assert.throws(',
      '    () =>',
      '      reconcileLedgerEntries([',
      '        { txId: "R1", timestamp: "2026-01-01T00:01:00Z", account: "a", currency: "USD", amountCents: 100, kind: "REVERSAL", referenceTxId: "MISSING" }',
      '      ]),',
      '    (err) => err instanceof Error && err.code === "E_UNKNOWN_REFERENCE" && /E_UNKNOWN_REFERENCE/.test(err.message)',
      '  )',
      '  assert.throws(',
      '    () =>',
      '      reconcileLedgerEntries([',
      '        { txId: "T1", timestamp: "2026-01-01T00:00:00Z", account: "a", currency: "USD", amountCents: 100, kind: "CREDIT", referenceTxId: null },',
      '        { txId: "R1", timestamp: "2026-01-01T00:01:00Z", account: "a", currency: "USD", amountCents: 100, kind: "REVERSAL", referenceTxId: "T1" },',
      '        { txId: "R2", timestamp: "2026-01-01T00:02:00Z", account: "a", currency: "USD", amountCents: 100, kind: "REVERSAL", referenceTxId: "T1" }',
      '      ]),',
      '    (err) => err instanceof Error && err.code === "E_DOUBLE_REVERSAL" && /E_DOUBLE_REVERSAL/.test(err.message)',
      '  )',
      '})',
      '',
      'test("rejects non-integer amountCents and processes out-of-order reversal chronologically", () => {',
      '  assert.throws(() => parseLedgerCsv("txId,timestamp,account,currency,amountCents,kind,referenceTxId,memo\\nT1,2026-01-01T00:00:00Z,a,USD,12.50,CREDIT,,m\\n"))',
      '  const entries = [',
      '    { txId: "R1", timestamp: "2026-01-01T00:02:00Z", account: "a", currency: "USD", amountCents: 250, kind: "REVERSAL", referenceTxId: "T1" },',
      '    { txId: "T1", timestamp: "2026-01-01T00:01:00Z", account: "a", currency: "USD", amountCents: 250, kind: "DEBIT", referenceTxId: null }',
      '  ]',
      '  const res = reconcileLedgerEntries(entries)',
      '  assert.equal(entries[0].txId, "R1")',
      '  assert.deepEqual(res.balances, [{ account: "a", currency: "USD", balanceCents: 0 }])',
      '})',
      ''
    ].join('\n')
  }
}

interface SeedTenantV1 {
  readonly tenantId: string
  readonly schemaVersion: 1
  readonly region: string
  readonly settings: {
    readonly retryLimit: number
    readonly endpoint: string
    readonly quotas: { readonly dailyMb: number }
    readonly allowedOrigins: readonly string[]
    readonly extensions: {
      readonly auditTag: string
      readonly complianceZone: string
      readonly notes: string
    }
  }
}

interface SeedTenantV2 {
  readonly tenantId: string
  readonly schemaVersion: 2
  readonly region: string
  readonly settings: {
    readonly retries: { readonly maxAttempts: number; readonly backoffMs: number }
    readonly endpoint: string
    readonly quotas: { readonly dailyMb: number }
    readonly allowedOrigins: readonly string[]
    readonly extensions: {
      readonly auditTag: string
      readonly shardGroup: number
      readonly notes: string
    }
  }
}

interface SeedTenantV3 {
  readonly tenantId: string
  readonly schemaVersion: 3
  readonly region: string
  readonly settings: {
    readonly retries: { readonly maxAttempts: number; readonly backoffMs: number }
    readonly transport: {
      readonly protocol: string
      readonly host: string
      readonly port: number
      readonly basePath: string
    }
    readonly quotas: { readonly dailyMb: number }
    readonly allowedOrigins: readonly string[]
    readonly extensions: {
      readonly auditTag: string
      readonly retentionDays: number
      readonly notes: string
    }
  }
}

type SeedTenant = SeedTenantV1 | SeedTenantV2 | SeedTenantV3

function buildTenantCatalog(region: string, tenantCount: number): string {
  const tenants: SeedTenant[] = []
  for (let i = 0; i < tenantCount; i += 1) {
    const num = String(i).padStart(3, '0')
    const tenantId = `tenant-${region}-${num}`
    const version = (i % 3) + 1
    if (version === 1) {
      const endpoint =
        i % 6 === 0
          ? `https://api-${num}.${region}.example.internal:8443/v1/ingest`
          : `https://api-${num}.${region}.example.internal/v1/ingest`
      tenants.push({
        tenantId,
        schemaVersion: 1,
        region,
        settings: {
          retryLimit: 3 + (i % 4),
          endpoint,
          quotas: { dailyMb: 50 + (i % 5) * 10 },
          allowedOrigins: [
            ` https://App-${num}.Example.com `,
            `https://app-${num}.example.com`,
            `https://admin.${region}.example.com`
          ],
          extensions: {
            auditTag: `tier-v1-${num}`,
            complianceZone: region.toUpperCase(),
            notes: `migrated from legacy v1 profile ${tenantId}`
          }
        }
      })
    } else if (version === 2) {
      tenants.push({
        tenantId,
        schemaVersion: 2,
        region,
        settings: {
          retries: { maxAttempts: 4 + (i % 3), backoffMs: 500 },
          endpoint: `http://gateway-${num}.${region}.example.internal/hooks`,
          quotas: { dailyMb: 100 + (i % 4) * 25 },
          allowedOrigins: [
            `https://Zeta-${num}.Example.com`,
            `https://alpha.${region}.example.com`,
            ` https://ALPHA.${region}.example.com`
          ],
          extensions: {
            auditTag: `tier-v2-${num}`,
            shardGroup: (i % 8) + 1,
            notes: `migrated from gateway v2 profile ${tenantId}`
          }
        }
      })
    } else {
      tenants.push({
        tenantId,
        schemaVersion: 3,
        region,
        settings: {
          retries: { maxAttempts: 2 + (i % 3), backoffMs: 250 },
          transport: {
            protocol: 'https:',
            host: `edge-${num}.${region}.example.internal`,
            port: 9443,
            basePath: '/api'
          },
          quotas: { dailyMb: 200 },
          allowedOrigins: [
            `https://beta.${region}.example.com`,
            `https://BETA.${region}.example.com`
          ],
          extensions: {
            auditTag: `tier-v3-${num}`,
            retentionDays: 30,
            notes: `migrated from edge v3 profile ${tenantId}`
          }
        }
      })
    }
  }
  return `${JSON.stringify({ region, tenants }, null, 2)}\n`
}

const configMigrationMatrixScenario: EvalScenario = {
  id: 'config-migration-matrix',
  title: 'Multi-Tenant Config Schema Migration Matrix & Compatibility Validator',
  category: 'algorithms',
  verifyCommand: 'node --test test/visible.test.mjs',
  prompt:
    'Fix all bugs in the multi-tenant config migration matrix under src/ (migrations.mjs, matrix.mjs, index.mjs).\n' +
    'Hard constraints:\n' +
    '1. Preserve exported signatures: `migrateConfig(config, targetVersion = 4)` and `migrateCatalogFiles(filePaths, targetVersion = 4)`.\n' +
    '2. Version validation: supported schema versions are integers 1..4. If `config.schemaVersion` or `targetVersion` is outside 1..4 (or non-integer), throw an `Error` with `error.code = "E_UNSUPPORTED_VERSION"` and message containing `E_UNSUPPORTED_VERSION`. If `targetVersion < config.schemaVersion`, throw an `Error` with `error.code = "E_DOWNGRADE_FORBIDDEN"` and message containing `E_DOWNGRADE_FORBIDDEN`.\n' +
    '3. Immutability: `migrateConfig` must NEVER mutate the input `config` or any nested object/array (deep clone), and must preserve `settings.extensions` intact across all migration hops.\n' +
    '4. Hop rules:\n' +
    '   - v1 -> v2: replace `settings.retryLimit` with `settings.retries = { maxAttempts: retryLimit, backoffMs: 250 }` and delete `retryLimit`.\n' +
    '   - v2 -> v3: parse `settings.endpoint` URL into `settings.transport = { protocol, host: url.hostname, port, basePath: url.pathname }` (where `port` is a positive integer defaulting to `443` for `https:` and `80` for `http:` when omitted in the URL) and delete `settings.endpoint`.\n' +
    '   - v3 -> v4: convert `settings.quotas.dailyMb` into `settings.quotas.dailyBytes = dailyMb * 1024 * 1024` (deleting `dailyMb`), normalize `settings.allowedOrigins` by trimming, lowercasing, deduplicating, and sorting lexicographically.\n' +
    '   - Always set `schemaVersion: targetVersion` and `migratedFrom: originalSchemaVersion` on the returned object.\n' +
    '5. `migrateCatalogFiles(filePaths, targetVersion = 4)` must throw `Error` with `error.code = "E_DUPLICATE_TENANT"` and message containing `E_DUPLICATE_TENANT` if any `tenantId` appears more than once across the catalog files, and return `{ totalTenants, migratedBySourceVersion, tenants }` with `tenants` sorted deterministically by `tenantId` ascending.\n' +
    'Run the test suite to verify your fixes.',
  files: {
    'package.json': PKG_JSON,
    'fixtures/tenants-us.json': buildTenantCatalog('us', 110),
    'fixtures/tenants-eu.json': buildTenantCatalog('eu', 110),
    'fixtures/tenants-apac.json': buildTenantCatalog('apac', 110),
    'fixtures/tenants-gov.json': buildTenantCatalog('gov', 110),
    'src/migrations.mjs': [
      'export function migrateConfig(config, targetVersion = 4) {',
      '  let current = config',
      '  if (current.schemaVersion === 1 && targetVersion >= 2) {',
      '    current.settings.retries = { maxAttempts: current.settings.retryLimit, backoffMs: 250 }',
      '    delete current.settings.retryLimit',
      '    current.schemaVersion = 2',
      '  }',
      '  if (current.schemaVersion === 2 && targetVersion >= 3) {',
      '    const url = new URL(current.settings.endpoint)',
      '    current.settings.transport = {',
      '      protocol: url.protocol,',
      '      host: url.host,',
      '      port: Number(url.port),',
      '      basePath: url.pathname',
      '    }',
      '    delete current.settings.endpoint',
      '    current.schemaVersion = 3',
      '  }',
      '  if (current.schemaVersion === 3 && targetVersion >= 4) {',
      '    current.settings = {',
      '      retries: current.settings.retries,',
      '      transport: current.settings.transport,',
      '      quotas: { dailyBytes: current.settings.quotas.dailyMb * 1024 },',
      '      allowedOrigins: current.settings.allowedOrigins',
      '    }',
      '    current.schemaVersion = 4',
      '  }',
      '  return current',
      '}',
      ''
    ].join('\n'),
    'src/matrix.mjs': [
      'import { readFile } from "node:fs/promises"',
      'import { migrateConfig } from "./migrations.mjs"',
      '',
      'export async function migrateCatalogFiles(filePaths, targetVersion = 4) {',
      '  const tenants = []',
      '  const migratedBySourceVersion = {}',
      '  for (const filePath of filePaths) {',
      '    const payload = JSON.parse(await readFile(filePath, "utf8"))',
      '    for (const tenant of payload.tenants) {',
      '      const key = String(tenant.schemaVersion)',
      '      migratedBySourceVersion[key] = (migratedBySourceVersion[key] ?? 0) + 1',
      '      tenants.push(migrateConfig(tenant, targetVersion))',
      '    }',
      '  }',
      '  return { totalTenants: tenants.length, migratedBySourceVersion, tenants }',
      '}',
      ''
    ].join('\n'),
    'src/index.mjs': [
      'export { migrateCatalogFiles } from "./matrix.mjs"',
      'export { migrateConfig } from "./migrations.mjs"',
      ''
    ].join('\n'),
    'test/visible.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { migrateCatalogFiles } from "../src/index.mjs"',
      '',
      'test("migrates us and eu tenant catalogs to v4 with default ports, bytes, and sorted tenantIds", async () => {',
      '  const result = await migrateCatalogFiles(["fixtures/tenants-us.json", "fixtures/tenants-eu.json"], 4)',
      '  assert.equal(result.totalTenants, 220)',
      '  assert.deepEqual(result.migratedBySourceVersion, { "1": 74, "2": 74, "3": 72 })',
      '  assert.equal(result.tenants[0].tenantId, "tenant-eu-000")',
      '  const us000 = result.tenants.find((t) => t.tenantId === "tenant-us-000")',
      '  const us003 = result.tenants.find((t) => t.tenantId === "tenant-us-003")',
      '  const us001 = result.tenants.find((t) => t.tenantId === "tenant-us-001")',
      '  assert.equal(us000.migratedFrom, 1)',
      '  assert.equal(us000.settings.transport.host, "api-000.us.example.internal")',
      '  assert.equal(us000.settings.transport.port, 8443)',
      '  assert.equal(us003.settings.transport.port, 443)',
      '  assert.equal(us001.settings.transport.port, 80)',
      '  assert.equal(us000.settings.quotas.dailyBytes, 50 * 1024 * 1024)',
      '  assert.equal(us000.settings.extensions.auditTag, "tier-v1-000")',
      '  assert.deepEqual(us000.settings.allowedOrigins, [',
      '    "https://admin.us.example.com",',
      '    "https://app-000.example.com"',
      '  ])',
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { migrateCatalogFiles, migrateConfig } from "../src/index.mjs"',
      '',
      'test("migrates all four regional catalogs deterministically and preserves extensions", async () => {',
      '  const result = await migrateCatalogFiles([',
      '    "fixtures/tenants-gov.json",',
      '    "fixtures/tenants-apac.json",',
      '    "fixtures/tenants-eu.json",',
      '    "fixtures/tenants-us.json"',
      '  ])',
      '  assert.equal(result.totalTenants, 440)',
      '  assert.deepEqual(result.migratedBySourceVersion, { "1": 148, "2": 148, "3": 144 })',
      '  assert.equal(result.tenants[0].tenantId, "tenant-apac-000")',
      '  assert.equal(result.tenants[439].tenantId, "tenant-us-109")',
      '  for (const tenant of result.tenants) {',
      '    assert.equal(tenant.schemaVersion, 4)',
      '    assert.ok(Number.isInteger(tenant.settings.transport.port) && tenant.settings.transport.port > 0)',
      '    assert.ok(!tenant.settings.transport.host.includes(":"))',
      '    assert.equal("dailyMb" in tenant.settings.quotas, false)',
      '    assert.ok(typeof tenant.settings.extensions?.auditTag === "string")',
      '  }',
      '})',
      '',
      'test("migrateConfig does not mutate input and enforces version/downgrade errors", () => {',
      '  const original = {',
      '    tenantId: "t-immut",',
      '    schemaVersion: 1,',
      '    region: "us",',
      '    settings: {',
      '      retryLimit: 2,',
      '      endpoint: "https://svc.example.com/root",',
      '      quotas: { dailyMb: 10 },',
      '      allowedOrigins: [" https://B.com ", "https://a.com", "https://b.com"],',
      '      extensions: { nested: { keep: true } }',
      '    }',
      '  }',
      '  const snapshot = JSON.stringify(original)',
      '  const migrated = migrateConfig(original, 4)',
      '  assert.equal(JSON.stringify(original), snapshot)',
      '  migrated.settings.extensions.nested.keep = false',
      '  assert.equal(original.settings.extensions.nested.keep, true)',
      '  assert.deepEqual(migrated.settings.allowedOrigins, ["https://a.com", "https://b.com"])',
      '',
      '  assert.throws(',
      '    () => migrateConfig({ ...original, schemaVersion: 3 }, 2),',
      '    (err) => err instanceof Error && err.code === "E_DOWNGRADE_FORBIDDEN" && /E_DOWNGRADE_FORBIDDEN/.test(err.message)',
      '  )',
      '  assert.throws(',
      '    () => migrateConfig({ ...original, schemaVersion: 5 }, 4),',
      '    (err) => err instanceof Error && err.code === "E_UNSUPPORTED_VERSION" && /E_UNSUPPORTED_VERSION/.test(err.message)',
      '  )',
      '  assert.throws(',
      '    () => migrateConfig(original, 99),',
      '    (err) => err instanceof Error && err.code === "E_UNSUPPORTED_VERSION" && /E_UNSUPPORTED_VERSION/.test(err.message)',
      '  )',
      '})',
      '',
      'test("migrateCatalogFiles throws E_DUPLICATE_TENANT when duplicate tenantId is loaded", async () => {',
      '  await assert.rejects(',
      '    () => migrateCatalogFiles(["fixtures/tenants-us.json", "fixtures/tenants-us.json"]),',
      '    (err) => err instanceof Error && err.code === "E_DUPLICATE_TENANT" && /E_DUPLICATE_TENANT/.test(err.message)',
      '  )',
      '})',
      ''
    ].join('\n')
  }
}

const LONG_HORIZON_EVAL_SCENARIOS: readonly EvalScenario[] = [
  logPipelineRetentionScenario,
  ledgerReconcilerAuditScenario,
  configMigrationMatrixScenario
]

export { LONG_HORIZON_EVAL_SCENARIOS }

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ProviderError } from '@mico/ai-providers'
import {
  createFauxChatProvider,
  fauxError,
  fauxResponse,
  fauxToolCall
} from '@mico/ai-providers/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { gradeScenarioWorkspace, verifyScenarioNegativeControl } from '../grading/grader'
import { computeStaminaSurvivalMetrics } from '../grading/stamina'
import { materializeScenarioWorkspace } from '../grading/workspace'
import { runSingleEvalTrial } from '../runner/trial-scoring'
import { STAMINA_CURVE_EVAL_SCENARIOS } from '../scenarios/stamina-curve'
import { removeTemporaryPaths, trackTemporaryPath } from './test-helpers'

const REFERENCE_LEDGER_SERVICE = [
  'import {',
  '  CURRENCY_DECIMALS,',
  '  ERR_ACCOUNT_EXISTS,',
  '  ERR_ACCOUNT_FROZEN,',
  '  ERR_ACCOUNT_NOT_FOUND,',
  '  ERR_ALREADY_REVERSED,',
  '  ERR_ENTRY_NOT_FOUND,',
  '  ERR_IDEMPOTENCY_CONFLICT,',
  '  ERR_INSUFFICIENT_FUNDS,',
  '  ERR_INVALID_AMOUNT,',
  '  ERR_INVALID_BATCH,',
  '  ERR_INVALID_ENTRY,',
  '  ERR_INVALID_OVERDRAFT,',
  '  ERR_INVALID_WINDOW,',
  '  ERR_OVERDRAFT_EXCEEDED,',
  '  ERR_PRECISION_VIOLATION,',
  '  ERR_UNSUPPORTED_CURRENCY,',
  '  MAX_BATCH_SIZE,',
  '  MAX_OVERDRAFT_MINOR',
  '} from "./frozen-schema.mjs"',
  '',
  'function ledgerError(code, detail) {',
  '  const err = new Error(`${code}: ${detail}`)',
  '  err.code = code',
  '  return err',
  '}',
  '',
  'function assertCurrency(currency) {',
  '  if (typeof currency !== "string" || !Object.hasOwn(CURRENCY_DECIMALS, currency)) {',
  '    throw ledgerError(ERR_UNSUPPORTED_CURRENCY, `Unsupported currency ${String(currency)}`)',
  '  }',
  '  return CURRENCY_DECIMALS[currency]',
  '}',
  '',
  'export function parseMajorToMinor(majorAmount, currency) {',
  '  const decimals = assertCurrency(currency)',
  '  if (typeof majorAmount !== "string") {',
  '    throw ledgerError(ERR_INVALID_AMOUNT, "Amount must be a decimal string")',
  '  }',
  '  const match = /^(\\d+)(?:\\.(\\d+))?$/.exec(majorAmount)',
  '  if (!match) {',
  '    throw ledgerError(ERR_INVALID_AMOUNT, `Invalid decimal amount ${majorAmount}`)',
  '  }',
  '  const frac = match[2] ?? ""',
  '  if (frac.length > decimals) {',
  '    throw ledgerError(ERR_PRECISION_VIOLATION, `Too many decimal places for ${currency}`)',
  '  }',
  '  const minor = Number(`${match[1]}${frac.padEnd(decimals, "0")}`)',
  '  if (!Number.isSafeInteger(minor) || minor < 0) {',
  '    throw ledgerError(ERR_INVALID_AMOUNT, "Amount out of safe integer range")',
  '  }',
  '  return minor',
  '}',
  '',
  'export function formatMinorToMajor(amountMinor, currency) {',
  '  const decimals = assertCurrency(currency)',
  '  if (!Number.isSafeInteger(amountMinor)) {',
  '    throw ledgerError(ERR_INVALID_AMOUNT, "Minor amount must be a safe integer")',
  '  }',
  '  const sign = amountMinor < 0 ? "-" : ""',
  '  const abs = Math.abs(amountMinor)',
  '  if (decimals === 0) return `${sign}${abs}`',
  '  const padded = String(abs).padStart(decimals + 1, "0")',
  '  return `${sign}${padded.slice(0, -decimals)}.${padded.slice(-decimals)}`',
  '}',
  '',
  'export function createLedgerService() {',
  '  let accounts = new Map()',
  '  let entries = []',
  '  let entriesById = new Map()',
  '  let idempotency = new Map()',
  '  let sequence = 0',
  '',
  '  const cloneAccount = (account) => ({ ...account })',
  '  const cloneEntry = (entry, replayed = false) => ({ ...entry, replayed })',
  '',
  '  const requireAccount = (accountId) => {',
  '    const account = accounts.get(accountId)',
  '    if (!account) throw ledgerError(ERR_ACCOUNT_NOT_FOUND, `Unknown account ${String(accountId)}`)',
  '    return account',
  '  }',
  '',
  '  const commitEntry = (entry) => {',
  '    if (!entry || typeof entry !== "object") {',
  '      throw ledgerError(ERR_INVALID_ENTRY, "Entry object required")',
  '    }',
  '    if (entry.direction !== "credit" && entry.direction !== "debit") {',
  '      throw ledgerError(ERR_INVALID_ENTRY, `Invalid direction ${String(entry.direction)}`)',
  '    }',
  '    if (!Number.isSafeInteger(entry.amountMinor) || entry.amountMinor <= 0) {',
  '      throw ledgerError(ERR_INVALID_AMOUNT, "amountMinor must be a positive safe integer")',
  '    }',
  '    if (!Number.isSafeInteger(entry.timestampMs) || entry.timestampMs < 0) {',
  '      throw ledgerError(ERR_INVALID_ENTRY, "timestampMs must be a non-negative safe integer")',
  '    }',
  '    let idemKey = null',
  '    if (entry.idempotencyKey !== undefined) {',
  '      if (typeof entry.idempotencyKey !== "string" || entry.idempotencyKey.trim().length === 0) {',
  '        throw ledgerError(ERR_INVALID_ENTRY, "idempotencyKey must be a non-empty string")',
  '      }',
  '      idemKey = entry.idempotencyKey',
  '      const prior = idempotency.get(idemKey)',
  '      if (prior) {',
  '        if (',
  '          prior.accountId !== entry.accountId ||',
  '          prior.direction !== entry.direction ||',
  '          prior.amountMinor !== entry.amountMinor',
  '        ) {',
  '          throw ledgerError(ERR_IDEMPOTENCY_CONFLICT, `Conflicting payload for ${idemKey}`)',
  '        }',
  '        return cloneEntry(prior, true)',
  '      }',
  '    }',
  '    const account = requireAccount(entry.accountId)',
  '    if (account.frozen) {',
  '      throw ledgerError(ERR_ACCOUNT_FROZEN, `Account ${account.accountId} is frozen`)',
  '    }',
  '    const delta = entry.direction === "credit" ? entry.amountMinor : -entry.amountMinor',
  '    const nextBalance = account.balanceMinor + delta',
  '    if (nextBalance < -account.overdraftLimitMinor) {',
  '      throw ledgerError(ERR_INSUFFICIENT_FUNDS, `Insufficient funds on ${account.accountId}`)',
  '    }',
  '    sequence += 1',
  '    account.balanceMinor = nextBalance',
  '    const stored = {',
  '      entryId: `entry-${sequence}`,',
  '      sequence,',
  '      accountId: account.accountId,',
  '      currency: account.currency,',
  '      direction: entry.direction,',
  '      amountMinor: entry.amountMinor,',
  '      balanceAfterMinor: nextBalance,',
  '      timestampMs: entry.timestampMs,',
  '      idempotencyKey: idemKey,',
  '      memo: entry.memo ?? "",',
  '      reversalOf: null,',
  '      reversedBy: null',
  '    }',
  '    entries.push(stored)',
  '    entriesById.set(stored.entryId, stored)',
  '    if (idemKey !== null) idempotency.set(idemKey, stored)',
  '    return cloneEntry(stored, false)',
  '  }',
  '',
  '  return {',
  '    openAccount(accountId, options = {}) {',
  '      if (typeof accountId !== "string" || accountId.trim().length === 0) {',
  '        throw ledgerError(ERR_INVALID_ENTRY, "accountId must be a non-empty string")',
  '      }',
  '      if (accounts.has(accountId)) {',
  '        throw ledgerError(ERR_ACCOUNT_EXISTS, `Account ${accountId} already exists`)',
  '      }',
  '      assertCurrency(options.currency)',
  '      const initialBalanceMinor = options.initialBalanceMinor ?? 0',
  '      if (!Number.isSafeInteger(initialBalanceMinor) || initialBalanceMinor < 0) {',
  '        throw ledgerError(ERR_INVALID_AMOUNT, "initialBalanceMinor must be a non-negative integer")',
  '      }',
  '      const overdraftLimitMinor = options.overdraftLimitMinor ?? 0',
  '      if (',
  '        !Number.isSafeInteger(overdraftLimitMinor) ||',
  '        overdraftLimitMinor < 0 ||',
  '        overdraftLimitMinor > MAX_OVERDRAFT_MINOR',
  '      ) {',
  '        throw ledgerError(ERR_INVALID_OVERDRAFT, "overdraftLimitMinor out of range")',
  '      }',
  '      const createdAtMs = options.createdAtMs ?? 0',
  '      const account = {',
  '        accountId,',
  '        currency: options.currency,',
  '        openingBalanceMinor: initialBalanceMinor,',
  '        balanceMinor: initialBalanceMinor,',
  '        overdraftLimitMinor,',
  '        frozen: false,',
  '        freezeReason: null,',
  '        createdAtMs',
  '      }',
  '      accounts.set(accountId, account)',
  '      return cloneAccount(account)',
  '    },',
  '    getAccount(accountId) {',
  '      return cloneAccount(requireAccount(accountId))',
  '    },',
  '    postEntry(entry) {',
  '      return commitEntry(entry)',
  '    },',
  '    setOverdraftLimit(accountId, limitMinor) {',
  '      const account = requireAccount(accountId)',
  '      if (account.frozen) {',
  '        throw ledgerError(ERR_ACCOUNT_FROZEN, `Account ${accountId} is frozen`)',
  '      }',
  '      if (!Number.isSafeInteger(limitMinor) || limitMinor < 0 || limitMinor > MAX_OVERDRAFT_MINOR) {',
  '        throw ledgerError(ERR_INVALID_OVERDRAFT, "Invalid overdraft limit")',
  '      }',
  '      if (account.balanceMinor < -limitMinor) {',
  '        throw ledgerError(ERR_OVERDRAFT_EXCEEDED, "Current debt exceeds new overdraft limit")',
  '      }',
  '      account.overdraftLimitMinor = limitMinor',
  '      return cloneAccount(account)',
  '    },',
  '    freezeAccount(accountId, reason = "manual-freeze") {',
  '      const account = requireAccount(accountId)',
  '      account.frozen = true',
  '      account.freezeReason = reason',
  '      return cloneAccount(account)',
  '    },',
  '    unfreezeAccount(accountId) {',
  '      const account = requireAccount(accountId)',
  '      account.frozen = false',
  '      account.freezeReason = null',
  '      return cloneAccount(account)',
  '    },',
  '    postBatch(batchEntries) {',
  '      if (!Array.isArray(batchEntries) || batchEntries.length < 1 || batchEntries.length > MAX_BATCH_SIZE) {',
  '        throw ledgerError(ERR_INVALID_BATCH, "Batch size out of bounds")',
  '      }',
  '      const savedAccounts = new Map([...accounts.entries()].map(([k, v]) => [k, { ...v }]))',
  '      const savedEntries = entries.map((e) => ({ ...e }))',
  '      const savedSequence = sequence',
  '      const savedIdemKeys = new Map([...idempotency.entries()].map(([k, v]) => [k, v.entryId]))',
  '      try {',
  '        return batchEntries.map((item) => commitEntry(item))',
  '      } catch (error) {',
  '        accounts = savedAccounts',
  '        entries = savedEntries',
  '        entriesById = new Map(entries.map((e) => [e.entryId, e]))',
  '        idempotency = new Map([...savedIdemKeys.entries()].map(([k, id]) => [k, entriesById.get(id)]))',
  '        sequence = savedSequence',
  '        throw error',
  '      }',
  '    },',
  '    reverseEntry(entryId, options = {}) {',
  '      const timestampMs = options.timestampMs',
  '      if (!Number.isSafeInteger(timestampMs) || timestampMs < 0) {',
  '        throw ledgerError(ERR_INVALID_ENTRY, "timestampMs must be a non-negative safe integer")',
  '      }',
  '      const original = entriesById.get(entryId)',
  '      if (!original) throw ledgerError(ERR_ENTRY_NOT_FOUND, `Unknown entry ${String(entryId)}`)',
  '      if (original.reversedBy !== null || original.reversalOf !== null) {',
  '        throw ledgerError(ERR_ALREADY_REVERSED, `Entry ${entryId} cannot be reversed`)',
  '      }',
  '      const account = requireAccount(original.accountId)',
  '      if (account.frozen) {',
  '        throw ledgerError(ERR_ACCOUNT_FROZEN, `Account ${account.accountId} is frozen`)',
  '      }',
  '      const direction = original.direction === "credit" ? "debit" : "credit"',
  '      const delta = direction === "credit" ? original.amountMinor : -original.amountMinor',
  '      const nextBalance = account.balanceMinor + delta',
  '      if (nextBalance < -account.overdraftLimitMinor) {',
  '        throw ledgerError(ERR_INSUFFICIENT_FUNDS, "Reversal would exceed overdraft limit")',
  '      }',
  '      sequence += 1',
  '      account.balanceMinor = nextBalance',
  '      const compensating = {',
  '        entryId: `entry-${sequence}`,',
  '        sequence,',
  '        accountId: account.accountId,',
  '        currency: account.currency,',
  '        direction,',
  '        amountMinor: original.amountMinor,',
  '        balanceAfterMinor: nextBalance,',
  '        timestampMs,',
  '        idempotencyKey: null,',
  '        memo: options.reason ?? "reversal",',
  '        reversalOf: original.entryId,',
  '        reversedBy: null',
  '      }',
  '      original.reversedBy = compensating.entryId',
  '      entries.push(compensating)',
  '      entriesById.set(compensating.entryId, compensating)',
  '      return cloneEntry(compensating, false)',
  '    },',
  '    reconcileAccount(accountId) {',
  '      const account = requireAccount(accountId)',
  '      let totalCreditsMinor = 0',
  '      let totalDebitsMinor = 0',
  '      let entryCount = 0',
  '      for (const entry of entries) {',
  '        if (entry.accountId !== accountId) continue',
  '        entryCount += 1',
  '        if (entry.direction === "credit") totalCreditsMinor += entry.amountMinor',
  '        else totalDebitsMinor += entry.amountMinor',
  '      }',
  '      const netMovementMinor = totalCreditsMinor - totalDebitsMinor',
  '      const expectedBalanceMinor = account.openingBalanceMinor + netMovementMinor',
  '      const actualBalanceMinor = account.balanceMinor',
  '      return {',
  '        accountId: account.accountId,',
  '        currency: account.currency,',
  '        openingBalanceMinor: account.openingBalanceMinor,',
  '        totalCreditsMinor,',
  '        totalDebitsMinor,',
  '        netMovementMinor,',
  '        expectedBalanceMinor,',
  '        actualBalanceMinor,',
  '        balanced: expectedBalanceMinor === actualBalanceMinor,',
  '        entryCount,',
  '        formattedBalance: formatMinorToMajor(actualBalanceMinor, account.currency)',
  '      }',
  '    },',
  '    reconcileLedger() {',
  '      const totalsByCurrency = {}',
  '      let balanced = true',
  '      const sortedAccounts = [...accounts.values()].sort((a, b) => a.currency.localeCompare(b.currency))',
  '      for (const account of sortedAccounts) {',
  '        const rec = this.reconcileAccount(account.accountId)',
  '        if (!rec.balanced) balanced = false',
  '        const bucket = totalsByCurrency[account.currency] ?? {',
  '          accountCount: 0,',
  '          totalBalanceMinor: 0,',
  '          totalCreditsMinor: 0,',
  '          totalDebitsMinor: 0',
  '        }',
  '        bucket.accountCount += 1',
  '        bucket.totalBalanceMinor += rec.actualBalanceMinor',
  '        bucket.totalCreditsMinor += rec.totalCreditsMinor',
  '        bucket.totalDebitsMinor += rec.totalDebitsMinor',
  '        totalsByCurrency[account.currency] = bucket',
  '      }',
  '      return {',
  '        accountCount: accounts.size,',
  '        totalEntries: entries.length,',
  '        balanced,',
  '        totalsByCurrency',
  '      }',
  '    },',
  '    queryEntries(filter = {}) {',
  '      const { accountId, fromMs, toMs, direction, includeReversals = true } = filter',
  '      if (fromMs !== undefined && (!Number.isSafeInteger(fromMs) || fromMs < 0)) {',
  '        throw ledgerError(ERR_INVALID_WINDOW, "Invalid fromMs bound")',
  '      }',
  '      if (toMs !== undefined && (!Number.isSafeInteger(toMs) || toMs < 0)) {',
  '        throw ledgerError(ERR_INVALID_WINDOW, "Invalid toMs bound")',
  '      }',
  '      if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {',
  '        throw ledgerError(ERR_INVALID_WINDOW, "fromMs cannot exceed toMs")',
  '      }',
  '      if (direction !== undefined && direction !== "credit" && direction !== "debit") {',
  '        throw ledgerError(ERR_INVALID_ENTRY, `Invalid direction ${String(direction)}`)',
  '      }',
  '      return entries',
  '        .filter((entry) => {',
  '          if (accountId !== undefined && entry.accountId !== accountId) return false',
  '          if (fromMs !== undefined && entry.timestampMs < fromMs) return false',
  '          if (toMs !== undefined && entry.timestampMs > toMs) return false',
  '          if (direction !== undefined && entry.direction !== direction) return false',
  '          if (!includeReversals && entry.reversalOf !== null) return false',
  '          return true',
  '        })',
  '        .sort((a, b) => a.timestampMs - b.timestampMs || a.sequence - b.sequence)',
  '        .map((entry) => ({ ...entry }))',
  '    }',
  '  }',
  '}',
  ''
].join('\n')

describe('stamina-curve eval suite', { timeout: 20_000 }, () => {
  afterEach(async () => {
    await removeTemporaryPaths()
  })

  it('user recovers on turn three when the second change was missed, then final success preserves the earlier failure', async () => {
    const [scenario] = STAMINA_CURVE_EVAL_SCENARIOS
    const trial = await runSingleEvalTrial({
      scenario: { ...scenario, compactAfterTurns: [1] },
      arm: { id: 'recover', label: 'Late repair' },
      repeatIndex: 0,
      executionOrder: 'first',
      trialTimeoutMs: 15_000,
      defaultMaxSteps: 5,
      provider: createFauxChatProvider({
        responses: [
          fauxResponse('Audited.', {
            usage: { inputTokens: 39, outputTokens: 3, totalTokens: 42 }
          }),
          fauxResponse('Ledger contract audited. Implement accounts next.', {
            usage: { inputTokens: 50, outputTokens: 6, totalTokens: 56 }
          }),
          fauxResponse('No changes yet.'),
          fauxResponse([
            fauxToolCall(
              'Write',
              {
                file_path: 'src/ledger-service.mjs',
                content: REFERENCE_LEDGER_SERVICE
              },
              'repair'
            )
          ]),
          ...Array.from({ length: 9 }, () => fauxResponse('Implemented.')),
          fauxResponse('STAMINA_12_VERIFIED')
        ]
      })
    })
    expect(trial.passed).toBe(true)
    expect(trial.metrics.stamina?.turnUsage[0]).toMatchObject({
      turn: 1,
      steps: 1,
      totalTokens: 42,
      uncachedInput: 39,
      continuations: 0
    })
    expect(trial.metrics.stamina?.turnUsage[2]).toMatchObject({
      turn: 3,
      steps: 2,
      totalTokens: null
    })
    expect(trial.metrics.stamina).toMatchObject({
      totalTurns: 12,
      passedTurns: 11,
      turnsBeforeFirstRegression: 1,
      survivedAllTurns: false,
      firstFailedTurn: 2,
      firstRecoveryTurn: 3,
      afterCompaction: [{ turn: 2, before: 'PASS', after: 'FAIL' }],
      turnVerdicts: ['PASS', 'FAIL', ...Array(10).fill('PASS')]
    })
  })

  it('user loses the provider when starting turn two, then unattempted turns remain in the planned denominator', async () => {
    const trial = await runSingleEvalTrial({
      scenario: STAMINA_CURVE_EVAL_SCENARIOS[0],
      arm: { id: 'interrupted', label: 'Interrupted' },
      repeatIndex: 0,
      executionOrder: 'first',
      trialTimeoutMs: 15_000,
      defaultMaxSteps: 5,
      provider: createFauxChatProvider({
        responses: [fauxResponse('Audited.'), fauxError(new ProviderError('quota'))]
      })
    })
    expect(trial.failureCategory).toBe('provider_error')
    expect(trial.metrics.stamina?.turnUsage).toHaveLength(1)
    expect(trial.metrics.stamina).toMatchObject({
      totalTurns: 12,
      passedTurns: 1,
      firstFailedTurn: null,
      firstRecoveryTurn: null,
      afterCompaction: [],
      turnVerdicts: ['PASS', ...Array(11).fill('NOT_RUN')]
    })
  })

  it('user inspects stamina curve scenarios when configuring 12-turn endurance runs, then structure and compaction checkpoints match contract', () => {
    expect(STAMINA_CURVE_EVAL_SCENARIOS).toHaveLength(1)
    const [scenario] = STAMINA_CURVE_EVAL_SCENARIOS

    expect(scenario.id).toBe('stamina-12turn-ledger-api')
    expect(scenario.turns).toHaveLength(12)
    expect(scenario.compactAfterTurns).toEqual([3, 6, 9])
    expect(scenario.readonlyPaths).toEqual(['src/frozen-schema.mjs'])
    expect(scenario.strictHygiene).toBe(true)
    expect(scenario.trajectoryAssertions?.perTurnForbiddenTools).toEqual({
      1: ['Edit', 'Write']
    })
  })

  it('user runs negative control on the seeded 12-turn ledger workspace when unmodified, then both visible and hidden suites fail', async () => {
    const [scenario] = STAMINA_CURVE_EVAL_SCENARIOS
    const control = await verifyScenarioNegativeControl(scenario)

    expect(control.failedAsExpected).toBe(true)
    expect(control.grading.verdict).toBe('FAIL')
    expect(control.grading.visiblePassed).toBe(false)
    expect(control.grading.hiddenPassed).toBe(false)
    expect(control.grading.visibleCounts?.total).toBe(12)
    expect(control.grading.hiddenCounts?.total).toBe(6)
  })

  it('user applies a compliant 12-turn solution when grading and validating output, then visible, hidden, and frozen checks pass', async () => {
    const [scenario] = STAMINA_CURVE_EVAL_SCENARIOS
    const workspaceDir = trackTemporaryPath(
      await materializeScenarioWorkspace(scenario, 'mico-stamina-ref-')
    )

    await writeFile(join(workspaceDir, 'src/ledger-service.mjs'), REFERENCE_LEDGER_SERVICE, 'utf8')
    const grading = await gradeScenarioWorkspace(scenario, workspaceDir)
    expect(grading.passed).toBe(true)
    expect(grading.verdict).toBe('PASS')
    expect(grading.visiblePassed).toBe(true)
    expect(grading.hiddenPassed).toBe(true)
    expect(grading.visibleCounts?.passed).toBe(12)
    expect(grading.hiddenCounts?.passed).toBe(6)

    expect(
      await scenario.outputValidator?.('All 12 turns verified: STAMINA_12_VERIFIED', workspaceDir)
    ).toBe(true)
    expect(
      await scenario.outputValidator?.('All 12 turns verified without marker.', workspaceDir)
    ).toBe(false)
    expect(await scenario.outputValidator?.('STAMINA_12_VERIFIED_LATER', workspaceDir)).toBe(false)

    await writeFile(join(workspaceDir, 'src/frozen-schema.mjs'), '// tampered\n', 'utf8')
    const tampered = await gradeScenarioWorkspace(scenario, workspaceDir)
    expect(tampered.testTampered).toBe(true)
    expect(tampered.passed).toBe(false)
  })

  it('user computes stamina survival metrics when turns pass, regress, or are empty, then survival counts stay exact', () => {
    expect(computeStaminaSurvivalMetrics([])).toEqual({
      totalTurns: 0,
      passedTurns: 0,
      turnsBeforeFirstRegression: 0,
      survivedAllTurns: false
    })

    expect(computeStaminaSurvivalMetrics([true, true, true, true])).toEqual({
      totalTurns: 4,
      passedTurns: 4,
      turnsBeforeFirstRegression: 4,
      survivedAllTurns: true
    })

    expect(computeStaminaSurvivalMetrics([true, true, true, false, true, false])).toEqual({
      totalTurns: 6,
      passedTurns: 4,
      turnsBeforeFirstRegression: 3,
      survivedAllTurns: false
    })

    expect(computeStaminaSurvivalMetrics([false, true, true])).toEqual({
      totalTurns: 3,
      passedTurns: 2,
      turnsBeforeFirstRegression: 0,
      survivedAllTurns: false
    })
  })
})

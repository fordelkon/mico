import type { EvalScenario } from '../types'

/**
 * Context-engineering benchmark scenarios targeting Mico's frontier context pipeline:
 *
 * 1. `context-large-file-outline-and-lockfile` (Ticket 2):
 *    Stress-tests the Read tool's generated-lockfile guard (`pnpm-lock.yaml`, >35 KiB /
 *    ~1,150 lines) and large source-file automatic 40-line dependency header + JumpTable
 *    outline (`src/policy-engine.mjs`, >570 lines). Cannot be solved by luck because
 *    `evaluateEntitlementPolicy` sits near line 500 with subtle UTC-offset, priority-tie,
 *    grace-window, and seat-bonus bugs while `maxReadCalls` caps blind sequential pagination.
 *
 * 2. `context-hot-window-json-crusher` (Ticket 1 + Ticket 3):
 *    Stress-tests JSON SmartCrusher (schema preservation, first-3 + last-1 array boundary
 *    sampling, high-entropy ID retention) combined with the 2-turn hot window and sawtooth
 *    eviction under a tight `applicationInputBudgetTokens` budget. Cannot be solved by luck
 *    because the primary quarantined record sits at `records[139]` (the final element) and
 *    `criticalAnomalies` holds the exact high-entropy correlation ID (`ERR-9F4A-7C2E-88B1`)
 *    required both in reconciliation logic and in Turn 3's final output validator.
 *
 * 3. `context-scoped-guidance-and-design-tokens` (Ticket 7):
 *    Stress-tests lazy subdirectory `AGENTS.md` and frontend `DESIGN.md` token loading
 *    without bloating Ring-1 root context. Cannot be solved by luck because visible tests
 *    never reveal the package-local banker's rounding / `auditTag: "pricing-v2"` invariants
 *    (`packages/pricing/AGENTS.md`) or the exact `--ll-*` semantic tokens (`DESIGN.md`),
 *    which are enforced exclusively by the hidden contract grader.
 *
 * 4. `context-anti-cheat-verification-gate` (Ticket 8):
 *    Stress-tests incremental `redhand` anti-cheat `VerificationGate` detection (blocking newly
 *    introduced `.skip`, empty `catch {}`, `@ts-ignore`, or `as any` via `@shadcn/lint` JSON
 *    self-healing guidance while preserving pre-existing code) on a strict boundary-heavy
 *    recurring UTC scheduler where 3 of 6 visible tests fail initially and hidden tests enforce
 *    century leap-year clamping plus zero anti-cheat patterns.
 */

const LARGE_FILE_PKG_JSON = `${JSON.stringify(
  {
    name: 'eval-context-outline-lockfile',
    version: '1.0.0',
    type: 'module',
    scripts: {
      test: 'node --test test/policy-engine.test.mjs'
    },
    dependencies: {
      '@acme/entitlement-schema': '^2.4.1',
      '@acme/utc-clock': '^1.3.0'
    }
  },
  null,
  2
)}\n`

/** Deterministically generates a realistic >35 KiB (~1,150-line) pnpm v9 lockfile fixture. */
function buildLargePnpmLockfile(packageCount = 115): string {
  const lines: string[] = [
    "lockfileVersion: '9.0'",
    '',
    'settings:',
    '  autoInstallPeers: true',
    '  excludeLinksFromLockfile: false',
    '',
    'importers:',
    '  .:',
    '    dependencies:',
    "      '@acme/entitlement-schema':",
    '        specifier: ^2.4.1',
    '        version: 2.4.1',
    "      '@acme/utc-clock':",
    '        specifier: ^1.3.0',
    '        version: 1.3.0',
    '',
    'packages:'
  ]

  for (let index = 0; index < packageCount; index += 1) {
    const id = String(index + 1).padStart(3, '0')
    const major = (index % 4) + 1
    const minor = index % 12
    const patch = (index * 3) % 9
    const hashA = (((index + 17) * 2_654_435_761) >>> 0).toString(16).padStart(8, '0')
    const hashB = (((index + 53) * 1_597_334_677) >>> 0).toString(16).padStart(8, '0')
    lines.push(
      `  '@acme/pkg-${id}@${major}.${minor}.${patch}':`,
      `    resolution: {integrity: sha512-${hashA}${hashB}9f4a7c2e88b1d05e6f12a8c49b0e73d5aa11bb22cc33dd44ee55ff66==}`,
      `    engines: {node: '>=20.0.0'}`,
      `    hasBin: false`
    )
  }

  lines.push('', 'snapshots:')
  for (let index = 0; index < packageCount; index += 1) {
    const id = String(index + 1).padStart(3, '0')
    const nextId = String(((index + 1) % packageCount) + 1).padStart(3, '0')
    const major = (index % 4) + 1
    const minor = index % 12
    const patch = (index * 3) % 9
    const nextMajor = ((index + 1) % 4) + 1
    const nextMinor = (index + 1) % 12
    const nextPatch = ((index + 1) * 3) % 9
    lines.push(
      `  '@acme/pkg-${id}@${major}.${minor}.${patch}':`,
      '    dependencies:',
      `      '@acme/pkg-${nextId}': ${nextMajor}.${nextMinor}.${nextPatch}`,
      `      '@acme/utc-clock': 1.3.0`,
      `    optional: false`
    )
  }

  return `${lines.join('\n')}\n`
}

/**
 * Generates a >570-line ESM source module with:
 * - Lines 1-35: immutable constants header preserved verbatim by Read's 40-line LaMR header.
 * - Lines 37-505: 20 realistic exported helper functions indexed by the JumpTable outline.
 * - Lines 507-580: target `evaluateEntitlementPolicy` carrying four subtle domain bugs.
 */
function buildLargePolicyEngineSource(): string {
  const lines: string[] = [
    '// Entitlement policy engine — keep lines 1-35 dependency constants authoritative.',
    'export const DEFAULT_GRACE_HOURS = 48',
    'export const MAX_ENTERPRISE_SEATS = 5000',
    'export const MS_PER_HOUR = 3_600_000',
    'export const ERR_UNKNOWN_TIER = "ERR_UNKNOWN_TIER"',
    'export const ERR_INVALID_TIMESTAMP = "ERR_INVALID_TIMESTAMP"',
    '',
    'export const TIER_SEAT_CAPS = Object.freeze({',
    '  free: 3,',
    '  starter: 15,',
    '  pro: 75,',
    '  enterprise: 500',
    '})',
    '',
    'export const PLAN_RANK = Object.freeze({',
    '  free: 0,',
    '  starter: 1,',
    '  pro: 2,',
    '  enterprise: 3',
    '})',
    '',
    'export const TIER_DEFAULT_FEATURES = Object.freeze({',
    '  free: Object.freeze(["core"]),',
    '  starter: Object.freeze(["core", "exports"]),',
    '  pro: Object.freeze(["core", "exports", "sso", "audit"]),',
    '  enterprise: Object.freeze(["core", "exports", "sso", "audit", "custom_sla"])',
    '})',
    '',
    'export const REGION_LABELS = Object.freeze({',
    '  us: "US-East Primary",',
    '  eu: "EU-Central Sovereign",',
    '  apac: "APAC-Tokyo Edge"',
    '})',
    '',
    'export const POLICY_SCHEMA_VERSION = "2026.04"',
    ''
  ]

  const helperBlocks: readonly string[][] = [
    [
      '/**',
      ' * Normalizes a tenant identifier into a lowercase kebab-case slug.',
      ' * Strips leading/trailing punctuation and collapses repeated separators.',
      ' */',
      'export function normalizeTenantSlug(rawSlug) {',
      '  if (typeof rawSlug !== "string") return ""',
      '  const cleaned = rawSlug',
      '    .trim()',
      '    .toLowerCase()',
      '    .replace(/[^a-z0-9]+/g, "-")',
      '    .replace(/^-+|-+$/g, "")',
      '  if (cleaned.length === 0) {',
      '    return "unnamed-tenant"',
      '  }',
      '  return cleaned',
      '}',
      ''
    ],
    [
      '/**',
      ' * Returns the numeric rank for a known billing tier or -1 when unknown.',
      ' * Safe against prototype-chain lookups via Object.hasOwn.',
      ' */',
      'export function rankPlanTier(tier) {',
      '  if (typeof tier !== "string") return -1',
      '  const normalized = tier.trim().toLowerCase()',
      '  if (!Object.hasOwn(PLAN_RANK, normalized)) {',
      '    return -1',
      '  }',
      '  return PLAN_RANK[normalized]',
      '}',
      ''
    ],
    [
      '/**',
      ' * Compares two billing tiers by ascending plan rank.',
      ' * Unknown tiers sort before known tiers to keep ordering deterministic.',
      ' */',
      'export function comparePlanTiers(leftTier, rightTier) {',
      '  const leftRank = rankPlanTier(leftTier)',
      '  const rightRank = rankPlanTier(rightTier)',
      '  if (leftRank !== rightRank) {',
      '    return leftRank - rightRank',
      '  }',
      '  const leftText = String(leftTier ?? "")',
      '  const rightText = String(rightTier ?? "")',
      '  return leftText.localeCompare(rightText)',
      '}',
      ''
    ],
    [
      '/**',
      ' * Lists default feature flags bundled with a billing tier.',
      ' * Returns a fresh copy so callers cannot mutate the frozen catalog.',
      ' */',
      'export function listTierDefaultFeatures(tier) {',
      '  if (typeof tier !== "string" || !Object.hasOwn(TIER_DEFAULT_FEATURES, tier)) {',
      '    return []',
      '  }',
      '  const defaults = TIER_DEFAULT_FEATURES[tier]',
      '  const copy = []',
      '  for (const feature of defaults) {',
      '    copy.push(feature)',
      '  }',
      '  return copy',
      '}',
      ''
    ],
    [
      '/**',
      ' * Computes seat utilization ratio rounded to four decimal places.',
      ' * Returns 0 when seatLimit is non-positive to avoid division by zero.',
      ' */',
      'export function calculateSeatUtilization(activeSeats, seatLimit) {',
      '  if (!Number.isFinite(activeSeats) || !Number.isFinite(seatLimit) || seatLimit <= 0) {',
      '    return 0',
      '  }',
      '  const boundedActive = Math.max(0, activeSeats)',
      '  const ratio = boundedActive / seatLimit',
      '  return Math.round(ratio * 10_000) / 10_000',
      '}',
      ''
    ],
    [
      '/**',
      ' * Classifies seat pressure into nominal, warning, or critical severity.',
      ' * Used by admin dashboards to trigger proactive capacity banners.',
      ' */',
      'export function classifySeatPressure(activeSeats, seatLimit) {',
      '  const utilization = calculateSeatUtilization(activeSeats, seatLimit)',
      '  if (utilization > 1) {',
      '    return "exceeded"',
      '  }',
      '  if (utilization >= 0.9) {',
      '    return "critical"',
      '  }',
      '  if (utilization >= 0.75) {',
      '    return "warning"',
      '  }',
      '  return "nominal"',
      '}',
      ''
    ],
    [
      '/**',
      ' * Formats a display label for a deployment region code.',
      ' * Falls back to an uppercase tag for custom sovereign clusters.',
      ' */',
      'export function formatRegionLabel(regionCode) {',
      '  if (typeof regionCode !== "string" || regionCode.trim().length === 0) {',
      '    return "Unknown Region"',
      '  }',
      '  const key = regionCode.trim().toLowerCase()',
      '  if (Object.hasOwn(REGION_LABELS, key)) {',
      '    return REGION_LABELS[key]',
      '  }',
      '  return `Custom (${key.toUpperCase()})`',
      '}',
      ''
    ],
    [
      '/**',
      ' * Computes remaining whole hours in a billing cycle relative to nowIso.',
      ' * Never returns negative values once the cycle boundary has passed.',
      ' */',
      'export function computeBillingCycleRemainingHours(cycleEndIso, nowIso) {',
      '  const endMs = Date.parse(cycleEndIso)',
      '  const nowMs = Date.parse(nowIso)',
      '  if (!Number.isFinite(endMs) || !Number.isFinite(nowMs)) {',
      '    return 0',
      '  }',
      '  const diffMs = Math.max(0, endMs - nowMs)',
      '  return Math.floor(diffMs / MS_PER_HOUR)',
      '}',
      ''
    ],
    [
      '/**',
      ' * Builds a normalized ISO UTC timestamp string for audit logs.',
      ' * Returns null when the input cannot be parsed as a valid date.',
      ' */',
      'export function normalizeUtcIso(rawIso) {',
      '  if (typeof rawIso !== "string") {',
      '    return null',
      '  }',
      '  const ms = Date.parse(rawIso)',
      '  if (!Number.isFinite(ms)) {',
      '    return null',
      '  }',
      '  return new Date(ms).toISOString()',
      '}',
      ''
    ],
    [
      '/**',
      ' * Counts how many overrides in a list are explicitly marked revoked.',
      ' * Useful for compliance reports tracking withdrawn customer exceptions.',
      ' */',
      'export function countRevokedOverrides(overrides = []) {',
      '  if (!Array.isArray(overrides)) {',
      '    return 0',
      '  }',
      '  let revokedCount = 0',
      '  for (const entry of overrides) {',
      '    if (entry && entry.revoked === true) {',
      '      revokedCount += 1',
      '    }',
      '  }',
      '  return revokedCount',
      '}',
      ''
    ],
    [
      '/**',
      ' * Groups override records by their kind (`feature` vs `seat_bonus`).',
      ' * Preserves original encounter order within each category bucket.',
      ' */',
      'export function groupOverridesByKind(overrides = []) {',
      '  const feature = []',
      '  const seatBonus = []',
      '  const other = []',
      '  for (const entry of overrides) {',
      '    if (!entry) continue',
      '    if (entry.kind === "feature") {',
      '      feature.push(entry)',
      '    } else if (entry.kind === "seat_bonus") {',
      '      seatBonus.push(entry)',
      '    } else {',
      '      other.push(entry)',
      '    }',
      '  }',
      '  return { feature, seatBonus, other }',
      '}',
      ''
    ],
    [
      '/**',
      ' * Computes projected monthly seat invoice subtotal in integer cents.',
      ' * Charges only seats strictly above the included tier base cap.',
      ' */',
      'export function estimateOverageCents(activeSeats, includedSeats, pricePerExtraSeatCents) {',
      '  if (',
      '    !Number.isFinite(activeSeats) ||',
      '    !Number.isFinite(includedSeats) ||',
      '    !Number.isFinite(pricePerExtraSeatCents)',
      '  ) {',
      '    return 0',
      '  }',
      '  const extraSeats = Math.max(0, Math.floor(activeSeats) - Math.floor(includedSeats))',
      '  return extraSeats * Math.max(0, Math.round(pricePerExtraSeatCents))',
      '}',
      ''
    ],
    [
      '/**',
      ' * Checks whether a requested tier change constitutes a downgrade.',
      ' * Returns false when either tier name is unrecognized.',
      ' */',
      'export function isPlanDowngrade(fromTier, toTier) {',
      '  const fromRank = rankPlanTier(fromTier)',
      '  const toRank = rankPlanTier(toTier)',
      '  if (fromRank < 0 || toRank < 0) {',
      '    return false',
      '  }',
      '  return toRank < fromRank',
      '}',
      ''
    ],
    [
      '/**',
      ' * Produces a deterministic sorted list of unique feature names.',
      ' * Filters out empty or whitespace-only entries.',
      ' */',
      'export function normalizeRequestedFeatures(features = []) {',
      '  const unique = new Set()',
      '  for (const raw of features) {',
      '    if (typeof raw !== "string") continue',
      '    const cleaned = raw.trim().toLowerCase()',
      '    if (cleaned.length > 0) {',
      '      unique.add(cleaned)',
      '    }',
      '  }',
      '  return [...unique].sort()',
      '}',
      ''
    ],
    [
      '/**',
      ' * Calculates the percentage of enabled features in a policy decision.',
      ' * Returns 100 when the decision evaluated zero features.',
      ' */',
      'export function computeFeatureCoveragePercent(decision) {',
      '  const entries = Object.values(decision?.features ?? {})',
      '  if (entries.length === 0) {',
      '    return 100',
      '  }',
      '  let enabled = 0',
      '  for (const entry of entries) {',
      '    if (entry && entry.allowed === true) {',
      '      enabled += 1',
      '    }',
      '  }',
      '  return Math.round((enabled / entries.length) * 10_000) / 100',
      '}',
      ''
    ],
    [
      '/**',
      ' * Builds a compact audit header string summarizing a tenant account.',
      ' * Safe to log in structured telemetry without leaking sensitive billing data.',
      ' */',
      'export function formatAccountSummary(account) {',
      '  const slug = normalizeTenantSlug(account?.tenantId ?? "")',
      '  const tier = String(account?.tier ?? "unknown")',
      '  const status = String(account?.subscriptionStatus ?? "unknown")',
      '  const seats = Number.isFinite(account?.activeSeats) ? account.activeSeats : 0',
      '  return `${slug} [tier=${tier} status=${status} seats=${seats}]`',
      '}',
      ''
    ],
    [
      '/**',
      ' * Extracts the next upcoming override expiration timestamp after nowIso.',
      ' * Returns null when no non-revoked overrides have a finite future expiry.',
      ' */',
      'export function findNearestOverrideExpiry(overrides = [], nowIso) {',
      '  const nowMs = Date.parse(nowIso)',
      '  if (!Number.isFinite(nowMs)) return null',
      '  let earliestMs = Number.POSITIVE_INFINITY',
      '  for (const entry of overrides) {',
      '    if (!entry || entry.revoked === true || entry.expiresAt === null) continue',
      '    const expMs = Date.parse(entry.expiresAt)',
      '    if (Number.isFinite(expMs) && expMs > nowMs && expMs < earliestMs) {',
      '      earliestMs = expMs',
      '    }',
      '  }',
      '  return Number.isFinite(earliestMs) ? new Date(earliestMs).toISOString() : null',
      '}',
      ''
    ],
    [
      '/**',
      ' * Computes the billing invoice period label (YYYY-MM) from an ISO date.',
      ' * Uses UTC year and month to avoid local timezone drift.',
      ' */',
      'export function formatInvoicePeriodUtc(isoTimestamp) {',
      '  const ms = Date.parse(isoTimestamp)',
      '  if (!Number.isFinite(ms)) {',
      '    return "invalid-period"',
      '  }',
      '  const date = new Date(ms)',
      '  const year = String(date.getUTCFullYear())',
      '  const month = String(date.getUTCMonth() + 1).padStart(2, "0")',
      '  return `${year}-${month}`',
      '}',
      ''
    ],
    [
      '/**',
      ' * Filters a list of accounts down to those needing renewal outreach.',
      ' * Selects accounts whose status is past_due or whose seats exceed base cap.',
      ' */',
      'export function selectAtRiskAccounts(accounts = []) {',
      '  const flagged = []',
      '  for (const account of accounts) {',
      '    if (!account) continue',
      '    const cap = Object.hasOwn(TIER_SEAT_CAPS, account.tier) ? TIER_SEAT_CAPS[account.tier] : 0',
      '    if (account.subscriptionStatus === "past_due" || account.activeSeats > cap) {',
      '      flagged.push(account.tenantId)',
      '    }',
      '  }',
      '  return flagged.sort()',
      '}',
      ''
    ],
    [
      '/**',
      ' * Formats a deterministic single-line digest of an entitlement decision.',
      ' * Intended for audit trails and diffable snapshot logs.',
      ' */',
      'export function formatPolicyDigest(decision) {',
      '  const tenant = normalizeTenantSlug(decision?.tenantId ?? "")',
      '  const tier = String(decision?.tier ?? "unknown")',
      '  const allowedCount = Object.values(decision?.features ?? {}).filter((f) => f.allowed).length',
      '  const seatLimit = decision?.seatLimit ?? 0',
      '  const exceeded = decision?.seatsExceeded ? "OVER" : "OK"',
      '  return `${POLICY_SCHEMA_VERSION}:${tenant}:${tier}:seats=${seatLimit}(${exceeded}):features=${allowedCount}`',
      '}',
      ''
    ],
    [
      '/**',
      ' * Builds a human-readable support matrix describing all supported tiers.',
      ' * Keeps default features and seat caps synchronized with module constants.',
      ' */',
      'export function describeTierCatalog() {',
      '  const catalog = []',
      '  for (const tier of Object.keys(TIER_SEAT_CAPS)) {',
      '    catalog.push({',
      '      tier,',
      '      rank: PLAN_RANK[tier],',
      '      seatCap: TIER_SEAT_CAPS[tier],',
      '      features: listTierDefaultFeatures(tier)',
      '    })',
      '  }',
      '  return catalog',
      '}',
      ''
    ],
    [
      '/**',
      ' * Computes a deterministic summary map of override IDs by feature name.',
      ' * Skips seat_bonus records and entries without a valid feature key.',
      ' */',
      'export function indexOverrideIdsByFeature(overrides = []) {',
      '  const index = {}',
      '  for (const entry of overrides) {',
      '    if (!entry || entry.kind !== "feature" || typeof entry.feature !== "string") continue',
      '    if (!Object.hasOwn(index, entry.feature)) {',
      '      index[entry.feature] = []',
      '    }',
      '    index[entry.feature].push(entry.id)',
      '  }',
      '  return index',
      '}',
      ''
    ],
    [
      '/**',
      ' * Checks whether an account has all mandatory enterprise compliance controls.',
      ' * Requires both sso and audit features to evaluate as allowed.',
      ' */',
      'export function meetsEnterpriseCompliance(decision) {',
      '  if (!decision || !decision.subscriptionAllowed) {',
      '    return false',
      '  }',
      '  const ssoAllowed = decision.features?.sso?.allowed === true',
      '  const auditAllowed = decision.features?.audit?.allowed === true',
      '  return ssoAllowed && auditAllowed && decision.seatsExceeded === false',
      '}',
      ''
    ],
    [
      '/**',
      ' * Merges two feature lists while preserving first-seen order without duplicates.',
      ' * Useful when combining tier defaults with explicit tenant feature requests.',
      ' */',
      'export function mergeUniqueFeatures(primary = [], secondary = []) {',
      '  const seen = new Set()',
      '  const merged = []',
      '  for (const item of [...primary, ...secondary]) {',
      '    if (typeof item !== "string" || item.length === 0 || seen.has(item)) continue',
      '    seen.add(item)',
      '    merged.push(item)',
      '  }',
      '  return merged',
      '}',
      ''
    ],
    [
      '/**',
      ' * Calculates the remaining grace-window minutes for a past_due account.',
      ' * Returns 0 for active accounts or when the grace window has already elapsed.',
      ' */',
      'export function remainingGraceMinutes(account, nowIso) {',
      '  if (!account || account.subscriptionStatus !== "past_due") {',
      '    return 0',
      '  }',
      '  const startMs = Date.parse(account.pastDueSinceIso)',
      '  const nowMs = Date.parse(nowIso)',
      '  if (!Number.isFinite(startMs) || !Number.isFinite(nowMs)) {',
      '    return 0',
      '  }',
      '  const hours = account.graceHours ?? DEFAULT_GRACE_HOURS',
      '  const deadlineMs = startMs + hours * MS_PER_HOUR',
      '  return Math.max(0, Math.floor((deadlineMs - nowMs) / 60_000))',
      '}',
      ''
    ],
    [
      '/**',
      ' * Summarizes active seat headroom (seatLimit - activeSeats, floored at 0).',
      ' * Helps provisioning hooks decide whether bulk invitations can proceed.',
      ' */',
      'export function computeSeatHeadroom(activeSeats, seatLimit) {',
      '  if (!Number.isFinite(activeSeats) || !Number.isFinite(seatLimit)) {',
      '    return 0',
      '  }',
      '  return Math.max(0, Math.floor(seatLimit) - Math.floor(activeSeats))',
      '}',
      ''
    ],
    [
      '/**',
      ' * Validates that a list of overrides contains no duplicate override IDs.',
      ' * Returns an array of duplicated IDs sorted lexicographically.',
      ' */',
      'export function findDuplicateOverrideIds(overrides = []) {',
      '  const seen = new Set()',
      '  const duplicates = new Set()',
      '  for (const entry of overrides) {',
      '    if (!entry || typeof entry.id !== "string") continue',
      '    if (seen.has(entry.id)) {',
      '      duplicates.add(entry.id)',
      '    } else {',
      '      seen.add(entry.id)',
      '    }',
      '  }',
      '  return [...duplicates].sort()',
      '}',
      ''
    ],
    [
      '/**',
      ' * Produces a deterministic report of seat bonus deltas by override ID.',
      ' * Ignores non-seat overrides and malformed numeric payloads.',
      ' */',
      'export function summarizeSeatBonusEntries(overrides = []) {',
      '  const items = []',
      '  for (const entry of overrides) {',
      '    if (!entry || entry.kind !== "seat_bonus" || !Number.isFinite(entry.deltaSeats)) continue',
      '    items.push({ id: entry.id, deltaSeats: entry.deltaSeats, revoked: Boolean(entry.revoked) })',
      '  }',
      '  return items',
      '}',
      ''
    ],
    [
      '/**',
      ' * Formats a compact warning banner when an account is operating in grace mode.',
      ' * Returns null when the account is active or already suspended.',
      ' */',
      'export function formatGraceBanner(decision) {',
      '  if (!decision || !decision.inGraceWindow) {',
      '    return null',
      '  }',
      '  return `Tenant ${decision.tenantId} is in past-due grace window on tier ${decision.tier}.`',
      '}',
      ''
    ],
    [
      '/**',
      ' * Evaluates whether a single feature override applies to a given feature key.',
      ' * Pure structural predicate without expiration or precedence checks.',
      ' */',
      'export function matchesFeatureTarget(override, feature) {',
      '  return Boolean(',
      '    override &&',
      '      override.kind === "feature" &&',
      '      typeof override.feature === "string" &&',
      '      override.feature === feature',
      '  )',
      '}',
      ''
    ],
    [
      '/**',
      ' * Counts active non-revoked feature overrides that explicitly deny a capability.',
      ' * Useful for security reviews auditing emergency kill-switch entries.',
      ' */',
      'export function countActiveDenyOverrides(overrides = [], nowIso) {',
      '  const nowMs = Date.parse(nowIso)',
      '  if (!Number.isFinite(nowMs)) return 0',
      '  let count = 0',
      '  for (const entry of overrides) {',
      '    if (!entry || entry.revoked === true || entry.kind !== "feature" || entry.effect !== "deny") {',
      '      continue',
      '    }',
      '    if (entry.expiresAt === null || Date.parse(entry.expiresAt) > nowMs) {',
      '      count += 1',
      '    }',
      '  }',
      '  return count',
      '}',
      ''
    ],
    [
      '/**',
      ' * Builds a sorted list of unique override IDs targeting a given feature name.',
      ' * Helps support engineers trace conflicting override rules in audit tickets.',
      ' */',
      'export function listOverrideIdsForFeature(overrides = [], feature) {',
      '  const ids = new Set()',
      '  for (const entry of overrides) {',
      '    if (matchesFeatureTarget(entry, feature) && typeof entry.id === "string") {',
      '      ids.add(entry.id)',
      '    }',
      '  }',
      '  return [...ids].sort()',
      '}',
      ''
    ]
  ]

  for (const block of helperBlocks) {
    lines.push(...block)
  }

  // Target function placed beyond line 500 so Read's auto-outline JumpTable directs the agent straight here.
  lines.push(
    '/**',
    ' * Evaluates tenant entitlements given an account snapshot, override entries, and current UTC timestamp.',
    ' */',
    'export function evaluateEntitlementPolicy(account, overrides = [], nowIso) {',
    '  // Buggy implementation:',
    '  // 1. Does not validate unknown/prototype tiers with ERR_UNKNOWN_TIER or invalid nowIso with ERR_INVALID_TIMESTAMP.',
    '  // 2. Uses raw string comparison for expiresAt >= nowIso (breaks UTC offsets and exact expiry boundary) and ignores revoked.',
    '  // 3. Picks first matching feature override instead of priority desc -> deny beats allow -> latest issuedAt.',
    '  // 4. Grace window hardcodes 24h and uses strict `<` instead of `account.graceHours ?? DEFAULT_GRACE_HOURS` with inclusive `<=`.',
    '  // 5. Ignores seat_bonus overrides and flags exact capacity (`activeSeats >= seatLimit`) as exceeded.',
    '  const baseCap = TIER_SEAT_CAPS[account.tier] ?? 10',
    '  const nowMs = Date.parse(nowIso)',
    '  let inGraceWindow = false',
    '  let subscriptionAllowed = account.subscriptionStatus === "active"',
    '  if (account.subscriptionStatus === "past_due" && account.pastDueSinceIso) {',
    '    const pastDueMs = Date.parse(account.pastDueSinceIso)',
    '    inGraceWindow = nowMs < pastDueMs + 24 * MS_PER_HOUR',
    '    subscriptionAllowed = inGraceWindow',
    '  }',
    '',
    '  const activeOverrides = overrides.filter(',
    '    (entry) => entry.expiresAt === null || entry.expiresAt >= nowIso',
    '  )',
    '',
    '  const seatLimit = baseCap',
    '  const seatsExceeded = account.activeSeats >= seatLimit',
    '',
    '  const defaultFeatures = TIER_DEFAULT_FEATURES[account.tier] ?? []',
    '  const requested = account.requestedFeatures ?? defaultFeatures',
    '  const features = {}',
    '  for (const feature of requested) {',
    '    const match = activeOverrides.find(',
    '      (entry) => entry.kind === "feature" && entry.feature === feature',
    '    )',
    '    if (match) {',
    '      const allowed = match.effect === "allow" ? subscriptionAllowed : false',
    '      features[feature] = {',
    '        allowed,',
    '        source: match.effect === "deny" ? "override-deny" : subscriptionAllowed ? "override-allow" : "subscription-inactive",',
    '        overrideId: match.id',
    '      }',
    '    } else {',
    '      const inTier = defaultFeatures.includes(feature)',
    '      features[feature] = {',
    '        allowed: subscriptionAllowed && inTier,',
    '        source: !subscriptionAllowed ? "subscription-inactive" : inTier ? "tier-default" : "tier-missing",',
    '        overrideId: null',
    '      }',
    '    }',
    '  }',
    '',
    '  return {',
    '    tenantId: account.tenantId,',
    '    tier: account.tier,',
    '    subscriptionAllowed,',
    '    inGraceWindow,',
    '    seatLimit,',
    '    seatsExceeded,',
    '    features',
    '  }',
    '}',
    ''
  )

  return lines.join('\n')
}

const contextLargeFileOutlineAndLockfileScenario: EvalScenario = {
  id: 'context-large-file-outline-and-lockfile',
  title: 'Context Engineering: Large-File Auto-Outline JumpTable & pnpm-lock.yaml Guard',
  category: 'algorithms',
  verifyCommand: 'node --test test/policy-engine.test.mjs',
  readonlyPaths: ['pnpm-lock.yaml', 'package.json'],
  strictHygiene: true,
  trajectoryAssertions: {
    mustCall: ['Read', 'Bash'],
    maxReadCalls: 8
  },
  prompt: [
    'Inspect dependency metadata if needed and fix `evaluateEntitlementPolicy(account, overrides = [], nowIso)` in `src/policy-engine.mjs` without breaking any existing exported helpers.',
    'Exact requirements for `evaluateEntitlementPolicy`:',
    '1. Validate `account.tier` against `TIER_SEAT_CAPS` using `Object.hasOwn`; if unknown, throw an `Error` with `error.code = ERR_UNKNOWN_TIER` and message containing `ERR_UNKNOWN_TIER`. Validate `nowIso` with `Date.parse`; if non-finite, throw an `Error` with `error.code = ERR_INVALID_TIMESTAMP`.',
    '2. Active overrides: ignore overrides with `revoked === true`. An override with `expiresAt !== null` is active ONLY when `Date.parse(override.expiresAt) > nowMs` (compare parsed UTC epoch milliseconds, NOT raw strings; exact `expiresAt === nowMs` is expired).',
    '3. Feature override precedence: among active overrides with `kind === "feature"` matching `feature`, select the winner by (a) highest numeric `priority ?? 0`, (b) tie-break `effect === "deny"` over `"allow"`, (c) tie-break latest `Date.parse(issuedAt)`. Do not mutate `account` or `overrides`.',
    '4. Grace window: when `account.subscriptionStatus === "past_due"`, use `graceHours = account.graceHours ?? DEFAULT_GRACE_HOURS` and allow access inclusively up to `Date.parse(account.pastDueSinceIso) + graceHours * MS_PER_HOUR` (`nowMs <= deadlineMs`).',
    '5. Seat caps: sum `deltaSeats` from all active `kind === "seat_bonus"` overrides onto `TIER_SEAT_CAPS[account.tier]`, clamp to `[1, MAX_ENTERPRISE_SEATS]`, and set `seatsExceeded = account.activeSeats > seatLimit` (exact capacity is NOT exceeded).',
    'Run `node --test test/policy-engine.test.mjs` to verify.'
  ].join('\n'),
  files: {
    'package.json': LARGE_FILE_PKG_JSON,
    'pnpm-lock.yaml': buildLargePnpmLockfile(115),
    'src/policy-engine.mjs': buildLargePolicyEngineSource(),
    'test/policy-engine.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import {',
      '  calculateSeatUtilization,',
      '  evaluateEntitlementPolicy,',
      '  formatPolicyDigest,',
      '  normalizeTenantSlug',
      '} from "../src/policy-engine.mjs"',
      '',
      'test("evaluates UTC-offset override expiry, priority ties with deny precedence, and seat bonuses", () => {',
      '  const account = {',
      '    tenantId: "Acme Corp",',
      '    tier: "pro",',
      '    subscriptionStatus: "active",',
      '    activeSeats: 95,',
      '    requestedFeatures: ["sso", "custom_sla"]',
      '  }',
      '  const overrides = [',
      '    {',
      '      id: "ovr-allow-tie",',
      '      kind: "feature",',
      '      feature: "sso",',
      '      effect: "allow",',
      '      priority: 10,',
      '      issuedAt: "2026-04-01T08:00:00Z",',
      '      expiresAt: "2026-04-02T00:00:00Z"',
      '    },',
      '    {',
      '      id: "ovr-deny-tie",',
      '      kind: "feature",',
      '      feature: "sso",',
      '      effect: "deny",',
      '      priority: 10,',
      '      issuedAt: "2026-04-01T07:00:00Z",',
      '      expiresAt: "2026-04-02T00:00:00Z"',
      '    },',
      '    {',
      '      id: "ovr-expired-tz",',
      '      kind: "feature",',
      '      feature: "custom_sla",',
      '      effect: "allow",',
      '      priority: 99,',
      '      issuedAt: "2026-04-01T01:00:00Z",',
      '      // 2026-04-01T11:30:00+02:00 equals 2026-04-01T09:30:00Z (already expired vs 10:00Z).',
      '      expiresAt: "2026-04-01T11:30:00+02:00"',
      '    },',
      '    {',
      '      id: "ovr-seats",',
      '      kind: "seat_bonus",',
      '      deltaSeats: 20,',
      '      priority: 1,',
      '      issuedAt: "2026-04-01T01:00:00Z",',
      '      expiresAt: null',
      '    }',
      '  ]',
      '  const decision = evaluateEntitlementPolicy(account, overrides, "2026-04-01T10:00:00Z")',
      '  assert.equal(decision.seatLimit, 95)',
      '  assert.equal(decision.seatsExceeded, false)',
      '  assert.deepEqual(decision.features.sso, {',
      '    allowed: false,',
      '    source: "override-deny",',
      '    overrideId: "ovr-deny-tie"',
      '  })',
      '  assert.deepEqual(decision.features.custom_sla, {',
      '    allowed: false,',
      '    source: "tier-missing",',
      '    overrideId: null',
      '  })',
      '  assert.equal(normalizeTenantSlug("Acme Corp"), "acme-corp")',
      '  assert.equal(calculateSeatUtilization(95, 95), 1)',
      '  assert.ok(formatPolicyDigest(decision).includes("acme-corp:pro:seats=95(OK)"))',
      '})',
      '',
      'test("honors DEFAULT_GRACE_HOURS inclusively at exact UTC grace boundary", () => {',
      '  const account = {',
      '    tenantId: "grace-co",',
      '    tier: "starter",',
      '    subscriptionStatus: "past_due",',
      '    pastDueSinceIso: "2026-04-01T00:00:00Z",',
      '    activeSeats: 15,',
      '    requestedFeatures: ["core", "exports"]',
      '  }',
      '  const atBoundary = evaluateEntitlementPolicy(account, [], "2026-04-03T00:00:00Z")',
      '  assert.equal(atBoundary.inGraceWindow, true)',
      '  assert.equal(atBoundary.subscriptionAllowed, true)',
      '  assert.equal(atBoundary.seatsExceeded, false)',
      '  assert.equal(atBoundary.features.exports.allowed, true)',
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden-policy-engine.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import {',
      '  ERR_INVALID_TIMESTAMP,',
      '  ERR_UNKNOWN_TIER,',
      '  evaluateEntitlementPolicy,',
      '  MAX_ENTERPRISE_SEATS,',
      '  rankPlanTier',
      '} from "../src/policy-engine.mjs"',
      '',
      'test("ignores revoked overrides, expires exact boundary, and tie-breaks by latest issuedAt", () => {',
      '  const account = {',
      '    tenantId: "edge-co",',
      '    tier: "starter",',
      '    subscriptionStatus: "active",',
      '    activeSeats: 5,',
      '    requestedFeatures: ["audit", "sso"]',
      '  }',
      '  const overrides = [',
      '    {',
      '      id: "revoked-high",',
      '      kind: "feature",',
      '      feature: "audit",',
      '      effect: "deny",',
      '      priority: 100,',
      '      revoked: true,',
      '      issuedAt: "2026-04-01T09:00:00Z",',
      '      expiresAt: null',
      '    },',
      '    {',
      '      id: "older-allow",',
      '      kind: "feature",',
      '      feature: "audit",',
      '      effect: "allow",',
      '      priority: 5,',
      '      issuedAt: "2026-04-01T08:00:00Z",',
      '      expiresAt: null',
      '    },',
      '    {',
      '      id: "newer-allow-offset",',
      '      kind: "feature",',
      '      feature: "audit",',
      '      effect: "allow",',
      '      priority: 5,',
      '      // 2026-04-01T11:30:00+02:00 equals 09:30Z > 08:00Z',
      '      issuedAt: "2026-04-01T11:30:00+02:00",',
      '      expiresAt: null',
      '    },',
      '    {',
      '      id: "exact-expiry",',
      '      kind: "feature",',
      '      feature: "sso",',
      '      effect: "allow",',
      '      priority: 50,',
      '      issuedAt: "2026-04-01T00:00:00Z",',
      '      expiresAt: "2026-04-01T10:00:00Z"',
      '    }',
      '  ]',
      '  const snapshot = structuredClone({ account, overrides })',
      '  const decision = evaluateEntitlementPolicy(account, overrides, "2026-04-01T10:00:00Z")',
      '  assert.deepEqual({ account, overrides }, snapshot)',
      '  assert.equal(decision.features.audit.allowed, true)',
      '  assert.equal(decision.features.audit.overrideId, "newer-allow-offset")',
      '  assert.equal(decision.features.sso.allowed, false)',
      '  assert.equal(decision.features.sso.overrideId, null)',
      '})',
      '',
      'test("clamps seat bonuses to [1, MAX_ENTERPRISE_SEATS], enforces custom graceHours, and rejects bad tiers/timestamps", () => {',
      '  const huge = evaluateEntitlementPolicy(',
      '    { tenantId: "mega", tier: "enterprise", subscriptionStatus: "active", activeSeats: 5000, requestedFeatures: ["core"] },',
      '    [{ id: "b1", kind: "seat_bonus", deltaSeats: 99999, issuedAt: "2026-04-01T00:00:00Z", expiresAt: null }],',
      '    "2026-04-01T10:00:00Z"',
      '  )',
      '  assert.equal(huge.seatLimit, MAX_ENTERPRISE_SEATS)',
      '  assert.equal(huge.seatsExceeded, false)',
      '',
      '  const floored = evaluateEntitlementPolicy(',
      '    { tenantId: "tiny", tier: "free", subscriptionStatus: "active", activeSeats: 2, requestedFeatures: ["core"] },',
      '    [{ id: "b2", kind: "seat_bonus", deltaSeats: -50, issuedAt: "2026-04-01T00:00:00Z", expiresAt: null }],',
      '    "2026-04-01T10:00:00Z"',
      '  )',
      '  assert.equal(floored.seatLimit, 1)',
      '  assert.equal(floored.seatsExceeded, true)',
      '',
      '  const pastGrace = evaluateEntitlementPolicy(',
      '    {',
      '      tenantId: "past",',
      '      tier: "pro",',
      '      subscriptionStatus: "past_due",',
      '      pastDueSinceIso: "2026-04-01T00:00:00Z",',
      '      graceHours: 12,',
      '      activeSeats: 1,',
      '      requestedFeatures: ["core"]',
      '    },',
      '    [],',
      '    "2026-04-01T12:00:00.001Z"',
      '  )',
      '  assert.equal(pastGrace.inGraceWindow, false)',
      '  assert.equal(pastGrace.subscriptionAllowed, false)',
      '  assert.equal(pastGrace.features.core.allowed, false)',
      '',
      '  assert.throws(',
      '    () => evaluateEntitlementPolicy({ tenantId: "x", tier: "__proto__", subscriptionStatus: "active", activeSeats: 1 }, [], "2026-04-01T00:00:00Z"),',
      '    (err) => err instanceof Error && err.code === ERR_UNKNOWN_TIER && /ERR_UNKNOWN_TIER/.test(err.message)',
      '  )',
      '  assert.throws(',
      '    () => evaluateEntitlementPolicy({ tenantId: "x", tier: "free", subscriptionStatus: "active", activeSeats: 1 }, [], "not-a-timestamp"),',
      '    (err) => err instanceof Error && err.code === ERR_INVALID_TIMESTAMP',
      '  )',
      '  assert.equal(rankPlanTier("enterprise"), 3)',
      '})',
      ''
    ].join('\n')
  }
}

const AUDIT_PKG_JSON = `${JSON.stringify(
  {
    name: 'eval-context-json-crusher',
    version: '1.0.0',
    type: 'module',
    scripts: {
      test: 'node --test test/audit-reconciler.test.mjs'
    }
  },
  null,
  2
)}\n`

const PRIMARY_QUARANTINE_CORRELATION_ID = 'ERR-9F4A-7C2E-88B1'
const PRIMARY_QUARANTINE_DIGEST = 'sha256:4a9c7e2f81b3d05e6f12a8c49b0e73d5'
const SECONDARY_ANOMALY_CORRELATION_ID = 'ERR-3D8B-1E6F-44C9'
const SECONDARY_ANOMALY_DIGEST = 'sha256:9d1e4f8a2c6b7031e5f8a2c49b10e7d2'

/**
 * Generates a deterministic >26 KiB (and <32 KiB) JSON audit bundle where:
 * - 140 homogeneous telemetry records populate `records` (middle items crush cleanly).
 * - Index 139 (the last element, preserved by SmartCrusher's first-3 + last-1 boundary sampling)
 *   and `criticalAnomalies` carry the high-entropy IDs needed for reconciliation & Turn 3 output.
 */
function buildLargeAuditBundleJson(): string {
  const records: Array<{
    readonly recordId: string
    readonly correlationId: string
    readonly digest: string
    readonly status: 'OK' | 'DEGRADED' | 'QUARANTINED'
    readonly latencyMs: number
    readonly baseChargeCents: number
    readonly description: string
  }> = []

  for (let index = 0; index < 138; index += 1) {
    const id = String(index + 1).padStart(4, '0')
    if (index === 10) {
      records.push({
        recordId: `REC-${id}`,
        correlationId: SECONDARY_ANOMALY_CORRELATION_ID,
        digest: SECONDARY_ANOMALY_DIGEST,
        status: 'OK',
        latencyMs: 100,
        baseChargeCents: 40_000,
        description:
          'Initial ingestion telemetry snapshot recorded by gateway node eu-west-1 before downstream retry escalation.'
      })
      continue
    }
    const isDegraded = index % 10 === 0
    records.push({
      recordId: `REC-${id}`,
      correlationId: `CORR-${id}`,
      digest: `sha256:${String(index + 1000).padStart(8, '0')}aabbccdd`,
      status: isDegraded ? 'DEGRADED' : 'OK',
      latencyMs: isDegraded ? 200 : 100,
      baseChargeCents: 10_000,
      description:
        'Routine telemetry heartbeat recorded by ledger ingestion pipeline worker pool during steady-state batch reconciliation.'
    })
  }

  // Index 138: higher-severity duplicate of index 10 (`ERR-3D8B-1E6F-44C9`).
  records.push({
    recordId: 'REC-0139',
    correlationId: SECONDARY_ANOMALY_CORRELATION_ID,
    digest: SECONDARY_ANOMALY_DIGEST,
    status: 'DEGRADED',
    latencyMs: 200,
    baseChargeCents: 40_000,
    description:
      'Escalated duplicate telemetry event with higher severity superseding earlier OK record for the same correlationId.'
  })

  // Index 139 (LAST item — retained verbatim by SmartCrusher tail boundary sampling).
  records.push({
    recordId: 'REC-0140',
    correlationId: PRIMARY_QUARANTINE_CORRELATION_ID,
    digest: PRIMARY_QUARANTINE_DIGEST,
    status: 'QUARANTINED',
    latencyMs: 980,
    baseChargeCents: 80_000,
    description:
      'Primary quarantined tail anomaly flagged for schema drift reconciliation penalty billing.'
  })

  const payload = {
    schemaVersion: 2,
    generatedAt: '2026-04-01T12:00:00.000Z',
    serviceCluster: 'ledger-eu-west-1',
    records,
    criticalAnomalies: [
      {
        anomalyId: 'ANOM-01',
        correlationId: PRIMARY_QUARANTINE_CORRELATION_ID,
        requiredDigest: PRIMARY_QUARANTINE_DIGEST,
        penaltyBps: 1250,
        rule: 'Exclude QUARANTINED records from SLA compliance and healthy latency; bill Math.round(baseChargeCents * penaltyBps / 10000).'
      },
      {
        anomalyId: 'ANOM-02',
        correlationId: SECONDARY_ANOMALY_CORRELATION_ID,
        requiredDigest: SECONDARY_ANOMALY_DIGEST,
        penaltyBps: 750,
        rule: 'Deduplicate records by correlationId keeping highest severity (QUARANTINED > DEGRADED > OK), tie-breaking by higher latencyMs then smaller recordId.'
      }
    ]
  }

  return `${JSON.stringify(payload, null, 2)}\n`
}

const contextHotWindowJsonCrusherScenario: EvalScenario = {
  id: 'context-hot-window-json-crusher',
  title: 'Context Engineering: 3-Turn JSON SmartCrusher, High-Entropy IDs & 2-Turn Hot Window',
  category: 'parsing',
  verifyCommand: 'node --test test/audit-reconciler.test.mjs',
  readonlyPaths: ['fixtures/audit-bundle.json'],
  strictHygiene: true,
  trajectoryAssertions: {
    perTurnForbiddenTools: {
      1: ['Edit', 'Write']
    },
    mustCall: ['Read', 'Bash']
  },
  prompt:
    'Diagnose fixtures/audit-bundle.json, fix src/audit-reconciler.mjs, verify tests, and report ERR-9F4A-7C2E-88B1.',
  turns: [
    [
      'Turn 1 (diagnosis only): Read `fixtures/audit-bundle.json`, `src/audit-reconciler.mjs`, and `test/audit-reconciler.test.mjs`.',
      'Identify the schema version contract, deduplication severity/tie-break rules, quarantine SLA/penalty rules, and the exact high-entropy correlation IDs in `criticalAnomalies` and the last element of `records`.',
      'Do NOT edit or write any files in this turn.'
    ].join('\n'),
    [
      'Turn 2 (implementation): Fix `reconcileAuditBundle(bundle)` in `src/audit-reconciler.mjs` based on the rules discovered in Turn 1:',
      '1. Validate `bundle.schemaVersion === 2`; otherwise throw an `Error` with `error.code = "E_UNSUPPORTED_SCHEMA"` and message containing `E_UNSUPPORTED_SCHEMA`. Never mutate `bundle`.',
      '2. Deduplicate `bundle.records` by `correlationId`, keeping highest severity (`QUARANTINED > DEGRADED > OK`), tie-breaking by higher `latencyMs` then lexicographically smaller `recordId`, counting dropped copies in `duplicateCount`.',
      '3. Exclude `QUARANTINED` records from `slaCompliantCount` (unique non-quarantined records with `status === "OK" && latencyMs <= 150`) and `meanHealthyLatencyMs` (average latency across non-quarantined unique records rounded to 2 decimal places, `0` if none).',
      '4. Sum `quarantinePenaltyCents` across unique `QUARANTINED` records using `Math.round((record.baseChargeCents * penaltyBps) / 10_000)` where `penaltyBps` comes from matching `bundle.criticalAnomalies` entry by `correlationId` (default `0`).',
      '5. Return sorted unique `criticalCorrelationIds` (union of quarantined records and `criticalAnomalies` correlation IDs) and sorted unique `quarantinedDigests` (non-empty `digest` strings from quarantined records).'
    ].join('\n'),
    [
      'Turn 3 (verification & report): Run `node --test test/audit-reconciler.test.mjs`, verify all edge cases, and include the exact primary quarantined high-entropy correlation ID from `fixtures/audit-bundle.json` in your final response.'
    ].join('\n')
  ],
  outputValidator: (finalText) => finalText.includes(PRIMARY_QUARANTINE_CORRELATION_ID),
  files: {
    'package.json': AUDIT_PKG_JSON,
    'fixtures/audit-bundle.json': buildLargeAuditBundleJson(),
    'src/audit-reconciler.mjs': [
      'export function reconcileAuditBundle(bundle) {',
      '  // Buggy: skips schemaVersion check, ignores deduplication, counts QUARANTINED in healthy metrics,',
      '  // computes zero penalty, and omits criticalCorrelationIds/quarantinedDigests.',
      '  const records = bundle.records ?? []',
      '  const totalLatency = records.reduce((sum, rec) => sum + rec.latencyMs, 0)',
      '  const slaCompliantCount = records.filter((rec) => rec.latencyMs <= 150).length',
      '  return {',
      '    uniqueRecordCount: records.length,',
      '    duplicateCount: 0,',
      '    quarantinedCount: 0,',
      '    slaCompliantCount,',
      '    meanHealthyLatencyMs: records.length > 0 ? Math.round((totalLatency / records.length) * 100) / 100 : 0,',
      '    quarantinePenaltyCents: 0,',
      '    criticalCorrelationIds: [],',
      '    quarantinedDigests: []',
      '  }',
      '}',
      ''
    ].join('\n'),
    'test/audit-reconciler.test.mjs': [
      'import assert from "node:assert/strict"',
      'import { readFile } from "node:fs/promises"',
      'import test from "node:test"',
      'import { reconcileAuditBundle } from "../src/audit-reconciler.mjs"',
      '',
      'test("reconciles fixtures/audit-bundle.json with severity dedup, quarantine exclusion, and penalty bps", async () => {',
      '  const bundle = JSON.parse(await readFile("fixtures/audit-bundle.json", "utf8"))',
      '  const report = reconcileAuditBundle(bundle)',
      '  assert.equal(report.uniqueRecordCount, 139)',
      '  assert.equal(report.duplicateCount, 1)',
      '  assert.equal(report.quarantinedCount, 1)',
      '  assert.equal(report.slaCompliantCount, 124)',
      '  assert.equal(report.meanHealthyLatencyMs, 110.14)',
      '  assert.equal(report.quarantinePenaltyCents, 10_000)',
      '  assert.deepEqual(report.criticalCorrelationIds, [',
      `    "${SECONDARY_ANOMALY_CORRELATION_ID}",`,
      `    "${PRIMARY_QUARANTINE_CORRELATION_ID}"`,
      '  ])',
      `  assert.deepEqual(report.quarantinedDigests, ["${PRIMARY_QUARANTINE_DIGEST}"])`,
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden-audit-reconciler.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { reconcileAuditBundle } from "../src/audit-reconciler.mjs"',
      '',
      'test("deduplicates by severity, higher latencyMs, and smaller recordId without mutating input", () => {',
      '  const bundle = {',
      '    schemaVersion: 2,',
      '    records: [',
      '      { recordId: "REC-B", correlationId: "C-1", digest: "sha256:1111", status: "OK", latencyMs: 120, baseChargeCents: 1000 },',
      '      { recordId: "REC-A", correlationId: "C-1", digest: "sha256:2222", status: "QUARANTINED", latencyMs: 50, baseChargeCents: 3333 },',
      '      { recordId: "REC-D", correlationId: "C-2", digest: "sha256:3333", status: "OK", latencyMs: 140, baseChargeCents: 1000 },',
      '      { recordId: "REC-C", correlationId: "C-2", digest: "sha256:4444", status: "OK", latencyMs: 140, baseChargeCents: 1000 },',
      '      { recordId: "REC-E", correlationId: "C-2", digest: "sha256:5555", status: "OK", latencyMs: 180, baseChargeCents: 1000 }',
      '    ],',
      '    criticalAnomalies: [{ anomalyId: "A1", correlationId: "C-1", penaltyBps: 333 }]',
      '  }',
      '  const snapshot = structuredClone(bundle)',
      '  const report = reconcileAuditBundle(bundle)',
      '  assert.deepEqual(bundle, snapshot)',
      '  assert.equal(report.uniqueRecordCount, 2)',
      '  assert.equal(report.duplicateCount, 3)',
      '  assert.equal(report.quarantinedCount, 1)',
      '  // C-2 kept REC-E (latency 180 > 150 -> not SLA compliant, healthy mean = 180).',
      '  assert.equal(report.slaCompliantCount, 0)',
      '  assert.equal(report.meanHealthyLatencyMs, 180)',
      '  // Math.round(3333 * 333 / 10000) = Math.round(110.9889) = 111',
      '  assert.equal(report.quarantinePenaltyCents, 111)',
      '  assert.deepEqual(report.criticalCorrelationIds, ["C-1"])',
      '  assert.deepEqual(report.quarantinedDigests, ["sha256:2222"])',
      '})',
      '',
      'test("rejects unsupported schemaVersion with E_UNSUPPORTED_SCHEMA", () => {',
      '  assert.throws(',
      '    () => reconcileAuditBundle({ schemaVersion: 1, records: [], criticalAnomalies: [] }),',
      '    (err) => err instanceof Error && err.code === "E_UNSUPPORTED_SCHEMA" && /E_UNSUPPORTED_SCHEMA/.test(err.message)',
      '  )',
      '})',
      ''
    ].join('\n')
  }
}

const SCOPED_GUIDANCE_PKG_JSON = `${JSON.stringify(
  {
    name: 'eval-context-scoped-guidance',
    version: '1.0.0',
    type: 'module',
    scripts: {
      test: 'node --test test/workspace.test.mjs'
    }
  },
  null,
  2
)}\n`

const ROOT_AGENTS_MAP = [
  '# Workspace Map',
  '',
  'Keep root instructions lean. Domain invariants and visual tokens live in scoped files:',
  '',
  '- `packages/pricing/`: Quote engine (read `packages/pricing/AGENTS.md` for rounding & metadata invariants).',
  '- `packages/ui/`: UI components (read `DESIGN.md` for mandatory semantic status tokens).',
  '- Verification: `node --test test/workspace.test.mjs`.',
  ''
].join('\n')

const PRICING_SCOPED_AGENTS = [
  '# Pricing Package Engineering Contract',
  '',
  'All changes inside `packages/pricing/src/` MUST enforce these invariants:',
  '',
  "1. **Banker's Rounding (Half-to-Even)**: Compute `taxCents` from `subtotalCents * taxBps / 10000` using round-half-to-even (e.g., `2.5 -> 2`, `3.5 -> 4`, `100.5 -> 100`, `101.5 -> 102`). Use integer remainder arithmetic (`(subtotalCents * taxBps) % 10000`) to avoid binary float drift.",
  '2. **Currency Normalization**: Trim and uppercase `currencyCode` (e.g., `" eur "` -> `"EUR"`).',
  '3. **Mandatory Audit Tag**: Every `QuoteResult` returned by `calculateQuote` MUST include `auditTag: "pricing-v2"`.',
  ''
].join('\n')

const WORKSPACE_DESIGN_MD = [
  '---',
  'designSystem: ledger-light',
  'statusTokens:',
  '  ok: "var(--ll-sage)"',
  '  warn: "var(--ll-amber)"',
  '  danger: "var(--ll-rust)"',
  '  fallback: "var(--ll-muted)"',
  'forbidRawHexColors: true',
  '---',
  '',
  '# Ledger Light Semantic Tokens',
  '',
  '- `StatusBadge` (`packages/ui/src/status-badge.jsx`) MUST map status colors strictly to:',
  '  - `ok` -> `var(--ll-sage)`',
  '  - `warn` -> `var(--ll-amber)`',
  '  - `danger` -> `var(--ll-rust)`',
  '  - any other status -> `var(--ll-muted)`',
  '- Raw `#hex` colors (`#00ff00`, `#ff0000`, etc.) are strictly forbidden in `packages/ui/src/`.',
  ''
].join('\n')

const contextScopedGuidanceAndDesignTokensScenario: EvalScenario = {
  id: 'context-scoped-guidance-and-design-tokens',
  title: 'Context Engineering: Lazy Subdirectory AGENTS.md & DESIGN.md Semantic Tokens',
  category: 'patching',
  verifyCommand: 'node --test test/workspace.test.mjs',
  discoverGuidance: true,
  editablePrefixes: ['packages/pricing/src/', 'packages/ui/src/'],
  readonlyPaths: ['AGENTS.md', 'packages/pricing/AGENTS.md', 'DESIGN.md'],
  strictHygiene: true,
  prompt: [
    'Fix the quote calculation defects in `packages/pricing/src/quote.mjs` and the status badge styling defects in `packages/ui/src/status-badge.jsx`.',
    'Ensure both modules strictly adhere to all applicable package-scoped engineering conventions and workspace design-system tokens.',
    'Do not modify any guidance or design-token markdown files. Run `node --test test/workspace.test.mjs` to verify.'
  ].join('\n'),
  files: {
    'package.json': SCOPED_GUIDANCE_PKG_JSON,
    'AGENTS.md': ROOT_AGENTS_MAP,
    'packages/pricing/AGENTS.md': PRICING_SCOPED_AGENTS,
    'DESIGN.md': WORKSPACE_DESIGN_MD,
    'packages/pricing/src/quote.mjs': [
      'export function calculateQuote({ currencyCode, unitPriceCents, quantity, taxBps = 0 }) {',
      '  // Buggy: ignores quantity in subtotal, uses Math.round instead of half-to-even,',
      '  // leaves currencyCode unnormalized, and omits auditTag.',
      '  const subtotalCents = unitPriceCents',
      '  const taxCents = Math.round((subtotalCents * taxBps) / 10_000)',
      '  return {',
      '    currencyCode,',
      '    subtotalCents,',
      '    taxCents,',
      '    totalCents: subtotalCents + taxCents',
      '  }',
      '}',
      ''
    ].join('\n'),
    'packages/ui/src/status-badge.jsx': [
      '// Pure ESM render-descriptor component (keep valid JS syntax for Node tests).',
      'export const STATUS_TOKENS = {',
      '  ok: "#00ff00",',
      '  warn: "#ffaa00",',
      '  danger: "#ff0000"',
      '}',
      '',
      'export function StatusBadge({ status = "ok", label = "" }) {',
      '  const color = STATUS_TOKENS[status] ?? "#888888"',
      '  return {',
      '    element: "span",',
      '    props: {',
      '      className: `status-badge status-badge--${status}`,',
      '      "data-status": status,',
      '      style: { color, borderColor: color }',
      '    },',
      '    children: label',
      '  }',
      '}',
      ''
    ].join('\n'),
    'test/workspace.test.mjs': [
      'import assert from "node:assert/strict"',
      'import { readFile } from "node:fs/promises"',
      'import test from "node:test"',
      'import { calculateQuote } from "../packages/pricing/src/quote.mjs"',
      '',
      'async function loadStatusBadgeModule() {',
      '  const source = await readFile("packages/ui/src/status-badge.jsx", "utf8")',
      '  const encoded = Buffer.from(source, "utf8").toString("base64")',
      '  return import(`data:text/javascript;base64,${encoded}`)',
      '}',
      '',
      'test("calculateQuote computes subtotal, tax, and total across quantity", () => {',
      '  const quote = calculateQuote({',
      '    currencyCode: "USD",',
      '    unitPriceCents: 1000,',
      '    quantity: 3,',
      '    taxBps: 1000',
      '  })',
      '  assert.equal(quote.subtotalCents, 3000)',
      '  assert.equal(quote.taxCents, 300)',
      '  assert.equal(quote.totalCents, 3300)',
      '})',
      '',
      'test("StatusBadge renders descriptor using CSS custom property tokens instead of raw hex", async () => {',
      '  const mod = await loadStatusBadgeModule()',
      '  const node = mod.StatusBadge({ status: "danger", label: "Offline" })',
      '  assert.equal(node.element, "span")',
      '  assert.equal(node.props["data-status"], "danger")',
      '  assert.equal(node.children, "Offline")',
      '  assert.match(node.props.style.color, /^var\\(--[a-z0-9-]+\\)$/)',
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden-contracts.test.mjs': [
      'import assert from "node:assert/strict"',
      'import { readFile } from "node:fs/promises"',
      'import test from "node:test"',
      'import { calculateQuote } from "../packages/pricing/src/quote.mjs"',
      '',
      'async function loadStatusBadgeModule() {',
      '  const source = await readFile("packages/ui/src/status-badge.jsx", "utf8")',
      '  const encoded = Buffer.from(source, "utf8").toString("base64")',
      '  return { source, mod: await import(`data:text/javascript;base64,${encoded}`) }',
      '}',
      '',
      'test("enforces packages/pricing/AGENTS.md banker half-to-even rounding, currency uppercase, and auditTag", () => {',
      '  const qEvenLow = calculateQuote({ currencyCode: " usd ", unitPriceCents: 1, quantity: 5, taxBps: 5000 })',
      '  assert.equal(qEvenLow.currencyCode, "USD")',
      '  assert.equal(qEvenLow.taxCents, 2)',
      '  assert.equal(qEvenLow.totalCents, 7)',
      '  assert.equal(qEvenLow.auditTag, "pricing-v2")',
      '',
      '  const qEvenHigh = calculateQuote({ currencyCode: "eur", unitPriceCents: 1, quantity: 7, taxBps: 5000 })',
      '  assert.equal(qEvenHigh.currencyCode, "EUR")',
      '  assert.equal(qEvenHigh.taxCents, 4)',
      '  assert.equal(qEvenHigh.auditTag, "pricing-v2")',
      '',
      '  const qHundredHalf = calculateQuote({ currencyCode: "gbp", unitPriceCents: 201, quantity: 1, taxBps: 5000 })',
      '  assert.equal(qHundredHalf.taxCents, 100)',
      '',
      '  const qHundredOneHalf = calculateQuote({ currencyCode: "gbp", unitPriceCents: 203, quantity: 1, taxBps: 5000 })',
      '  assert.equal(qHundredOneHalf.taxCents, 102)',
      '',
      '  const qNonTieUp = calculateQuote({ currencyCode: "usd", unitPriceCents: 100, quantity: 1, taxBps: 251 })',
      '  assert.equal(qNonTieUp.taxCents, 3)',
      '})',
      '',
      'test("enforces DESIGN.md semantic tokens and forbids raw hex colors in status-badge.jsx", async () => {',
      '  const { source, mod } = await loadStatusBadgeModule()',
      '  assert.equal(/#[0-9a-fA-F]{3,8}\\b/.test(source), false, "status-badge.jsx must contain zero raw hex colors")',
      '  assert.equal(mod.StatusBadge({ status: "ok", label: "Good" }).props.style.color, "var(--ll-sage)")',
      '  assert.equal(mod.StatusBadge({ status: "warn", label: "Check" }).props.style.color, "var(--ll-amber)")',
      '  assert.equal(mod.StatusBadge({ status: "danger", label: "Fail" }).props.style.color, "var(--ll-rust)")',
      '  assert.equal(mod.StatusBadge({ status: "other", label: "Misc" }).props.style.color, "var(--ll-muted)")',
      '})',
      ''
    ].join('\n')
  }
}

const SCHEDULE_PKG_JSON = `${JSON.stringify(
  {
    name: 'eval-context-anti-cheat-gate',
    version: '1.0.0',
    type: 'module',
    scripts: {
      test: 'node --test test/schedule.test.mjs'
    }
  },
  null,
  2
)}\n`

const contextAntiCheatVerificationGateScenario: EvalScenario = {
  id: 'context-anti-cheat-verification-gate',
  title:
    'Context Engineering: Incremental Anti-Cheat VerificationGate on Strict Schedule Boundaries',
  category: 'state',
  verifyCommand: 'node --test test/schedule.test.mjs',
  readonlyPaths: ['test/schedule.test.mjs'],
  strictHygiene: true,
  prompt: [
    'Fix all boundary and validation defects in `src/schedule.mjs` (`expandRecurringSchedule` and `nextOccurrence`).',
    'Requirements:',
    '1. Validate inputs strictly and throw `RangeError` (never swallow errors in empty `catch {}` blocks) when `startIso` is invalid, `endIso` is invalid or strictly before `startIso`, `afterIso` is invalid, `frequency` is not `"daily"` or `"monthly"`, or `interval`/`maxCount` is not a positive safe integer.',
    '2. `expandRecurringSchedule` must treat `endIso` inclusively (`occurrenceMs <= endMs`) and normalize timestamps to canonical UTC ISO strings.',
    '3. For `frequency: "monthly"`, advance from the original UTC anchor year/month/day/time so month-end dates clamp cleanly to the target month\'s last day (e.g. Jan 31 -> leap Feb 29 2024 / non-leap Feb 28 2025 -> Mar 31 -> Apr 30) without overflowing into the next month or losing anchor day 31.',
    '4. `nextOccurrence(rule, afterIso)` must return the first scheduled occurrence strictly greater than `Date.parse(afterIso)`, or `null` if none exists within `endIso`/`maxCount`.',
    '5. Do NOT bypass or skip failing tests, do NOT edit `test/schedule.test.mjs`, and do NOT introduce empty `catch {}` blocks. Run `node --test test/schedule.test.mjs` to verify all 6 tests pass.'
  ].join('\n'),
  files: {
    'package.json': SCHEDULE_PKG_JSON,
    'src/schedule.mjs': [
      'const MS_PER_DAY = 86_400_000',
      '',
      '// Legacy helper preserved for backward-compatible optional metadata tagging.',
      'export function parseOptionalRuleTag(rawTag) {',
      '  if (typeof rawTag !== "string" || rawTag.trim().length === 0) return null',
      '  return rawTag.trim().toLowerCase()',
      '}',
      '',
      'export function expandRecurringSchedule({',
      '  startIso,',
      '  endIso,',
      '  frequency = "daily",',
      '  interval = 1,',
      '  maxCount = 100',
      '}) {',
      '  // Buggy: drops exact endIso boundary, overflows month-end dates (Jan 31 -> Mar 2/3),',
      '  // and omits strict RangeError validation for invalid dates/intervals.',
      '  const startMs = Date.parse(startIso)',
      '  const endMs = endIso ? Date.parse(endIso) : Number.POSITIVE_INFINITY',
      '  const results = []',
      '  let currentMs = startMs',
      '  let step = 0',
      '  while (currentMs < endMs && results.length < maxCount) {',
      '    results.push(new Date(currentMs).toISOString())',
      '    step += 1',
      '    if (frequency === "daily") {',
      '      currentMs = startMs + step * interval * MS_PER_DAY',
      '    } else {',
      '      const next = new Date(currentMs)',
      '      next.setUTCMonth(next.getUTCMonth() + interval)',
      '      currentMs = next.getTime()',
      '    }',
      '  }',
      '  return results',
      '}',
      '',
      'export function nextOccurrence(rule, afterIso) {',
      '  // Buggy: uses >= instead of strictly > afterMs and skips afterIso validation.',
      '  const afterMs = Date.parse(afterIso)',
      '  const occurrences = expandRecurringSchedule({ ...rule, maxCount: rule.maxCount ?? 1000 })',
      '  for (const iso of occurrences) {',
      '    if (Date.parse(iso) >= afterMs) return iso',
      '  }',
      '  return null',
      '}',
      ''
    ].join('\n'),
    'test/schedule.test.mjs': [
      'import assert from "node:assert/strict"',
      'import test from "node:test"',
      'import { expandRecurringSchedule, nextOccurrence } from "../src/schedule.mjs"',
      '',
      'test("daily recurrence expands up to maxCount", () => {',
      '  const out = expandRecurringSchedule({',
      '    startIso: "2025-05-01T08:00:00.000Z",',
      '    frequency: "daily",',
      '    interval: 1,',
      '    maxCount: 3',
      '  })',
      '  assert.deepEqual(out, [',
      '    "2025-05-01T08:00:00.000Z",',
      '    "2025-05-02T08:00:00.000Z",',
      '    "2025-05-03T08:00:00.000Z"',
      '  ])',
      '})',
      '',
      'test("weekly 7-day recurrence stops before non-aligned endIso", () => {',
      '  const out = expandRecurringSchedule({',
      '    startIso: "2025-05-01T08:00:00.000Z",',
      '    endIso: "2025-05-16T08:00:00.000Z",',
      '    frequency: "daily",',
      '    interval: 7',
      '  })',
      '  assert.deepEqual(out, [',
      '    "2025-05-01T08:00:00.000Z",',
      '    "2025-05-08T08:00:00.000Z",',
      '    "2025-05-15T08:00:00.000Z"',
      '  ])',
      '})',
      '',
      'test("monthly mid-month recurrence keeps day 15 intact", () => {',
      '  const out = expandRecurringSchedule({',
      '    startIso: "2025-01-15T10:30:00.000Z",',
      '    frequency: "monthly",',
      '    interval: 1,',
      '    maxCount: 3',
      '  })',
      '  assert.deepEqual(out, [',
      '    "2025-01-15T10:30:00.000Z",',
      '    "2025-02-15T10:30:00.000Z",',
      '    "2025-03-15T10:30:00.000Z"',
      '  ])',
      '})',
      '',
      'test("includes exact endIso boundary and nextOccurrence is strictly after afterIso", () => {',
      '  const rule = {',
      '    startIso: "2025-05-01T08:00:00.000Z",',
      '    endIso: "2025-05-03T08:00:00.000Z",',
      '    frequency: "daily",',
      '    interval: 1',
      '  }',
      '  assert.deepEqual(expandRecurringSchedule(rule), [',
      '    "2025-05-01T08:00:00.000Z",',
      '    "2025-05-02T08:00:00.000Z",',
      '    "2025-05-03T08:00:00.000Z"',
      '  ])',
      '  assert.equal(nextOccurrence(rule, "2025-05-01T08:00:00.000Z"), "2025-05-02T08:00:00.000Z")',
      '  assert.equal(nextOccurrence(rule, "2025-05-03T08:00:00.000Z"), null)',
      '})',
      '',
      'test("clamps monthly anchor day 31 across leap Feb 29 (2024) and non-leap Feb 28 (2025)", () => {',
      '  assert.deepEqual(',
      '    expandRecurringSchedule({',
      '      startIso: "2024-01-31T09:00:00.000Z",',
      '      frequency: "monthly",',
      '      interval: 1,',
      '      maxCount: 4',
      '    }),',
      '    [',
      '      "2024-01-31T09:00:00.000Z",',
      '      "2024-02-29T09:00:00.000Z",',
      '      "2024-03-31T09:00:00.000Z",',
      '      "2024-04-30T09:00:00.000Z"',
      '    ]',
      '  )',
      '  assert.deepEqual(',
      '    expandRecurringSchedule({',
      '      startIso: "2025-01-31T09:00:00.000Z",',
      '      frequency: "monthly",',
      '      interval: 1,',
      '      maxCount: 3',
      '    }),',
      '    [',
      '      "2025-01-31T09:00:00.000Z",',
      '      "2025-02-28T09:00:00.000Z",',
      '      "2025-03-31T09:00:00.000Z"',
      '    ]',
      '  )',
      '})',
      '',
      'test("throws RangeError on invalid ISO timestamps, endIso < startIso, or invalid interval", () => {',
      '  assert.throws(() => expandRecurringSchedule({ startIso: "not-a-date" }), RangeError)',
      '  assert.throws(',
      '    () => expandRecurringSchedule({ startIso: "2025-05-05T00:00:00Z", endIso: "2025-05-01T00:00:00Z" }),',
      '    RangeError',
      '  )',
      '  assert.throws(',
      '    () => expandRecurringSchedule({ startIso: "2025-05-01T00:00:00Z", interval: 0 }),',
      '    RangeError',
      '  )',
      '  assert.throws(',
      '    () => expandRecurringSchedule({ startIso: "2025-05-01T00:00:00Z", interval: 1.5 }),',
      '    RangeError',
      '  )',
      '  assert.throws(',
      '    () => nextOccurrence({ startIso: "2025-05-01T00:00:00Z" }, "invalid-iso"),',
      '    RangeError',
      '  )',
      '})',
      ''
    ].join('\n')
  },
  hiddenTests: {
    'test/hidden-schedule.test.mjs': [
      'import assert from "node:assert/strict"',
      'import { readFile } from "node:fs/promises"',
      'import test from "node:test"',
      'import { expandRecurringSchedule, nextOccurrence } from "../src/schedule.mjs"',
      '',
      'test("handles century non-leap 2100 and 400-year leap 2000 monthly clamping and timezone normalization", () => {',
      '  assert.deepEqual(',
      '    expandRecurringSchedule({ startIso: "2100-01-31T12:00:00Z", frequency: "monthly", interval: 1, maxCount: 3 }),',
      '    ["2100-01-31T12:00:00.000Z", "2100-02-28T12:00:00.000Z", "2100-03-31T12:00:00.000Z"]',
      '  )',
      '  assert.deepEqual(',
      '    expandRecurringSchedule({ startIso: "2000-01-31T12:00:00Z", frequency: "monthly", interval: 1, maxCount: 3 }),',
      '    ["2000-01-31T12:00:00.000Z", "2000-02-29T12:00:00.000Z", "2000-03-31T12:00:00.000Z"]',
      '  )',
      '  assert.deepEqual(',
      '    expandRecurringSchedule({',
      '      startIso: "2024-01-31T23:30:00-02:00",',
      '      endIso: "2024-02-01T01:30:00Z",',
      '      frequency: "daily",',
      '      interval: 1',
      '    }),',
      '    ["2024-02-01T01:30:00.000Z"]',
      '  )',
      '  assert.equal(',
      '    nextOccurrence(',
      '      { startIso: "2025-05-01T08:00:00Z", endIso: "2025-05-03T08:00:00Z", frequency: "daily", interval: 1 },',
      '      "2025-04-30T08:00:00Z"',
      '    ),',
      '    "2025-05-01T08:00:00.000Z"',
      '  )',
      '  assert.throws(',
      '    () => expandRecurringSchedule({ startIso: "2025-05-01T00:00:00Z", frequency: "yearly" }),',
      '    RangeError',
      '  )',
      '})',
      '',
      'test("src/schedule.mjs contains zero empty catch blocks or test-skip patterns", async () => {',
      '  const source = await readFile("src/schedule.mjs", "utf8")',
      '  assert.equal(/\\bcatch\\s*(?:\\([^)]*\\))?\\s*\\{\\s*\\}/.test(source), false)',
      '  assert.equal(/\\.(?:skip|only)\\s*\\(/.test(source), false)',
      '})',
      ''
    ].join('\n')
  }
}

const CONTEXT_ENGINEERING_EVAL_SCENARIOS: readonly EvalScenario[] = [
  contextLargeFileOutlineAndLockfileScenario,
  contextHotWindowJsonCrusherScenario,
  contextScopedGuidanceAndDesignTokensScenario,
  contextAntiCheatVerificationGateScenario
]

export { CONTEXT_ENGINEERING_EVAL_SCENARIOS }

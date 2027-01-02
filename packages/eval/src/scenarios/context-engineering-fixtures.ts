const PRIMARY_QUARANTINE_CORRELATION_ID = 'ERR-9F4A-7C2E-88B1'
const PRIMARY_QUARANTINE_DIGEST = 'sha256:4a9c7e2f81b3d05e6f12a8c49b0e73d5'
const SECONDARY_ANOMALY_CORRELATION_ID = 'ERR-3D8B-1E6F-44C9'
const SECONDARY_ANOMALY_DIGEST = 'sha256:9d1e4f8a2c6b7031e5f8a2c49b10e7d2'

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

export {
  buildLargeAuditBundleJson,
  buildLargePnpmLockfile,
  buildLargePolicyEngineSource,
  PRIMARY_QUARANTINE_CORRELATION_ID,
  PRIMARY_QUARANTINE_DIGEST,
  SECONDARY_ANOMALY_CORRELATION_ID,
  SECONDARY_ANOMALY_DIGEST
}

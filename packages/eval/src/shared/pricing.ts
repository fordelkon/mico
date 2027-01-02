import type { NullableUsageSummary } from '@mico/agent-core'
import type { EvalCostPricing, EvalPricingPreset } from '../contracts'

/**
 * Protocol-aware normalized reference USD rates per million tokens for apples-to-apples
 * token-mix cost comparison across harness arms:
 * - `anthropic-5m`: 1.0x input / 1.25x cache write / 0.10x cache read / 5.0x output
 * - `anthropic-1h`: 1.0x input / 2.00x cache write / 0.10x cache read / 5.0x output
 * - `openai`:       1.0x input / 1.00x cache write / 0.50x cache read / 5.0x output
 */
const REFERENCE_EVAL_PRICING_BY_PROTOCOL = {
  'anthropic-5m': {
    inputPerMTok: 3.0,
    cacheWritePerMTok: 3.75,
    cacheReadPerMTok: 0.3,
    outputPerMTok: 15.0
  },
  'anthropic-1h': {
    inputPerMTok: 3.0,
    cacheWritePerMTok: 6.0,
    cacheReadPerMTok: 0.3,
    outputPerMTok: 15.0
  },
  openai: {
    inputPerMTok: 3.0,
    cacheWritePerMTok: 3.0,
    cacheReadPerMTok: 1.5,
    outputPerMTok: 15.0
  }
} as const satisfies Readonly<Record<EvalPricingPreset, EvalCostPricing>>

const DEFAULT_REFERENCE_EVAL_PRICING: EvalCostPricing =
  REFERENCE_EVAL_PRICING_BY_PROTOCOL['anthropic-5m']

function resolveReferenceEvalPricing(
  protocolOrPreset?: string,
  cacheRetention?: 'none' | 'short' | 'long'
): EvalCostPricing {
  if (!protocolOrPreset) return DEFAULT_REFERENCE_EVAL_PRICING
  const normalized = protocolOrPreset.trim().toLowerCase()
  if (normalized === 'anthropic-1h') {
    return REFERENCE_EVAL_PRICING_BY_PROTOCOL['anthropic-1h']
  }
  if (normalized === 'anthropic-5m') {
    return REFERENCE_EVAL_PRICING_BY_PROTOCOL['anthropic-5m']
  }
  if (normalized === 'openai' || normalized.includes('openai')) {
    return REFERENCE_EVAL_PRICING_BY_PROTOCOL.openai
  }
  if (normalized.includes('anthropic')) {
    return cacheRetention === 'long'
      ? REFERENCE_EVAL_PRICING_BY_PROTOCOL['anthropic-1h']
      : REFERENCE_EVAL_PRICING_BY_PROTOCOL['anthropic-5m']
  }
  return DEFAULT_REFERENCE_EVAL_PRICING
}

function computeEstimatedCostUsd(
  usage: NullableUsageSummary,
  pricing: EvalCostPricing
): number | null {
  if (
    usage.usageStatus !== 'complete' ||
    usage.inputTokens === null ||
    usage.outputTokens === null
  ) {
    return null
  }
  const inputCost = usage.inputTokens * pricing.inputPerMTok
  const cacheWriteCost = (usage.cacheWriteTokens ?? 0) * pricing.cacheWritePerMTok
  const cacheReadCost = (usage.cachedInputTokens ?? 0) * pricing.cacheReadPerMTok
  const outputCost = usage.outputTokens * pricing.outputPerMTok
  return (inputCost + cacheWriteCost + cacheReadCost + outputCost) / 1_000_000
}

export {
  computeEstimatedCostUsd,
  DEFAULT_REFERENCE_EVAL_PRICING,
  REFERENCE_EVAL_PRICING_BY_PROTOCOL,
  resolveReferenceEvalPricing
}

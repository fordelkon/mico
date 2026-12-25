import type { ModelPricing } from '@shared/data/schemas/provider'

import type { CatalogModel } from './provider-library'

const compactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })

function formatCompactTokens(tokens: number): string {
  return compactTokens.format(tokens)
}

function formatPriceNumber(price: number): string {
  if (price === 0) return '0'
  if (price >= 10) return Number(price.toFixed(2)).toString()
  if (price >= 1) return Number(price.toFixed(2)).toString()
  return Number(price.toFixed(4)).toString()
}

function formatModelPricingHint(pricing?: ModelPricing): string | null {
  if (!pricing) return null
  const { inputPerMTok, outputPerMTok } = pricing
  if (inputPerMTok !== undefined && outputPerMTok !== undefined) {
    return `$${formatPriceNumber(inputPerMTok)}/$${formatPriceNumber(outputPerMTok)}`
  }
  if (inputPerMTok !== undefined) return `$${formatPriceNumber(inputPerMTok)} in`
  if (outputPerMTok !== undefined) return `$${formatPriceNumber(outputPerMTok)} out`
  return null
}

function hasCustomSamplingOrAdvancedParams(model: Pick<CatalogModel, 'parameters'>): boolean {
  const params = model.parameters
  if (!params) return false
  return Boolean(
    params.temperature !== undefined ||
      params.topP !== undefined ||
      params.topK !== undefined ||
      params.frequencyPenalty !== undefined ||
      params.presencePenalty !== undefined ||
      (params.stopSequences && params.stopSequences.length > 0) ||
      params.seed !== undefined ||
      params.useMaxCompletionTokens !== undefined ||
      params.thinkingBudget !== undefined ||
      (params.customHeaders && Object.keys(params.customHeaders).length > 0) ||
      (params.extraBody && Object.keys(params.extraBody).length > 0)
  )
}

function modelSummaryParts(model: CatalogModel): string[] {
  const params = model.parameters
  const details: string[] = []
  if (model.name !== model.modelId) details.push(model.modelId)
  if (params?.contextWindow) details.push(`${compactTokens.format(params.contextWindow)} context`)
  if (params?.maxTokens) details.push(`${compactTokens.format(params.maxTokens)} output`)
  if (params?.temperature !== undefined) details.push(`Temperature ${params.temperature}`)
  if (params?.topP !== undefined) details.push(`Top P ${params.topP}`)
  if (params?.thinkingBudget !== undefined) {
    details.push(`${compactTokens.format(params.thinkingBudget)} budget`)
  }
  const pricingHint = formatModelPricingHint(model.pricing)
  if (pricingHint) details.push(pricingHint)
  return details
}

function formatModelSummary(model: CatalogModel): string {
  return modelSummaryParts(model).join(', ')
}

export {
  formatCompactTokens,
  formatModelPricingHint,
  formatModelSummary,
  hasCustomSamplingOrAdvancedParams,
  modelSummaryParts
}

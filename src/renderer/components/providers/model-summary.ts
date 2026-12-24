import type { CatalogModel } from './provider-library'

const compactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })

function modelSummaryParts(model: CatalogModel): string[] {
  const { contextWindow, maxTokens, temperature } = model.parameters ?? {}
  const details: string[] = []
  if (model.name !== model.modelId) details.push(model.modelId)
  if (contextWindow) details.push(`${compactTokens.format(contextWindow)} context`)
  if (maxTokens) details.push(`${compactTokens.format(maxTokens)} output`)
  if (temperature !== undefined) details.push(`Temperature ${temperature}`)
  return details
}

function formatModelSummary(model: CatalogModel): string {
  return modelSummaryParts(model).join(', ')
}

export { formatModelSummary, modelSummaryParts }

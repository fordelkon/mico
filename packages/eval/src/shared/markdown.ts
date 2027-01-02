function escapeMarkdownCell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replaceAll('\r', ' ').replaceAll('|', '\\|')
}

function formatPct(value: number | null): string {
  return value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`
}

function formatNum(value: number | null, digits = 1): string {
  return value === null ? 'n/a' : value.toFixed(digits)
}

function formatSigned(value: number | null, digits = 1): string {
  if (value === null) return 'n/a'
  const sign = value > 0 ? '+' : ''
  return `${sign}${value.toFixed(digits)}`
}

function formatUsd(value: number | null): string {
  return value === null ? 'n/a' : `$${value.toFixed(4)}`
}

function formatSignedUsd(value: number | null): string {
  if (value === null) return 'n/a'
  if (value > 0) return `+$${value.toFixed(4)}`
  if (value < 0) return `-$${Math.abs(value).toFixed(4)}`
  return `$${(0).toFixed(4)}`
}

function formatRatio(value: number | null): string {
  return value === null ? 'n/a' : `${value.toFixed(2)}x`
}

function formatShortHash(hash: string, length = 12): string {
  return hash.slice(0, length)
}

export {
  escapeMarkdownCell,
  formatNum,
  formatPct,
  formatRatio,
  formatShortHash,
  formatSigned,
  formatSignedUsd,
  formatUsd
}

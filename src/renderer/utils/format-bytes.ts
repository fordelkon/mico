import { utf8ByteLength } from '@mico/protocol'

function formatCompactBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes.toLocaleString('en-US')} B`
  const kilobytes = bytes / 1024
  const rounded = kilobytes >= 100 ? Math.round(kilobytes) : Number(kilobytes.toFixed(1))
  return `${rounded.toLocaleString('en-US')} KB`
}

function formatExactBytes(bytes: number): string {
  return `${bytes.toLocaleString('en-US')} ${bytes === 1 ? 'byte' : 'bytes'}`
}

export { formatCompactBytes, formatExactBytes, utf8ByteLength }

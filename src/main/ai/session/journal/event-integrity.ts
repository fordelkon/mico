import { createHash } from 'node:crypto'

function assertPayloadDigest(row: { payload_json: string; payload_digest: string }): void {
  if (digest(row.payload_json) !== row.payload_digest)
    throw new Error('Runtime event payload digest does not match its stored value.')
}
function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export { assertPayloadDigest, digest }

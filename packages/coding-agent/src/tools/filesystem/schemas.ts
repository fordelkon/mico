import * as z from 'zod'
import { MAX_WRITE_BYTES } from '../contract/limits'
import { EXPECTED_HASH_PATTERN } from './file-content-tracker'

function filePathSchema(message?: string) {
  return z
    .string()
    .min(1)
    .max(4_096)
    .refine((value) => !value.includes('\0'), message)
}

const ExpectedHashSchema = z
  .string()
  .regex(
    EXPECTED_HASH_PATTERN,
    'expected_hash must be a 16-64 character hexadecimal SHA-256 prefix or digest.'
  )
  .optional()
  .describe(
    'Optional 16-64 hex SHA-256 prefix or full digest of the expected file contents for optimistic compare-and-swap.'
  )

function writeContentSchema(message?: string) {
  return z
    .string()
    .refine(
      (value) =>
        value.length * 3 <= MAX_WRITE_BYTES || Buffer.byteLength(value, 'utf8') <= MAX_WRITE_BYTES,
      message
    )
}

export { ExpectedHashSchema, filePathSchema, writeContentSchema }

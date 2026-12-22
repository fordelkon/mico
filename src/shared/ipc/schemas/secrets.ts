import * as z from 'zod'

const MAX_SECRETS = 64

const SecretNameSchema = z
  .string()
  .trim()
  .min(1, 'Enter a secret name.')
  .max(64, 'Secret name must be 64 characters or fewer.')
  .regex(
    /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/,
    'Start with a letter or underscore. Use only letters, numbers, periods, hyphens, or underscores.'
  )

const SecretDescriptionSchema = z.string().trim().max(160).default('')

const SecretValueSchema = z
  .string()
  .min(1, 'Enter a secret value.')
  .max(8192, 'Secret value is too large.')

const SecretEntrySchema = z.strictObject({
  id: z.uuid(),
  name: SecretNameSchema,
  description: SecretDescriptionSchema,
  hint: z.string().max(32),
  updatedAt: z.number().int().nonnegative()
})

const SecretRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({
    action: z.literal('save'),
    id: z.uuid().optional(),
    name: SecretNameSchema,
    description: SecretDescriptionSchema,
    value: SecretValueSchema
  }),
  z.strictObject({
    action: z.literal('remove'),
    id: z.uuid()
  })
])

const SecretViewSchema = z.strictObject({
  encryptionAvailable: z.boolean(),
  entries: z.array(SecretEntrySchema).max(MAX_SECRETS)
})

type SecretEntry = z.output<typeof SecretEntrySchema>
type SecretRequest = z.output<typeof SecretRequestSchema>
type SecretView = z.output<typeof SecretViewSchema>

export {
  MAX_SECRETS,
  SecretDescriptionSchema,
  SecretEntrySchema,
  SecretNameSchema,
  SecretRequestSchema,
  SecretValueSchema,
  SecretViewSchema,
  type SecretEntry,
  type SecretRequest,
  type SecretView
}

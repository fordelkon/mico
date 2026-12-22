import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app, safeStorage } from 'electron'
import * as z from 'zod'
import { JsonDocument } from '@main/data/atomic-json'
import {
  MAX_SECRETS,
  SecretDescriptionSchema,
  SecretNameSchema,
  type SecretEntry,
  type SecretRequest,
  type SecretView
} from '@shared/ipc/schemas/secrets'

const StoredSecretSchema = z.strictObject({
  id: z.uuid(),
  name: SecretNameSchema,
  description: SecretDescriptionSchema,
  hint: z.string().max(32),
  ciphertext: z.string().min(1),
  updatedAt: z.number().int().nonnegative()
})

const VaultSchema = z.strictObject({
  version: z.literal(1),
  entries: z.array(StoredSecretSchema).max(MAX_SECRETS).default([])
})

type VaultDocument = z.output<typeof VaultSchema>

interface SecretsDependencies {
  getUserDataDir: () => string
  isEncryptionAvailable: () => boolean
  encryptString: (value: string) => Buffer
}

const defaultDependencies: SecretsDependencies = {
  getUserDataDir: () => app.getPath('userData'),
  isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
  encryptString: (value) => safeStorage.encryptString(value)
}

let cachedVault: { path: string; promise: Promise<JsonDocument<VaultDocument>> } | undefined

async function openVault(userDataDir: string): Promise<JsonDocument<VaultDocument>> {
  const filePath = join(userDataDir, 'secrets.json')
  if (cachedVault?.path !== filePath) {
    const promise = (async () => {
      let parsed: VaultDocument = { version: 1, entries: [] }
      try {
        const raw = await readFile(filePath, 'utf8')
        parsed = VaultSchema.parse(JSON.parse(raw))
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
          console.warn('Could not read secrets vault. Starting from an empty view.')
        }
      }
      return new JsonDocument(filePath, parsed, { mode: 0o600 })
    })().catch((error) => {
      if (cachedVault?.path === filePath) cachedVault = undefined
      throw error
    })
    cachedVault = { path: filePath, promise }
  }
  return cachedVault.promise
}

function makeHint(secret: string): string {
  const trimmed = secret.trim()
  if (trimmed.length <= 4) return '••••'
  return `••••${trimmed.slice(-4)}`
}

function toView(vault: VaultDocument, encryptionAvailable: boolean): SecretView {
  const entries: SecretEntry[] = vault.entries
    .map(({ id, name, description, hint, updatedAt }) => ({
      id,
      name,
      description,
      hint,
      updatedAt
    }))
    .sort((left, right) => left.name.localeCompare(right.name))
  return { encryptionAvailable, entries }
}

async function manageSecrets(
  request: SecretRequest,
  dependencies: SecretsDependencies = defaultDependencies
): Promise<SecretView> {
  const encryptionAvailable = dependencies.isEncryptionAvailable()
  const vault = await openVault(dependencies.getUserDataDir())

  if (request.action === 'list') {
    return toView(vault.value, encryptionAvailable)
  }

  if (request.action === 'remove') {
    const next = await vault.update((current) => ({
      ...current,
      entries: current.entries.filter((entry) => entry.id !== request.id)
    }))
    return toView(next, encryptionAvailable)
  }

  if (!encryptionAvailable) {
    throw new Error(
      'OS credential encryption is unavailable on this device. Mico does not store secrets in plain text.'
    )
  }

  const ciphertext = dependencies.encryptString(request.value).toString('base64')
  const hint = makeHint(request.value)
  const now = Date.now()

  const next = await vault.update((current) => {
    const existingById = request.id
      ? current.entries.find((entry) => entry.id === request.id)
      : undefined
    const duplicateName = current.entries.find(
      (entry) =>
        entry.name.toLowerCase() === request.name.toLowerCase() && entry.id !== existingById?.id
    )
    if (duplicateName) {
      throw new Error(`A secret named “${request.name}” already exists.`)
    }
    const targetId = existingById?.id ?? randomUUID()
    const remaining = current.entries.filter((entry) => entry.id !== targetId)
    if (remaining.length >= MAX_SECRETS) {
      throw new Error(
        `You can store up to ${MAX_SECRETS} secrets. Remove one before adding another.`
      )
    }
    return {
      ...current,
      entries: [
        ...remaining,
        {
          id: targetId,
          name: request.name,
          description: request.description,
          hint,
          ciphertext,
          updatedAt: now
        }
      ]
    }
  })

  return toView(next, encryptionAvailable)
}

export { manageSecrets, type SecretsDependencies }

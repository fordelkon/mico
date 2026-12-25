import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { JsonDocument } from '@main/data/atomic-json'
import {
  MAX_SECRETS,
  type SecretConsumer,
  SecretDescriptionSchema,
  type SecretEntry,
  SecretNameSchema,
  type SecretRequest,
  type SecretView
} from '@shared/ipc/schemas/secrets'
import { app, safeStorage } from 'electron'
import * as z from 'zod'

const ENCRYPTED_PREFIX = 'enc:v1:'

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

interface SecretResolver {
  isEncryptionAvailable(): boolean
  resolve(secretId: string): string | null
}

interface SecretCodec {
  isEncryptionAvailable(): boolean
  encrypt(plaintext: string): string
  decrypt(stored: string): string
}

interface SecretVaultDependencies {
  getUserDataDir: () => string
  isEncryptionAvailable: () => boolean
  encryptString: (value: string) => Buffer
  decryptString: (buffer: Buffer) => string
}

const defaultVaultDependencies: SecretVaultDependencies = {
  getUserDataDir: () => app.getPath('userData'),
  isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
  encryptString: (value) => safeStorage.encryptString(value),
  decryptString: (buffer) => safeStorage.decryptString(buffer)
}

interface ManageSecretOptions {
  getConsumers?: (secretId: string) => SecretConsumer[]
  onSecretChanged?: (secretId: string) => void
}

function makeHint(secret: string): string {
  const trimmed = secret.trim()
  if (trimmed.length <= 4) return '••••'
  return `••••${trimmed.slice(-4)}`
}

class SecretVault implements SecretResolver, SecretCodec {
  private document?: JsonDocument<VaultDocument>
  private initPromise?: Promise<JsonDocument<VaultDocument>>

  constructor(private readonly dependencies: SecretVaultDependencies = defaultVaultDependencies) {}

  isEncryptionAvailable(): boolean {
    return this.dependencies.isEncryptionAvailable()
  }

  async initialize(): Promise<void> {
    await this.openDocument()
  }

  encrypt(plaintext: string): string {
    if (!this.isEncryptionAvailable()) {
      throw new Error('Could not encrypt a provider API key. Unlock your keychain and retry.')
    }
    return `${ENCRYPTED_PREFIX}${this.dependencies.encryptString(plaintext).toString('base64')}`
  }

  decrypt(stored: string): string {
    if (!stored.startsWith(ENCRYPTED_PREFIX)) return stored
    if (!this.isEncryptionAvailable()) {
      throw new Error(
        'OS credential decryption is unavailable on this device. Unlock your keychain or re-enter your API key.'
      )
    }
    const encoded = stored.slice(ENCRYPTED_PREFIX.length)
    return this.dependencies.decryptString(Buffer.from(encoded, 'base64'))
  }

  resolve(secretId: string): string | null {
    const doc = this.document
    if (!doc) return null
    const entry = doc.value.entries.find((item) => item.id === secretId)
    if (!entry) return null
    if (!this.isEncryptionAvailable()) {
      throw new Error(
        'OS credential decryption is unavailable on this device. Unlock your keychain to use saved secrets.'
      )
    }
    return this.dependencies.decryptString(Buffer.from(entry.ciphertext, 'base64'))
  }

  async manage(request: SecretRequest, options?: ManageSecretOptions): Promise<SecretView> {
    const encryptionAvailable = this.isEncryptionAvailable()
    const vault = await this.openDocument()

    if (request.action === 'list') {
      return this.toView(vault.value, encryptionAvailable, options?.getConsumers)
    }

    if (request.action === 'remove') {
      const next = await vault.update((current) => ({
        ...current,
        entries: current.entries.filter((entry) => entry.id !== request.id)
      }))
      options?.onSecretChanged?.(request.id)
      return this.toView(next, encryptionAvailable, options?.getConsumers)
    }

    if (!encryptionAvailable) {
      throw new Error(
        'OS credential encryption is unavailable on this device. Mico does not store secrets in plain text.'
      )
    }

    const ciphertext = this.dependencies.encryptString(request.value).toString('base64')
    const hint = makeHint(request.value)
    const now = Date.now()
    let savedId = request.id ?? ''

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
      savedId = targetId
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

    if (savedId) options?.onSecretChanged?.(savedId)
    return this.toView(next, encryptionAvailable, options?.getConsumers)
  }

  private async openDocument(): Promise<JsonDocument<VaultDocument>> {
    if (this.document) return this.document
    if (!this.initPromise) {
      const filePath = join(this.dependencies.getUserDataDir(), 'secrets.json')
      this.initPromise = (async () => {
        let parsed: VaultDocument = { version: 1, entries: [] }
        try {
          const raw = await readFile(filePath, 'utf8')
          parsed = VaultSchema.parse(JSON.parse(raw))
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
            console.warn('Could not read secrets vault. Starting from an empty view.')
          }
        }
        const doc = new JsonDocument(filePath, parsed, { mode: 0o600 })
        this.document = doc
        return doc
      })().catch((error) => {
        this.initPromise = undefined
        throw error
      })
    }
    return this.initPromise
  }

  private toView(
    vault: VaultDocument,
    encryptionAvailable: boolean,
    getConsumers?: (secretId: string) => SecretConsumer[]
  ): SecretView {
    const entries: SecretEntry[] = vault.entries
      .map(({ id, name, description, hint, updatedAt }) => {
        const entry: SecretEntry = {
          id,
          name,
          description,
          hint,
          updatedAt
        }
        if (getConsumers) {
          const usedBy = getConsumers(id)
          if (usedBy.length > 0) entry.usedBy = usedBy.slice(0, 64)
        }
        return entry
      })
      .sort((left, right) => left.name.localeCompare(right.name))
    return { encryptionAvailable, entries }
  }
}

export {
  ENCRYPTED_PREFIX,
  type ManageSecretOptions,
  type SecretCodec,
  type SecretResolver,
  SecretVault,
  type SecretVaultDependencies
}

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SecretVault } from './secret-vault'

describe('SecretVault', () => {
  const dirs: string[] = []

  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  async function createVault(encryptionAvailable = true): Promise<SecretVault> {
    const dir = await mkdtemp(join(tmpdir(), 'mico-vault-'))
    dirs.push(dir)
    const vault = new SecretVault({
      secretsFile: join(dir, 'secrets.json'),
      isEncryptionAvailable: () => encryptionAvailable,
      encryptString: (value) => Buffer.from(`enc:${value}`, 'utf8'),
      decryptString: (buffer) => {
        const text = buffer.toString('utf8')
        if (!text.startsWith('enc:')) throw new Error('Corrupt ciphertext')
        return text.slice(4)
      }
    })
    await vault.initialize()
    return vault
  }

  it('user saves, resolves, rotates, and removes a secret when encryption works, then consumers and hooks stay synced', async () => {
    const vault = await createVault(true)
    const changed = vi.fn<(secretId: string) => void>()

    const created = await vault.manage(
      {
        action: 'save',
        name: 'OPENROUTER_KEY',
        description: 'OpenRouter API token',
        value: 'sk-or-secret-9876'
      },
      { onSecretChanged: changed }
    )
    const entry = created.entries[0]
    expect(entry?.hint).toBe('••••9876')
    expect(vault.resolve(entry.id)).toBe('sk-or-secret-9876')
    expect(changed).toHaveBeenCalledWith(entry.id)

    const listed = await vault.manage(
      { action: 'list' },
      {
        getConsumers: (id) =>
          id === entry.id ? [{ kind: 'provider', id: 'custom-1', name: 'OpenRouter' }] : []
      }
    )
    expect(listed.entries[0]?.usedBy).toEqual([
      { kind: 'provider', id: 'custom-1', name: 'OpenRouter' }
    ])

    await vault.manage(
      {
        action: 'save',
        id: entry.id,
        name: 'OPENROUTER_KEY',
        description: 'Rotated token',
        value: 'sk-or-rotated-1111'
      },
      { onSecretChanged: changed }
    )
    expect(vault.resolve(entry.id)).toBe('sk-or-rotated-1111')

    await vault.manage({ action: 'remove', id: entry.id }, { onSecretChanged: changed })
    expect(vault.resolve(entry.id)).toBeNull()
  })

  it('user encrypts and decrypts inline keys when keychain is available, then legacy plain strings still decrypt', async () => {
    const vault = await createVault(true)
    const encrypted = vault.encrypt('sk-inline-key')
    expect(vault.isEncrypted(encrypted)).toBe(true)
    expect(vault.isEncrypted('legacy-plain-key')).toBe(false)
    expect(encrypted.startsWith('enc:v1:')).toBe(true)
    expect(vault.decrypt(encrypted)).toBe('sk-inline-key')
    expect(vault.decrypt('legacy-plain-key')).toBe('legacy-plain-key')
    const prefixedKey = 'enc:v1:manual-key'
    expect(vault.isEncrypted(prefixedKey)).toBe(true)
    const protectedKey = vault.encrypt(prefixedKey)
    expect(vault.isEncrypted(protectedKey)).toBe(true)
    expect(protectedKey).not.toBe(prefixedKey)
    expect(vault.decrypt(protectedKey)).toBe(prefixedKey)
  })

  it('user saves a manual key when the keychain is locked, then plaintext storage is refused', async () => {
    const vault = await createVault(false)
    expect(() => vault.encrypt('sk-inline-key')).toThrow(/unlock/i)
  })
})

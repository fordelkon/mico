import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { manageSecrets, type SecretsDependencies } from './secrets'

describe('manageSecrets', () => {
  let userDataDir = ''
  let encryptionAvailable = true
  let dependencies: SecretsDependencies

  beforeEach(async () => {
    userDataDir = await mkdtemp(join(tmpdir(), 'mico-secrets-test-'))
    encryptionAvailable = true
    dependencies = {
      getUserDataDir: () => userDataDir,
      isEncryptionAvailable: () => encryptionAvailable,
      encryptString: (value) => Buffer.from(`enc:${value}`, 'utf8')
    }
  })

  afterEach(async () => {
    await rm(userDataDir, { recursive: true, force: true })
  })

  it('user saves and removes a secret when OS encryption is available, then values stay encrypted and omitted from listings', async () => {
    const initial = await manageSecrets({ action: 'list' }, dependencies)
    expect(initial).toEqual({ encryptionAvailable: true, entries: [] })

    const saved = await manageSecrets(
      {
        action: 'save',
        name: 'GITHUB_TOKEN',
        description: 'CLI release token',
        value: 'ghp_1234567890abcdef'
      },
      dependencies
    )
    expect(saved.entries).toHaveLength(1)
    expect(saved.entries[0]).toMatchObject({
      name: 'GITHUB_TOKEN',
      description: 'CLI release token',
      hint: '••••cdef'
    })

    const rawFile = await readFile(join(userDataDir, 'secrets.json'), 'utf8')
    expect(rawFile).not.toContain('ghp_1234567890abcdef')

    await expect(
      manageSecrets(
        {
          action: 'save',
          name: 'github_token',
          description: '',
          value: 'ghp_duplicate'
        },
        dependencies
      )
    ).rejects.toThrow('already exists')

    const afterRemove = await manageSecrets(
      { action: 'remove', id: saved.entries[0].id },
      dependencies
    )
    expect(afterRemove.entries).toEqual([])
  })

  it('user tries to save a secret when OS encryption is unavailable, then saving fails without storing plaintext', async () => {
    encryptionAvailable = false
    const view = await manageSecrets({ action: 'list' }, dependencies)
    expect(view.encryptionAvailable).toBe(false)

    await expect(
      manageSecrets(
        {
          action: 'save',
          name: 'API_KEY',
          description: '',
          value: 'secret-value'
        },
        dependencies
      )
    ).rejects.toThrow('encryption is unavailable')
  })
})

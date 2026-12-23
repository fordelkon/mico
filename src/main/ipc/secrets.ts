import { app, safeStorage } from 'electron'
import {
  SecretVault,
  type ManageSecretOptions,
  type SecretVaultDependencies
} from '@main/security/secret-vault'
import type { SecretRequest, SecretView } from '@shared/ipc/schemas/secrets'

interface SecretsDependencies {
  getUserDataDir: () => string
  isEncryptionAvailable: () => boolean
  encryptString: (value: string) => Buffer
  decryptString?: (buffer: Buffer) => string
}

const defaultDependencies: SecretsDependencies = {
  getUserDataDir: () => app.getPath('userData'),
  isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
  encryptString: (value) => safeStorage.encryptString(value),
  decryptString: (buffer) => safeStorage.decryptString(buffer)
}

let cachedVault: { path: string; vault: SecretVault } | undefined

function getVault(dependencies: SecretsDependencies): SecretVault {
  const dir = dependencies.getUserDataDir()
  const vaultDeps: SecretVaultDependencies = {
    getUserDataDir: dependencies.getUserDataDir,
    isEncryptionAvailable: dependencies.isEncryptionAvailable,
    encryptString: dependencies.encryptString,
    decryptString: dependencies.decryptString ?? ((buffer) => safeStorage.decryptString(buffer))
  }
  if (dependencies === defaultDependencies) {
    if (cachedVault?.path !== dir) {
      cachedVault = { path: dir, vault: new SecretVault(vaultDeps) }
    }
    return cachedVault.vault
  }
  return new SecretVault(vaultDeps)
}

function manageSecrets(
  request: SecretRequest,
  dependencies: SecretsDependencies = defaultDependencies,
  options?: ManageSecretOptions
): Promise<SecretView> {
  return getVault(dependencies).manage(request, options)
}

export { manageSecrets, type SecretsDependencies }

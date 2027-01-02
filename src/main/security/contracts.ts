export interface SecretResolver {
  isEncryptionAvailable(): boolean
  resolve(secretId: string): string | null
}

export interface SecretCodec {
  isEncryptionAvailable(): boolean
  isEncrypted(stored: string): boolean
  encrypt(plaintext: string): string
  decrypt(stored: string): string
}

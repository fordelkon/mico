/**
 * `@mico/coding-agent/sandbox` — Pure leaf OS sandbox / toolchain discovery and
 * secret redaction helpers for desktop settings and IPC handlers without loading
 * the agent runtime or session orchestration layers.
 */

export type { SandboxPosture } from './governance/sandbox/sandbox-posture'
export { redactSecrets, type SecretRedactionResult } from './governance/security/secret-redactor'
export { resolveActiveBashSandbox, resolveSandboxPosture } from './tools/operations/process/bash'
export { discoverLocalToolchains } from './tools/operations/toolchains/discovery'

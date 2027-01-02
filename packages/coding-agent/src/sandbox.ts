/**
 * `@mico/coding-agent/sandbox` — Pure leaf OS sandbox / toolchain discovery and
 * secret redaction helpers for desktop settings and IPC handlers without loading
 * the agent runtime or session orchestration layers.
 */

export { redactSecrets } from './governance/security/secret-redactor'
export { resolveActiveBashSandbox } from './tools/operations/bash'
export { discoverLocalToolchains } from './tools/operations/toolchains/discovery'

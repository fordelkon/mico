import type { SandboxMode, SandboxNetworkPolicy } from '@mico/protocol'
import type { SandboxPosture } from '../../governance/sandbox-posture'
import type { ActiveBashSandbox } from '../../ports/tool-contract'
import { resolveSandboxPosture } from '../../tools/operations/bash'

interface EffectiveSandboxPostureInput {
  readonly sandboxPosture?: SandboxPosture
  readonly activeSandbox?: ActiveBashSandbox
  readonly sandboxMode?: SandboxMode
  readonly networkPolicy?: SandboxNetworkPolicy
  readonly allowlistDomains?: readonly string[]
  readonly deniedReadPaths?: readonly string[]
}

/** Merge explicit sandbox overrides onto an existing posture, or resolve one on demand. */
function resolveEffectiveSandboxPosture(
  input: EffectiveSandboxPostureInput
): SandboxPosture | undefined {
  const {
    sandboxPosture,
    activeSandbox,
    sandboxMode,
    networkPolicy,
    allowlistDomains,
    deniedReadPaths
  } = input
  if (sandboxPosture !== undefined) {
    return {
      ...sandboxPosture,
      mode: sandboxMode ?? sandboxPosture.mode,
      networkPolicy: networkPolicy ?? sandboxPosture.networkPolicy,
      allowlistDomains:
        allowlistDomains !== undefined ? [...allowlistDomains] : sandboxPosture.allowlistDomains
    }
  }
  if (sandboxMode === undefined && networkPolicy === undefined) return undefined
  return resolveSandboxPosture({
    sandbox: activeSandbox ?? 'auto',
    sandboxMode,
    networkPolicy,
    allowlistDomains,
    deniedReadPaths
  })
}

export { resolveEffectiveSandboxPosture }

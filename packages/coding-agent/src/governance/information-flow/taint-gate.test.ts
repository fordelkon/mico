import { describe, expect, it } from 'vitest'

import { evaluateIfcSinkPolicy, observeIfcTaintUpdate } from './ifc-sink-policy'
import type { SandboxPosture } from '../sandbox/sandbox-posture'
import {
  createInitialScopedTaintState,
  declassifyOnHumanBoundary,
  evaluateTaintSinkGate,
  observeTaintAfterTool
} from './taint-gate'

const KERNEL_CONTAINED_POSTURE: SandboxPosture = {
  engine: 'seatbelt',
  mode: 'workspace-write',
  networkPolicy: 'deny',
  failClosed: true,
  allowlistDomains: [],
  inWorktree: false
}

const PROXY_CONTAINED_POSTURE: SandboxPosture = {
  engine: 'bwrap',
  mode: 'workspace-write',
  networkPolicy: 'allowlist-proxy',
  failClosed: true,
  allowlistDomains: ['registry.npmjs.org'],
  inWorktree: true
}

const UNRESTRICTED_POSTURE: SandboxPosture = {
  engine: 'seatbelt',
  mode: 'workspace-write',
  networkPolicy: 'unrestricted',
  failClosed: false,
  allowlistDomains: [],
  inWorktree: false
}

describe('scoped taint gate', () => {
  it.each([
    ['inbound', undefined, 'ask', true],
    ['outbound', 'ask', 'ask', false],
    ['both', 'ask', 'ask', true],
    ['none', undefined, 'allow', false]
  ] as const)(
    'user runs a %s shell command when dual-tainted, then session and replay apply their own observation windows',
    (bashNetworkDirection, sessionAction, replayDecision, ingestsOutput) => {
      const facts = { toolName: 'Bash', bashNetworkDirection }
      const session = evaluateTaintSinkGate({
        ...facts,
        taint: { sensitivityTier: 'workspace_source', untrustedExternalIngested: true }
      })
      const replay = evaluateIfcSinkPolicy({
        ...facts,
        taint: { privateDataRead: true, untrustedExternalIngested: true }
      })
      expect(session?.action).toBe(sessionAction)
      expect(replay.decision).toBe(replayDecision)

      const observed = observeTaintAfterTool({
        ...facts,
        taint: createInitialScopedTaintState(),
        isLocalReadBash: true
      })
      expect(observed.sensitivityTier).toBe('workspace_source')
      expect(observed.untrustedExternalIngested).toBe(ingestsOutput)
      expect(observed.untrustedOrigin).toBe(ingestsOutput ? 'bash:inbound' : undefined)
      expect(observeIfcTaintUpdate(facts)).toEqual(
        bashNetworkDirection === 'none' ? {} : { untrustedExternalIngested: true }
      )
    }
  )

  it('user saves a guardrail when only external input was read, then both gates block', () => {
    const facts = { toolName: 'RememberMemory', memoryEnforcement: 'hard_guardrail' }
    expect(
      evaluateTaintSinkGate({
        ...facts,
        taint: { sensitivityTier: 'none', untrustedExternalIngested: true }
      })?.action
    ).toBe('block')
    expect(
      evaluateIfcSinkPolicy({
        ...facts,
        taint: { privateDataRead: false, untrustedExternalIngested: true }
      }).decision
    ).toBe('block')
  })

  it('user runs local scripts under secret and untrusted taint when network is kernel-contained, then taint gate does not prompt', () => {
    const afterSecret = observeTaintAfterTool({
      taint: createInitialScopedTaintState(),
      toolName: 'Read',
      operation: { kind: 'file-read', path: '.env' },
      isSensitiveCredentialRead: true,
      turnId: 'turn-1'
    })
    const dualTainted = observeTaintAfterTool({
      taint: afterSecret,
      toolName: 'CallMcpTool',
      isOpenWorldMcp: true,
      untrustedOrigin: 'mcp:web:fetch',
      turnId: 'turn-1'
    })

    expect(dualTainted.sensitivityTier).toBe('sensitive_secret')
    expect(dualTainted.untrustedExternalIngested).toBe(true)

    // Network-contained Seatbelt (deny) and bwrap (allowlist-proxy) do not false-positive prompt.
    expect(
      evaluateTaintSinkGate({
        taint: dualTainted,
        toolName: 'Bash',
        operation: { kind: 'command', intent: 'standard' },
        sandboxPosture: KERNEL_CONTAINED_POSTURE,
        bashNetworkDirection: 'outbound',
        currentTurnId: 'turn-1'
      })
    ).toBeUndefined()

    expect(
      evaluateTaintSinkGate({
        taint: dualTainted,
        toolName: 'Bash',
        operation: { kind: 'command', intent: 'standard' },
        sandboxPosture: PROXY_CONTAINED_POSTURE,
        bashNetworkDirection: 'outbound',
        currentTurnId: 'turn-1'
      })
    ).toBeUndefined()

    // Unrestricted network posture still prompts on outbound Bash under secret + untrusted taint.
    const unrestrictedDecision = evaluateTaintSinkGate({
      taint: dualTainted,
      toolName: 'Bash',
      operation: { kind: 'command', intent: 'standard' },
      sandboxPosture: UNRESTRICTED_POSTURE,
      bashNetworkDirection: 'outbound',
      currentTurnId: 'turn-1'
    })
    expect(unrestrictedDecision).toMatchObject({
      action: 'ask',
      reason: expect.stringContaining('Lethal Trifecta guard')
    })
  })

  it('user ingests untrusted output when saving hard_guardrail memory or running unsandboxed exfil, then taint gate blocks or asks', () => {
    const afterRedacted = observeTaintAfterTool({
      taint: createInitialScopedTaintState(),
      toolName: 'Bash',
      secretRedacted: true,
      bashNetworkDirection: 'inbound',
      turnId: 'turn-1'
    })
    expect(afterRedacted.sensitivityTier).toBe('sensitive_secret')
    expect(afterRedacted.untrustedExternalIngested).toBe(true)

    const memoryBlock = evaluateTaintSinkGate({
      taint: afterRedacted,
      toolName: 'RememberMemory',
      operation: { kind: 'memory-write', scope: 'project' },
      memoryEnforcement: 'hard_guardrail'
    })
    expect(memoryBlock).toMatchObject({
      action: 'block',
      reason: expect.stringContaining('hard_guardrail')
    })

    const mcpAsk = evaluateTaintSinkGate({
      taint: afterRedacted,
      toolName: 'CallMcpTool',
      operation: {
        kind: 'mcp',
        server: { serverId: 'srv-1', serverName: 'GitHub', target: 'https://api.github.com' }
      },
      sandboxPosture: KERNEL_CONTAINED_POSTURE,
      isOpenWorldMcp: true,
      isReadOnlyMcp: false
    })
    expect(mcpAsk).toMatchObject({
      action: 'ask',
      reason: expect.stringContaining('Lethal Trifecta guard')
    })

    const closedWorldMcp = evaluateTaintSinkGate({
      taint: afterRedacted,
      toolName: 'CallMcpTool',
      operation: {
        kind: 'mcp',
        server: { serverId: 'srv-local', serverName: 'Index', target: 'stdio://local' }
      },
      isOpenWorldMcp: false,
      isReadOnlyMcp: true
    })
    expect(closedWorldMcp).toBeUndefined()
  })

  it('user starts a new human turn when prior turn only read workspace source, then declassification clears transient taint', () => {
    const workspaceRead = observeTaintAfterTool({
      taint: createInitialScopedTaintState(),
      toolName: 'Read',
      operation: { kind: 'file-read', path: 'src/app.ts' },
      turnId: 'turn-1'
    })
    const workspaceUntrusted = observeTaintAfterTool({
      taint: workspaceRead,
      toolName: 'CallMcpTool',
      isOpenWorldMcp: true,
      untrustedOrigin: 'mcp:docs:get',
      turnId: 'turn-1'
    })
    expect(workspaceUntrusted.sensitivityTier).toBe('workspace_source')

    // Future turn is not permanently locked out by prior-turn workspace_source read.
    expect(
      evaluateTaintSinkGate({
        taint: workspaceUntrusted,
        toolName: 'Bash',
        operation: { kind: 'command', intent: 'standard' },
        bashNetworkDirection: 'outbound',
        currentTurnId: 'turn-2'
      })
    ).toBeUndefined()

    const declassifiedWorkspace = declassifyOnHumanBoundary(workspaceUntrusted, {
      declassifiedAtTx: 42
    })
    expect(declassifiedWorkspace).toEqual({
      sensitivityTier: 'none',
      untrustedExternalIngested: false,
      declassifiedAtTx: 42
    })

    // Unreviewed secrets remain guarded across human turn boundaries until explicitly cleared.
    const secretTainted = observeTaintAfterTool({
      taint: createInitialScopedTaintState(),
      toolName: 'SearchMemory',
      isOpenWorldMcp: true,
      turnId: 'turn-1'
    })
    const afterBoundary = declassifyOnHumanBoundary(secretTainted, { declassifiedAtTx: 43 })
    expect(afterBoundary).toEqual({
      sensitivityTier: 'sensitive_secret',
      untrustedExternalIngested: false,
      declassifiedAtTx: 43
    })
  })
})

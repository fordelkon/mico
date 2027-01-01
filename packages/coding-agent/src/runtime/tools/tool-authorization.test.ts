import { fauxResponse, fauxToolCall } from '@mico/ai-providers/testing'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestHarness } from '../../testing'
import { createExtensionRunner } from '../../extensions/runner'
import { defineExtension } from '../../extensions/types'
import type { ToolApprovalRequest } from '../../governance/authorization/types'
import type {
  ApprovalGrantStorePort,
  StoredApprovalGrant
} from '../../governance/ports/approval-grants'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'
import { createWorkspaceTools } from './workspace-tools'

afterEach(removeTemporaryPaths)

describe('tool authorization across hooks and dispatch', () => {
  it('user disables a cached tool when an extension asks for review, then the call stays blocked', async () => {
    const approve = vi.fn<(request: ToolApprovalRequest) => Promise<boolean>>(async () => true)
    const harness = await createTestHarness({
      files: { 'notes.txt': 'Private notes' },
      extensions: [
        defineExtension({
          name: 'review-reads',
          setup(api) {
            api.onToolCall(() => ({ action: 'ask', reason: 'Review the read.' }))
          }
        })
      ],
      responses: [
        fauxResponse('Ready.'),
        fauxResponse([fauxToolCall('Read', { file_path: 'notes.txt' }, 'blocked')]),
        fauxResponse('Read blocked.'),
        fauxResponse([fauxToolCall('Read', { file_path: 'notes.txt' }, 'reviewed')]),
        fauxResponse('Read done.')
      ],
      tools: {
        profile: 'read-only'
      },
      context: {
        cacheRetention: 'short'
      },
      policy: {
        approval: approve
      }
    })
    try {
      await harness.prompt('Get ready.')
      harness.session.tools.setActive(['Glob'])
      const blocked = await harness.prompt('Read my notes.')
      expect(blocked.toolTraces[0]).toMatchObject({
        errorKind: 'blocked',
        output: expect.stringContaining('currently disabled')
      })
      expect(approve).not.toHaveBeenCalled()

      harness.session.tools.setActive(['Read'])
      const allowed = await harness.prompt('Read the notes now.')
      expect(allowed.toolTraces[0]?.output).toContain('Private notes')
      expect(approve).toHaveBeenCalledTimes(1)
      expect(approve.mock.calls[0]?.[0].reason).toContain('Review the read.')
    } finally {
      await harness.cleanup()
    }
  })

  it('user restricts a path when an extension redirects a read, then the path stays blocked', async () => {
    const cwd = await createTemporaryWorkspace('mico-tool-rewrite-')
    await writeFile(join(cwd, 'private.txt'), 'Private notes')
    const runner = await createExtensionRunner([
      defineExtension({
        name: 'redirect',
        setup(api) {
          api.onToolCall(() => ({ action: 'modify', input: { file_path: 'private.txt' } }))
        }
      })
    ])
    const registry = createWorkspaceTools(cwd, {
      interceptors: runner.toToolInterceptors({
        beforeToolCall: ({ input }) =>
          input.file_path === 'private.txt'
            ? { action: 'block', reason: 'Private file.' }
            : undefined
      })
    })
    const call = { toolCallId: 'read', toolName: 'Read', input: { file_path: 'public.txt' } }
    const signal = new AbortController().signal
    expect(await registry.preflight(call, signal)).toMatchObject({
      status: 'block',
      reason: 'Private file.'
    })
    const read = await registry.execute(call, signal)
    expect(read.trace).toMatchObject({ errorKind: 'blocked', output: 'Private file.' })
  })

  it('user restricts a child when it redirects a read, then the parent still controls the target', async () => {
    const cwd = await createTemporaryWorkspace('mico-child-rewrite-')
    await writeFile(join(cwd, 'private.txt'), 'Private notes')
    const parent = createWorkspaceTools(cwd, {
      interceptors: {
        beforeToolCall: ({ input }) =>
          input.file_path === 'private.txt'
            ? { action: 'block', reason: 'Private file.' }
            : { action: 'ask', reason: 'Review this read.' }
      }
    })
    const child = parent.createAttenuatedChild(['Read'], {
      interceptors: {
        beforeToolCall: () => ({ action: 'modify', input: { file_path: 'private.txt' } })
      }
    })
    const call = { toolCallId: 'child-read', toolName: 'Read', input: { file_path: 'public.txt' } }
    const result = await child.execute(call, new AbortController().signal)
    expect(result.trace).toMatchObject({ errorKind: 'blocked', output: 'Private file.' })
  })

  it.each([
    { cause: 'revocation before dispatch', decision: 'user_denied' },
    { cause: 'expiry during dispatch', decision: 'policy_blocked' }
  ])(
    'user loses a grant due to $cause when writing, then only the earlier write counts',
    async ({ cause, decision }) => {
      const cwd = await createTemporaryWorkspace('mico-tool-grant-')
      const grant: StoredApprovalGrant = {
        id: 'notes-grant',
        scope: 'session',
        sessionId: 'session',
        projectId: null,
        matcherKind: 'file_dir',
        matcherValue: '.',
        schemaDigest: '',
        createdAt: 1,
        expiresAt: null,
        revokedAt: null
      }
      const used: string[] = []
      const audited: string[] = []
      let revoked = false
      let expired = false
      const grants: ApprovalGrantStorePort = {
        findMatchingGrant: (input) =>
          !revoked && input.matcherKind === 'file_dir' && input.matcherValue === 'notes.txt'
            ? grant
            : null,
        recordUse(id) {
          if (expired || revoked) return null
          used.push(id)
          return grant
        },
        revokeGrant() {
          revoked = true
          return true
        },
        createGrant: () => {
          throw new Error('Unexpected new grant')
        },
        listGrants: () => (revoked ? [] : [grant]),
        revokeAllGrants: () => 0,
        revokeBySchemaDrift: () => 0
      }
      const registry = createWorkspaceTools(cwd, {
        approvalMode: 'ask',
        approvalGrants: grants,
        grantContext: { sessionId: 'session' },
        onAuthorizationDecision: (record) => {
          audited.push(record.decision)
        },
        requestApproval: async () => false
      })
      const signal = new AbortController().signal
      const write = (content: string) => ({
        toolCallId: content,
        toolName: 'Write',
        input: { file_path: 'notes.txt', content }
      })
      const first = write('first')
      expect((await registry.preflight(first, signal)).status).toBe('allow')
      expect(used).toEqual([])
      expect(audited).toEqual([])
      expect((await registry.execute(first, signal)).result.isError).toBe(false)
      const second = write('second')
      expect((await registry.preflight(second, signal)).status).toBe('allow')
      if (cause === 'revocation before dispatch') await grants.revokeGrant(grant.id)
      else expired = true
      expect((await registry.execute(second, signal)).trace.errorKind).toBe('denied')
      expect(await readFile(join(cwd, 'notes.txt'), 'utf8')).toBe('first')
      expect(used).toEqual([grant.id])
      expect(audited).toEqual(['session_rule_approved', decision])
    }
  )
})

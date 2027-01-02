import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { registerTool } from '../contract/contract'
import { createGlobTool, createGrepTool } from './search-tool'
import { ToolRegistry } from '../registry/registry'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'
import { createWorkspaceTools } from '../../runtime/tools/workspace-tools'

describe('workspace search tools', () => {
  afterEach(() => removeTemporaryPaths())

  it('user searches a regex when case differs, then flags control matching and line numbers', async () => {
    const cwd = await createTemporaryWorkspace('mico-search-')
    await writeFile(join(cwd, 'example.ts'), 'other\nconst key = "A.B"\nconst similar = "axb"')
    const registry = createWorkspaceTools(cwd)
    const signal = new AbortController().signal
    const { result } = await registry.execute(
      {
        toolCallId: 'regex',
        toolName: 'Grep',
        input: { pattern: 'a\\.b', '-i': true, output_mode: 'content', glob: '**/*.ts' }
      },
      signal
    )
    expect(result.isError).toBe(false)
    expect(result.output).toContain('example.ts:2:const key = "A.B"')
    expect(result.output).not.toContain('axb')
    const { result: sensitive } = await registry.execute(
      {
        toolCallId: 'case',
        toolName: 'Grep',
        input: { pattern: 'a\\.b' }
      },
      signal
    )
    expect(sensitive.output).toBe('No matches found.')
    const { result: regex } = await registry.execute(
      {
        toolCallId: 'wildcard',
        toolName: 'Grep',
        input: { pattern: 'a.b', output_mode: 'content' }
      },
      signal
    )
    expect(regex.output).toContain('example.ts:3:const similar = "axb"')
  })

  it('user finds filenames when ignored and linked folders exist, then only project sources appear', async () => {
    const cwd = await createTemporaryWorkspace('mico-search-')
    const outside = await createTemporaryWorkspace('mico-search-outside-')
    await mkdir(join(cwd, 'src'))
    await mkdir(join(cwd, 'node_modules'))
    await writeFile(join(cwd, '.ignore'), 'node_modules/')
    await writeFile(join(cwd, 'src', 'app.ts'), 'source')
    await writeFile(join(cwd, 'node_modules', 'dependency.ts'), 'dependency')
    await writeFile(join(outside, 'secret.ts'), 'external')
    await symlink(outside, join(cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    const { result } = await createWorkspaceTools(cwd).execute(
      { toolCallId: 'files', toolName: 'Glob', input: { pattern: '**/*.ts' } },
      new AbortController().signal
    )
    expect(result.isError).toBe(false)
    expect(result.output).toContain('Found 1 file(s).\nsrc/app.ts')
    expect(result.output).not.toContain('secret.ts')
    expect(result.output).not.toContain('dependency.ts')
  })

  it('user pages search results when matches span files, then counts include undisplayed files', async () => {
    const cwd = await createTemporaryWorkspace('mico-search-')
    await writeFile(join(cwd, 'a.txt'), 'match\nmatch\nmatch')
    await writeFile(join(cwd, 'b.txt'), 'match')
    const registry = createWorkspaceTools(cwd)
    const signal = new AbortController().signal
    const { result: content } = await registry.execute(
      {
        toolCallId: 'page',
        toolName: 'Grep',
        input: { pattern: 'match', output_mode: 'content', offset: 1, head_limit: 1 }
      },
      signal
    )
    expect(content.output).toContain('a.txt:2:match')
    expect(content.output).not.toContain('a.txt:1:')
    expect(content.output).toContain('More results available.')
    const { result: counts } = await registry.execute(
      {
        toolCallId: 'count',
        toolName: 'Grep',
        input: { pattern: 'match', output_mode: 'count', head_limit: 1 }
      },
      signal
    )
    expect(counts.output).toContain('a.txt:3')
    expect(counts.output).toContain('Total matching lines: 4.')
    const { result: files } = await registry.execute(
      {
        toolCallId: 'names',
        toolName: 'Grep',
        input: { pattern: 'match', head_limit: 0 }
      },
      signal
    )
    expect(files.output).toContain('a.txt')
    expect(files.output).toContain('b.txt')
    expect(files.output).not.toContain(':match')
  })

  it('user supplies an invalid regex or external path when searching, then the tool returns an actionable error', async () => {
    const cwd = await createTemporaryWorkspace('mico-search-')
    const registry = createWorkspaceTools(cwd)
    const signal = new AbortController().signal
    const { result: invalid } = await registry.execute(
      {
        toolCallId: 'invalid',
        toolName: 'Grep',
        input: { pattern: '[' }
      },
      signal
    )
    expect(invalid.isError).toBe(true)
    expect(invalid.output).toContain('regex parse error')
    const { result: outside } = await registry.execute(
      {
        toolCallId: 'escape',
        toolName: 'Glob',
        input: { pattern: '**/*', path: '..' }
      },
      signal
    )
    expect(outside.isError).toBe(true)
    expect(outside.output).toContain('inside the session workspace')
  })

  it('user requests context and multiline matches when searching, then results honor those options', async () => {
    const cwd = await createTemporaryWorkspace('mico-search-')
    await writeFile(join(cwd, 'a.ts'), 'before\nstart\nend\nafter')
    const registry = createWorkspaceTools(cwd)
    const signal = new AbortController().signal
    const { result: context } = await registry.execute(
      {
        toolCallId: 'context',
        toolName: 'Grep',
        input: { pattern: 'start', output_mode: 'content', context: 1, '-n': false, type: 'ts' }
      },
      signal
    )
    expect(context.output).toContain('a.ts-before')
    expect(context.output).toContain('a.ts:start')
    expect(context.output).toContain('a.ts-end')
    const { result: multiline } = await registry.execute(
      {
        toolCallId: 'multiline',
        toolName: 'Grep',
        input: { pattern: 'start.*end', multiline: true, output_mode: 'content' }
      },
      signal
    )
    expect(multiline.output).toContain('a.ts:2:start')
    expect(multiline.output).toContain('a.ts:3:end')
  })

  it('user searches with pluggable search operations when running Glob and Grep, then structured search details are returned', async () => {
    const cwd = await createTemporaryWorkspace('mico-search-')
    const signal = new AbortController().signal
    const context = { cwd, toolCallId: 'search', signal }

    const globResult = await createGlobTool({
      operations: {
        async isDirectory() {
          return true
        },
        async runRipgrep() {
          return ['src/a.ts', 'src/b.ts']
        }
      }
    }).execute({ pattern: '**/*.ts' }, context)

    expect(globResult.output).toBe('Found 2 file(s).\nsrc/a.ts\nsrc/b.ts')
    expect(globResult.details).toEqual({
      pattern: '**/*.ts',
      path: '.',
      totalMatches: 2,
      returnedMatches: 2,
      truncated: false
    })

    const grepResult = await createGrepTool({
      operations: {
        async isDirectory() {
          return true
        },
        async runRipgrep() {
          return ['src/a.ts:3', 'src/b.ts:2']
        }
      }
    }).execute({ pattern: 'needle', output_mode: 'count', head_limit: 1 }, context)

    expect(grepResult.output).toContain('Total matching lines: 5.')
    expect(grepResult.details).toEqual({
      pattern: 'needle',
      path: '.',
      mode: 'count',
      totalMatches: 2,
      returnedMatches: 1,
      offset: 0,
      truncated: true,
      totalMatchingLines: 5
    })
  })

  it('user enables protectSensitiveReads when searching with Grep, then directory scans exclude secrets and targeted reads require approval', async () => {
    const cwd = await createTemporaryWorkspace('mico-search-sensitive-')
    await mkdir(join(cwd, 'nested'), { recursive: true })
    await writeFile(join(cwd, 'public.ts'), 'export const KEY = "public-token"\n')
    await writeFile(join(cwd, '.env'), 'KEY=root-secret-value\n')
    await writeFile(join(cwd, 'nested', '.env.local'), 'KEY=nested-secret-value\n')
    await writeFile(join(cwd, '.npmrc'), '//registry/:_authToken=KEY_NPM_SECRET\n')
    await writeFile(join(cwd, '.yarnrc.yml'), 'npmAuthToken: KEY_YARN_SECRET\n')
    await writeFile(join(cwd, '.netrc'), 'password KEY_NETRC_SECRET\n')
    await writeFile(join(cwd, '.pypirc'), 'password = KEY_PYPI_SECRET\n')

    const approvalCalls: Array<{ reason: string }> = []
    let allowApproval = false
    const registry = new ToolRegistry(
      cwd,
      [
        registerTool(createGrepTool({ protectSensitiveReads: true })),
        registerTool(createGlobTool({ protectSensitiveReads: true }))
      ],
      {
        protectSensitiveReads: true,
        requestApproval: async (request) => {
          approvalCalls.push({ reason: request.reason })
          return allowApproval
        }
      }
    )
    const signal = new AbortController().signal

    // Directory grep excludes all un-gitignored sensitive files without prompting.
    const dirScan = await registry.execute(
      {
        toolCallId: 'dir-scan',
        toolName: 'Grep',
        input: { pattern: 'KEY', output_mode: 'content' }
      },
      signal
    )
    expect(dirScan.result.isError).toBe(false)
    expect(dirScan.result.output).toContain('public.ts')
    expect(dirScan.result.output).not.toContain('root-secret-value')
    expect(dirScan.result.output).not.toContain('nested-secret-value')
    expect(dirScan.result.output).not.toContain('KEY_NPM_SECRET')
    expect(dirScan.result.output).not.toContain('KEY_YARN_SECRET')
    expect(dirScan.result.output).not.toContain('KEY_NETRC_SECRET')
    expect(dirScan.result.output).not.toContain('KEY_PYPI_SECRET')
    expect(approvalCalls).toHaveLength(0)

    // User-supplied `--glob ".env*"` cannot override sensitive credential exclusion.
    const globBypassAttempt = await registry.execute(
      {
        toolCallId: 'glob-bypass',
        toolName: 'Grep',
        input: { pattern: 'KEY', glob: '.env*', output_mode: 'content' }
      },
      signal
    )
    expect(globBypassAttempt.result.isError).toBe(false)
    expect(globBypassAttempt.result.output).toBe('No matches found.')

    // Explicit `path: ".env"` triggers approval and blocks when denied.
    const deniedDirect = await registry.execute(
      {
        toolCallId: 'direct-deny',
        toolName: 'Grep',
        input: { pattern: '.', path: '.env', output_mode: 'content' }
      },
      signal
    )
    expect(deniedDirect.result.isError).toBe(true)
    expect(deniedDirect.result.output).toContain('Permission denied')
    expect(approvalCalls).toHaveLength(1)
    expect(approvalCalls[0]?.reason).toContain('sensitive credential file')

    // Explicit `path: ".env"` succeeds when user explicitly approves.
    allowApproval = true
    const approvedDirect = await registry.execute(
      {
        toolCallId: 'direct-allow',
        toolName: 'Grep',
        input: { pattern: 'root-secret', path: '.env', output_mode: 'content' }
      },
      signal
    )
    expect(approvedDirect.result.isError).toBe(false)
    expect(approvedDirect.result.output).toContain('root-secret-value')
  })

  it('user configures deniedReadPaths when running Grep and Glob, then denied targets are blocked and omitted from searches', async () => {
    const cwd = await createTemporaryWorkspace('mico-search-denied-')
    await mkdir(join(cwd, 'secrets'), { recursive: true })
    await writeFile(join(cwd, 'public.ts'), 'const value = "MARKER"\n')
    await writeFile(join(cwd, 'secrets', 'token.txt'), 'MARKER_SECRET_TOKEN\n')
    await writeFile(join(cwd, 'providers.db'), 'MARKER_DB_SECRET\n')

    const deniedReadPaths = [join(cwd, 'secrets'), 'providers.db']
    const registry = new ToolRegistry(
      cwd,
      [
        registerTool(createGrepTool({ deniedReadPaths })),
        registerTool(createGlobTool({ deniedReadPaths }))
      ],
      {
        deniedReadPaths,
        requestApproval: async () => true
      }
    )
    const signal = new AbortController().signal

    const directGrep = await registry.execute(
      {
        toolCallId: 'g-denied',
        toolName: 'Grep',
        input: { pattern: 'MARKER', path: 'secrets/token.txt', output_mode: 'content' }
      },
      signal
    )
    expect(directGrep.result.isError).toBe(true)
    expect(directGrep.trace.errorKind).toBe('denied')

    const directGlob = await registry.execute(
      {
        toolCallId: 'gl-denied',
        toolName: 'Glob',
        input: { pattern: '*', path: 'secrets' }
      },
      signal
    )
    expect(directGlob.result.isError).toBe(true)
    expect(directGlob.trace.errorKind).toBe('denied')

    const rootGrep = await registry.execute(
      {
        toolCallId: 'g-root',
        toolName: 'Grep',
        input: { pattern: 'MARKER', output_mode: 'content' }
      },
      signal
    )
    expect(rootGrep.result.isError).toBe(false)
    expect(rootGrep.result.output).toContain('public.ts')
    expect(rootGrep.result.output).not.toContain('MARKER_SECRET_TOKEN')
    expect(rootGrep.result.output).not.toContain('MARKER_DB_SECRET')

    const rootGlob = await registry.execute(
      { toolCallId: 'gl-root', toolName: 'Glob', input: { pattern: '**/*' } },
      signal
    )
    expect(rootGlob.result.isError).toBe(false)
    expect(rootGlob.result.output).toContain('public.ts')
    expect(rootGlob.result.output).not.toContain('secrets/token.txt')
    expect(rootGlob.result.output).not.toContain('providers.db')
  })

  it('user searches workspace when denied paths exist, then restricted files are excluded', async () => {
    const cwd = await createTemporaryWorkspace('mico-search-ext-denied-')
    const externalVault = await createTemporaryWorkspace('mico-search-vault-')
    await writeFile(join(externalVault, 'cred.txt'), 'VAULT_MARKER\n')
    await writeFile(join(cwd, 'clean.ts'), 'export const tag = "VAULT_MARKER"\n')
    await mkdir(join(cwd, 'private'), { recursive: true })
    await writeFile(join(cwd, 'private', 'key.pem'), 'VAULT_MARKER_PRIVATE\n')

    const deniedReadPaths = [externalVault, join(cwd, 'private')]
    const globTool = createGlobTool({ deniedReadPaths })
    const grepTool = createGrepTool({ deniedReadPaths })
    const context = { cwd, toolCallId: 'search-precompiled', signal: new AbortController().signal }

    const globRes = await globTool.execute({ pattern: '**/*' }, context)
    expect(globRes.output).toContain('clean.ts')
    expect(globRes.output).not.toContain('private/key.pem')
    expect(globRes.output).not.toContain('cred.txt')

    const grepRes = await grepTool.execute(
      { pattern: 'VAULT_MARKER', output_mode: 'content' },
      context
    )
    expect(grepRes.output).toContain('clean.ts')
    expect(grepRes.output).not.toContain('VAULT_MARKER_PRIVATE')
  })
})

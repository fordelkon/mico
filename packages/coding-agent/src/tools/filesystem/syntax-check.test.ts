import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createEditTool } from './edit-tool'
import { checkWrittenFileSyntax } from './syntax-check'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'

describe('syntax check', () => {
  afterEach(() => removeTemporaryPaths())

  it('user writes valid ts, mts, cts, and d.ts files when checking syntax, then no syntax error is reported', async () => {
    const cwd = await createTemporaryWorkspace('mico-syntax-ok-')
    const signal = new AbortController().signal

    const validTs = [
      'import { join } from "node:path"',
      'export interface Config { readonly root: string }',
      'export const resolveRoot = (cfg: Config): string => join(cfg.root, "src")',
      'export enum Mode { Fast = 1, Safe = 2 }',
      'export class Box { constructor(public readonly value: number) {} }'
    ].join('\n')
    const validMts = 'export const add = (a: number, b: number): number => a + b\n'
    const validCts =
      'const mul = (a: number, b: number): number => a * b\nmodule.exports = { mul }\n'
    const validDts = 'export declare function greet(name: string): string\n'

    await expect(checkWrittenFileSyntax(join(cwd, 'index.ts'), validTs, signal)).resolves.toBeNull()
    await expect(
      checkWrittenFileSyntax(join(cwd, 'math.mts'), validMts, signal)
    ).resolves.toBeNull()
    await expect(
      checkWrittenFileSyntax(join(cwd, 'legacy.cts'), validCts, signal)
    ).resolves.toBeNull()
    await expect(
      checkWrittenFileSyntax(join(cwd, 'types.d.ts'), validDts, signal)
    ).resolves.toBeNull()
  })

  it('user writes broken ts, mts, or cts files when checking syntax, then diagnostics surface immediately', async () => {
    const cwd = await createTemporaryWorkspace('mico-syntax-bad-')
    const signal = new AbortController().signal

    const brokenTs = 'export const value: number = {\n'
    const duplicateEsmTs = 'export const count: number = 1\nconst count: number = 2\n'
    const brokenMts = 'export function run(x: number) { return x + ; }\n'
    const brokenCts = 'const x: number = 1\nconst x: number = 2\nmodule.exports = { x }\n'

    const tsErr = await checkWrittenFileSyntax(join(cwd, 'broken.ts'), brokenTs, signal)
    const dupErr = await checkWrittenFileSyntax(join(cwd, 'dup.ts'), duplicateEsmTs, signal)
    const mtsErr = await checkWrittenFileSyntax(join(cwd, 'broken.mts'), brokenMts, signal)
    const ctsErr = await checkWrittenFileSyntax(join(cwd, 'broken.cts'), brokenCts, signal)

    expect(tsErr).toEqual(expect.any(String))
    expect(tsErr?.length).toBeGreaterThan(0)
    expect(dupErr).toContain('already been declared')
    expect(mtsErr).toEqual(expect.any(String))
    expect(ctsErr).toContain('already been declared')
  })

  it('user writes a tsx file with JSX when checking syntax, then checker skips cleanly fail-open', async () => {
    const cwd = await createTemporaryWorkspace('mico-syntax-tsx-')
    const tsx =
      'export function Button({ label }: { label: string }) { return <button>{label}</button> }\n'

    await expect(
      checkWrittenFileSyntax(join(cwd, 'Button.tsx'), tsx, new AbortController().signal)
    ).resolves.toBeNull()
  })

  it('user introduces a TypeScript syntax error when calling Edit, then the Edit result surfaces the diagnostic immediately', async () => {
    const cwd = await createTemporaryWorkspace('mico-syntax-edit-')
    const target = join(cwd, 'app.ts')
    await writeFile(target, 'export const total: number = 1 + 2\n', 'utf8')

    const result = await createEditTool().execute(
      {
        file_path: 'app.ts',
        old_string: '1 + 2',
        new_string: '1 + )'
      },
      { cwd, toolCallId: 'edit-ts', signal: new AbortController().signal }
    )

    expect(result.output).toContain('[Syntax error detected in app.ts]')
    expect(result.details).toMatchObject({
      path: 'app.ts',
      syntaxError: expect.any(String)
    })
  })
})

import { readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { checkWrittenFileSyntax, createEditTool } from '@mico/coding-agent/primitives'
import { checkYamlSyntax as checkYaml } from '@mico/plugin-knowledge'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTemporaryWorkspace, removeTemporaryPaths } from '../test-helpers'

describe('syntax check', () => {
  afterEach(() => removeTemporaryPaths())
  afterEach(() => vi.unstubAllEnvs())

  it('user checks file and stdin syntax when Node has preload options, then neither check runs the preload', async () => {
    const cwd = await createTemporaryWorkspace('mico-syntax-preload-')
    const marker = join(cwd, 'executed')
    const js = join(cwd, 'input.cjs')
    await writeFile(js, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`)
    // Child process startup is the external seam. A checker must not inherit preloads.
    vi.stubEnv(
      'NODE_OPTIONS',
      `--require "${join(cwd, 'unavailable-preload.cjs').replaceAll('\\', '/')}"`
    )
    const signal = new AbortController().signal
    await expect(checkWrittenFileSyntax(js, '', signal)).resolves.toBeNull()
    await expect(
      checkWrittenFileSyntax(join(cwd, 'input.mts'), 'export const n: number = 1', signal)
    ).resolves.toBeNull()
    await expect(stat(marker)).rejects.toThrow(/ENOENT/i)
  })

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

    const result = await createEditTool({ checkSyntax: checkWrittenFileSyntax }).execute(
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

  it('user writes valid and broken json files when checking syntax, then only malformed json reports a diagnostic', async () => {
    const cwd = await createTemporaryWorkspace('mico-syntax-json-')
    const signal = new AbortController().signal

    await expect(
      checkWrittenFileSyntax(join(cwd, 'ok.json'), '{"name": "mico", "count": 2}\n', signal)
    ).resolves.toBeNull()

    const brokenErr = await checkWrittenFileSyntax(
      join(cwd, 'broken.json'),
      '{"name": "mico", }\n',
      signal
    )
    expect(brokenErr).toEqual(expect.any(String))
    expect(brokenErr?.length).toBeGreaterThan(0)
  })

  it('user writes valid and broken js, mjs, and cjs files when checking syntax, then only broken scripts report diagnostics', async () => {
    const cwd = await createTemporaryWorkspace('mico-syntax-js-')
    const signal = new AbortController().signal

    const validJsPath = join(cwd, 'ok.js')
    const validMjsPath = join(cwd, 'ok.mjs')
    const validCjsPath = join(cwd, 'ok.cjs')
    const brokenMjsPath = join(cwd, 'broken.mjs')
    const brokenCjsPath = join(cwd, 'broken.cjs')

    await writeFile(validJsPath, 'const value = 1 + 2\nconsole.log(value)\n', 'utf8')
    await writeFile(validMjsPath, 'export const doubled = (n) => n * 2\n', 'utf8')
    await writeFile(validCjsPath, 'module.exports = { ok: true }\n', 'utf8')
    await writeFile(brokenMjsPath, 'export const broken = (\n', 'utf8')
    await writeFile(brokenCjsPath, 'const x = { a: 1\nmodule.exports = x\n', 'utf8')

    await expect(checkWrittenFileSyntax(validJsPath, '', signal)).resolves.toBeNull()
    await expect(checkWrittenFileSyntax(validMjsPath, '', signal)).resolves.toBeNull()
    await expect(checkWrittenFileSyntax(validCjsPath, '', signal)).resolves.toBeNull()

    const mjsErr = await checkWrittenFileSyntax(brokenMjsPath, '', signal)
    const cjsErr = await checkWrittenFileSyntax(brokenCjsPath, '', signal)
    expect(mjsErr).toContain('SyntaxError')
    expect(cjsErr).toContain('SyntaxError')
  })

  it('user writes valid single and multi-document yaml files when checking syntax, then no syntax error is reported', async () => {
    const cwd = await createTemporaryWorkspace('mico-syntax-yaml-ok-')
    const signal = new AbortController().signal

    const singleYaml = [
      'defaults: &defaults',
      '  retries: 3',
      'service:',
      '  <<: *defaults',
      '  name: worker'
    ].join('\n')
    const multiYml = [
      '---',
      'apiVersion: v1',
      'kind: ConfigMap',
      '---',
      'apiVersion: v1',
      'kind: Service'
    ].join('\n')

    await expect(
      checkWrittenFileSyntax(join(cwd, 'config.yaml'), singleYaml, signal, { checkYaml })
    ).resolves.toBeNull()
    await expect(
      checkWrittenFileSyntax(join(cwd, 'manifests.yml'), multiYml, signal, { checkYaml })
    ).resolves.toBeNull()
    await expect(
      checkWrittenFileSyntax(join(cwd, 'empty.yaml'), '', signal, { checkYaml })
    ).resolves.toBeNull()
  })

  it('user writes broken yaml or yml files when checking syntax, then parser diagnostics surface immediately', async () => {
    const cwd = await createTemporaryWorkspace('mico-syntax-yaml-bad-')
    const signal = new AbortController().signal

    const unclosedFlow = 'items: [1, 2\n'
    const brokenSecondDoc = 'first: ok\n---\nsecond:\n\tbad_tab: true\n'
    const duplicateKey = 'port: 8080\nport: 9090\n'

    const flowErr = await checkWrittenFileSyntax(join(cwd, 'flow.yaml'), unclosedFlow, signal, {
      checkYaml
    })
    const multiErr = await checkWrittenFileSyntax(join(cwd, 'multi.yml'), brokenSecondDoc, signal, {
      checkYaml
    })
    const dupErr = await checkWrittenFileSyntax(join(cwd, 'dup.yaml'), duplicateKey, signal, {
      checkYaml
    })

    expect(flowErr).toEqual(expect.any(String))
    expect(flowErr?.length).toBeGreaterThan(0)
    expect(multiErr).toContain('Tabs are not allowed')
    expect(dupErr).toContain('unique')
    await expect(
      checkWrittenFileSyntax(join(cwd, 'flow.yaml'), unclosedFlow, signal)
    ).resolves.toBeNull()
  })

  it('user writes valid and broken python files when checking syntax, then ast diagnostics surface without executing or writing bytecode', async () => {
    const cwd = await createTemporaryWorkspace('mico-syntax-py-')
    const signal = new AbortController().signal
    const sideEffectMarker = join(cwd, 'py-ran.txt')

    const validPy = [
      'import pathlib',
      `pathlib.Path(${JSON.stringify(sideEffectMarker)}).write_text("ran")`,
      'def greet(name: str) -> str:',
      '    return f"hello {name}"'
    ].join('\n')
    const brokenPy = ['def broken(x):', '    return x + )'].join('\n')

    const pyPath = join(cwd, 'script.py')
    await expect(checkWrittenFileSyntax(pyPath, validPy, signal)).resolves.toBeNull()
    await expect(stat(sideEffectMarker)).rejects.toThrow(/ENOENT/i)
    await expect(readdir(cwd)).resolves.not.toContain('__pycache__')

    const pyErr = await checkWrittenFileSyntax(join(cwd, 'bad.py'), brokenPy, signal)
    expect(pyErr).toContain('SyntaxError')
    expect(pyErr).toContain('line 2')
  })

  it('user writes valid and broken sh and bash scripts when checking syntax, then diagnostics surface without executing commands', async () => {
    const cwd = await createTemporaryWorkspace('mico-syntax-sh-')
    const signal = new AbortController().signal
    const sideEffectMarker = join(cwd, 'sh-ran.txt')

    const validSh = [
      '#!/usr/bin/env bash',
      `: > ${JSON.stringify(sideEffectMarker.replaceAll('\\', '/'))}`,
      'if [ -n "ok" ]; then',
      '  echo "hello"',
      'fi'
    ].join('\n')
    const brokenBash = ['if true; then', '  echo "unterminated"'].join('\n')
    const startup = join(cwd, 'startup.sh')
    await writeFile(startup, validSh)
    vi.stubEnv('BASH_ENV', startup.replaceAll('\\', '/'))

    await expect(checkWrittenFileSyntax(join(cwd, 'run.sh'), validSh, signal)).resolves.toBeNull()
    await expect(stat(sideEffectMarker)).rejects.toThrow(/ENOENT/i)

    const shErr = await checkWrittenFileSyntax(join(cwd, 'broken.bash'), brokenBash, signal)
    expect(shErr).toContain('syntax error')
    await expect(stat(sideEffectMarker)).rejects.toThrow(/ENOENT/i)
  })

  it('user aborts the signal when checking syntax across supported languages, then the checker returns null fail-open', async () => {
    const cwd = await createTemporaryWorkspace('mico-syntax-abort-')
    const controller = new AbortController()
    controller.abort()

    await expect(
      checkWrittenFileSyntax(join(cwd, 'bad.json'), '{', controller.signal)
    ).resolves.toBeNull()
    await expect(
      checkWrittenFileSyntax(join(cwd, 'bad.yaml'), 'a: [1, 2', controller.signal, { checkYaml })
    ).resolves.toBeNull()
    await expect(
      checkWrittenFileSyntax(join(cwd, 'bad.ts'), 'const x = {', controller.signal)
    ).resolves.toBeNull()
    await expect(
      checkWrittenFileSyntax(join(cwd, 'bad.py'), 'def f(:', controller.signal)
    ).resolves.toBeNull()
    await expect(
      checkWrittenFileSyntax(join(cwd, 'bad.sh'), 'if true; then', controller.signal)
    ).resolves.toBeNull()

    // In-flight abort during subprocess launch resolves fail-open without throwing.
    const inFlightController = new AbortController()
    const pendingCheck = checkWrittenFileSyntax(
      join(cwd, 'inflight.py'),
      'x = 1\n',
      inFlightController.signal
    )
    inFlightController.abort()
    await expect(pendingCheck).resolves.toBeNull()
  })

  it('user checks js cjs and cts syntax when hashbangs appear, then broken code fails fast', async () => {
    const cwd = await createTemporaryWorkspace('mico-syntax-inproc-')
    const signal = new AbortController().signal

    await expect(
      checkWrittenFileSyntax(
        join(cwd, 'cli.cjs'),
        '#!/usr/bin/env node\nif (!process.argv[2]) return\nmodule.exports = 1\n',
        signal
      )
    ).resolves.toBeNull()
    await expect(
      checkWrittenFileSyntax(
        join(cwd, 'cli.cts'),
        '#!/usr/bin/env node\nconst count: number = 42\nmodule.exports = { count }\n',
        signal
      )
    ).resolves.toBeNull()
    await expect(
      checkWrittenFileSyntax(
        join(cwd, 'fast.js'),
        '#!/usr/bin/env node\nconst sum = (a, b) => a + b\n',
        signal
      )
    ).resolves.toBeNull()

    const jsErr = await checkWrittenFileSyntax(join(cwd, 'broken.js'), 'const x = (\n', signal)
    const cjsErr = await checkWrittenFileSyntax(join(cwd, 'bad.cjs'), 'const y = {\n', signal)
    expect(jsErr).toContain('SyntaxError')
    expect(cjsErr).toContain('SyntaxError')
  })
})

import { describe, expect, it } from 'vitest'

import { stripCodeModeTypeScript } from './ts-stripper'

describe('Code Mode TypeScript stripper', () => {
  it('user writes TypeScript with interfaces, type aliases, generics, and annotations when stripping, then clean line-aligned JS emits', () => {
    const source = [
      'interface Item { id: number; name: string }',
      'type Result = { count: number; first?: Item };',
      'const items: Item[] = [{ id: 1, name: "alpha" }];',
      'const first = items[0] as Item;',
      'const summary: Result = { count: items.length, first };',
      'return summary;'
    ].join('\n')

    const stripped = stripCodeModeTypeScript(source)
    expect(stripped.ok).toBe(true)
    if (!stripped.ok) return

    // Exact 1:1 line preservation so QuickJS runtime traces match original script line numbers.
    expect(stripped.jsCode.split('\n')).toHaveLength(source.split('\n').length)
    expect(stripped.jsCode).toContain('return summary;')
    expect(stripped.jsCode).not.toContain('interface Item')
    expect(stripped.jsCode).not.toContain('as Item')
  })

  it('user writes runtime-emit TypeScript enum or namespace when stripping, then receives an actionable validation error', () => {
    const enumResult = stripCodeModeTypeScript('enum Status { Open, Closed }\nreturn Status.Open;')
    expect(enumResult.ok).toBe(false)
    if (enumResult.ok) return
    expect(enumResult.errorKind).toBe('validation')
    expect(enumResult.errorCode).toBe('ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX')
    expect(enumResult.error).toContain('as const')

    const nsResult = stripCodeModeTypeScript('namespace Helpers { export const x = 1; }\nreturn 1;')
    expect(nsResult.ok).toBe(false)
    if (nsResult.ok) return
    expect(nsResult.errorKind).toBe('validation')
    expect(nsResult.errorCode).toBe('ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX')
    expect(nsResult.error).toContain('namespace')
  })

  it('user submits malformed syntax when stripping, then receives a validation error before spawning a worker', () => {
    const invalid = stripCodeModeTypeScript('const broken: = 42;')
    expect(invalid.ok).toBe(false)
    if (invalid.ok) return
    expect(invalid.errorKind).toBe('validation')
    expect(invalid.error).toContain('Invalid TypeScript/JavaScript syntax')
  })
})

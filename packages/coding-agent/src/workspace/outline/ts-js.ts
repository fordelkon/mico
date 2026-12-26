import { extractBraceLanguageOutline } from './brace-lexer'
import type { AddExportSymbolFn, MatchedDeclaration, SymbolOutlineEntry } from './types'

/** Collects local identifiers exported via bottom-of-file `export { a, b as c }` clauses. */
function collectLocalGroupedExports(content: string): Set<string> {
  const exported = new Set<string>()
  for (const match of content.matchAll(
    /^[ \t]*export\s+(?:type\s+)?\{([\s\S]*?)\}(\s*from\s*['"])?/gm
  )) {
    if (match[2]) continue
    const cleaned = match[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    for (const rawEntry of cleaned.split(',')) {
      const spec = rawEntry
        .trim()
        .replace(/^type\s+/, '')
        .trim()
      if (!spec) continue
      const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*$/.exec(spec)
      if (asMatch) {
        exported.add(asMatch[1])
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(spec)) {
        exported.add(spec)
      }
    }
  }
  return exported
}

function matchJsTsDeclaration(
  line: string,
  localExportedNames: ReadonlySet<string>
): MatchedDeclaration | null {
  const fnMatch =
    /^(export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(
      line
    )
  if (fnMatch) {
    return {
      kind: 'function',
      name: fnMatch[2],
      exported: Boolean(fnMatch[1]) || localExportedNames.has(fnMatch[2])
    }
  }

  const classMatch =
    /^(export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(
      line
    )
  if (classMatch) {
    return {
      kind: 'class',
      name: classMatch[2],
      exported: Boolean(classMatch[1]) || localExportedNames.has(classMatch[2])
    }
  }

  const interfaceMatch =
    /^(export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(line)
  if (interfaceMatch) {
    return {
      kind: 'interface',
      name: interfaceMatch[2],
      exported: Boolean(interfaceMatch[1]) || localExportedNames.has(interfaceMatch[2])
    }
  }

  const enumMatch =
    /^(export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(line)
  if (enumMatch) {
    return {
      kind: 'enum',
      name: enumMatch[2],
      exported: Boolean(enumMatch[1]) || localExportedNames.has(enumMatch[2])
    }
  }

  const typeMatch = /^(export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:[=<])/.exec(
    line
  )
  if (typeMatch) {
    return {
      kind: 'type',
      name: typeMatch[2],
      exported: Boolean(typeMatch[1]) || localExportedNames.has(typeMatch[2])
    }
  }

  const namespaceMatch =
    /^(export\s+)?(?:declare\s+)?namespace\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(line)
  if (namespaceMatch) {
    return {
      kind: 'namespace',
      name: namespaceMatch[2],
      exported: Boolean(namespaceMatch[1]) || localExportedNames.has(namespaceMatch[2])
    }
  }

  // Only include exported const/let/var declarations (directly or via bottom `export { ... }`)
  // so internal module constants do not crowd out structural JumpTable symbols.
  const varMatch =
    /^(export\s+)?(?:declare\s+)?(const|let|var)\s+(?!enum\b)([A-Za-z_$][A-Za-z0-9_$]*)\b/.exec(
      line
    )
  if (varMatch && (Boolean(varMatch[1]) || localExportedNames.has(varMatch[3]))) {
    return {
      kind: varMatch[2],
      name: varMatch[3],
      exported: true
    }
  }

  return null
}

export function extractJsTsOutline(
  content: string,
  lines: readonly string[],
  maxSymbols: number | undefined,
  includeUnexported: boolean
): SymbolOutlineEntry[] {
  const localExportedNames = collectLocalGroupedExports(content)
  return extractBraceLanguageOutline(
    lines,
    'js',
    (line) => matchJsTsDeclaration(line, localExportedNames),
    maxSymbols,
    includeUnexported
  )
}

export function extractJsTsExportOutline(content: string, add: AddExportSymbolFn): void {
  for (const match of content.matchAll(
    /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*<[^>\n]{0,40}>)?\s*\((?:([^)\n]{0,40})\))?/gm
  )) {
    const params = match[2] !== undefined ? match[2].trim() : '…'
    add(`fn ${match[1]}(${params})`, match[1])
  }
  for (const match of content.matchAll(
    /^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`class ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(
    /^export\s+(?:declare\s+)?(const|let|var)\s+(?!enum\b)([A-Za-z_$][A-Za-z0-9_$]*)\b/gm
  )) {
    add(`${match[1]} ${match[2]}`, match[2])
  }
  for (const match of content.matchAll(
    /^export\s+(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`enum ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(
    /^export\s+(?:declare\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`interface ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(
    /^export\s+(?:declare\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:[=<])/gm
  )) {
    add(`type ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(
    /^export\s+declare\s+namespace\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`namespace ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(/^[ \t]*export\s+(type\s+)?\{([\s\S]*?)\}/gm)) {
    const isBlockType = Boolean(match[1])
    const cleaned = match[2].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    for (const rawEntry of cleaned.split(',')) {
      let spec = rawEntry.trim()
      if (!spec) continue
      const isTypeSpec = isBlockType || /^type\s+/.test(spec)
      spec = spec.replace(/^type\s+/, '').trim()
      if (!spec) continue
      const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(spec)
      let name: string | null = null
      if (asMatch) {
        const orig = asMatch[1]
        const alias = asMatch[2]
        name = alias === 'default' ? orig : alias
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(spec)) {
        name = spec
      }
      if (!name) continue
      add(isTypeSpec ? `type ${name}` : name, name)
    }
  }
  for (const match of content.matchAll(
    /^[ \t]*export\s+\*(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s+from\s+['"]([^'"\n]+)['"]/gm
  )) {
    if (match[1]) {
      add(`* as ${match[1]}`, match[1])
    } else {
      add(`* from '${match[2]}'`)
    }
  }
  for (const match of content.matchAll(/^[ \t]*module\.exports\s*=\s*\{([\s\S]*?)\}/gm)) {
    const cleaned = match[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    for (const rawEntry of cleaned.split(',')) {
      const trimmed = rawEntry.trim()
      if (!trimmed) continue
      const keyMatch = /^(?:async\s+)?([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*[:(]|$)/.exec(trimmed)
      if (keyMatch) add(keyMatch[1])
    }
  }
  for (const match of content.matchAll(
    /^[ \t]*module\.exports\s*=\s*(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`fn ${match[1]}()`, match[1])
  }
  for (const match of content.matchAll(
    /^[ \t]*module\.exports\s*=\s*class\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
  )) {
    add(`class ${match[1]}`, match[1])
  }
  for (const match of content.matchAll(
    /^[ \t]*module\.exports\s*=\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:;|$)/gm
  )) {
    add(match[1])
  }
  for (const match of content.matchAll(
    /^[ \t]*(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/gm
  )) {
    add(match[1])
  }
}

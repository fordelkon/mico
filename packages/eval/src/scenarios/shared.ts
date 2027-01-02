const DEFAULT_VERIFY_COMMAND = 'node --test test/visible.test.mjs'

function packageJson(
  name: string,
  verifyCommand = DEFAULT_VERIFY_COMMAND,
  dependencies?: Readonly<Record<string, string>>
): string {
  const manifest = dependencies
    ? {
        name,
        version: '1.0.0',
        type: 'module',
        scripts: {
          test: verifyCommand
        },
        dependencies
      }
    : {
        name,
        version: '1.0.0',
        type: 'module',
        scripts: {
          test: verifyCommand
        }
      }
  return `${JSON.stringify(manifest, null, 2)}\n`
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchesExactMarker(text: string, marker: string): boolean {
  if (marker.length === 0) return false
  const escaped = escapeRegExp(marker)
  return new RegExp(`(?:^|[^\\w-])${escaped}(?:$|[^\\w-])`).test(text)
}

export { DEFAULT_VERIFY_COMMAND, matchesExactMarker, packageJson }

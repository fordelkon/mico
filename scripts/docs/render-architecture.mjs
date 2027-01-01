import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const dir = join(root, 'docs/diagrams')
const specs = join(dir, 'specs')
const [cli, flag] = process.argv.slice(2)
if (!cli || (flag && flag !== '--check')) {
  throw new Error('Usage: node scripts/docs/render-architecture.mjs <archify.mjs> [--check]')
}

const names = readdirSync(specs)
  .filter((name) => name.endsWith('.json'))
  .sort()
const maps = new Map(
  names.map((name) => [name.slice(0, -5), JSON.parse(readFileSync(join(specs, name), 'utf8'))])
)
assert.ok(maps.has('mico-domains'), 'Missing domain overview')

// Text and layout can vary, but readers must be able to trace the same paths in either language.
function topology(map) {
  return {
    type: map.diagram_type,
    repository: map.meta.repository,
    mainPath: map.mainPath,
    nodes: (map.components ?? map.nodes).map(({ id, sources, drilldowns }) => [
      id,
      sources,
      drilldowns?.map((link) => link.href.replace('.zh-CN.', '.'))
    ]),
    edges: (map.connections ?? map.edges).map(({ from, to, citations }) => [from, to, citations])
  }
}

for (const [stem, map] of maps) {
  const zh = stem.endsWith('.zh-CN')
  const base = stem.replace(/\.zh-CN$/, '')
  const parent = zh ? 'mico-domains.zh-CN' : 'mico-domains'
  if (stem !== parent) {
    const overview = maps.get(parent)
    assert.ok(
      overview?.components.some((node) =>
        node.drilldowns?.some((link) => link.href === stem + '.html')
      ),
      'Missing link from the domain overview to ' + stem
    )
  }
  assert.equal(map.meta.locale, zh ? 'zh-CN' : 'en', stem)
  assert.equal(map.meta.output, `docs/diagrams/${stem}.html`, stem)
  assert.equal(map.meta.parentHref, stem === parent ? undefined : parent + '.html', stem)
  const other = maps.get(zh ? base : base + '.zh-CN')
  assert.ok(other, 'Missing translation for ' + stem)
  assert.deepEqual(topology(map), topology(other), stem)
  for (const node of map.components ?? map.nodes) {
    for (const link of node.drilldowns ?? []) {
      const target = maps.get(link.href.replace(/\.html$/, ''))
      assert.ok(
        target &&
          target.meta.locale === map.meta.locale &&
          target.diagram_type === link.diagram_type,
        `Invalid drilldown from ${stem} to ${link.href}`
      )
    }
  }
}

const output = flag ? join(root, 'out/diagram-check') : dir
mkdirSync(output, { recursive: true })
for (const [stem, map] of maps) {
  for (const ext of ['html', 'svg']) {
    const file = stem + '.' + ext
    const target = join(output, file)
    execFileSync(
      process.execPath,
      [
        resolve(cli),
        ext === 'html' ? 'render' : 'export-svg',
        map.diagram_type,
        join(specs, stem + '.json'),
        target,
        '--repo-root',
        root,
        '--quality',
        'showcase',
        ...(ext === 'svg' ? ['--theme', 'light'] : [])
      ],
      { cwd: root, stdio: 'inherit' }
    )
    if (flag) {
      assert.ok(
        readFileSync(target).equals(readFileSync(join(dir, file))),
        'Stale diagram: ' + file
      )
    }
  }
}

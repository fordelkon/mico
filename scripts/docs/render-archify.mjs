import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const root = fileURLToPath(new URL('../../', import.meta.url))
const diagrams = join(root, 'docs/diagrams')
const sources = join(diagrams, 'archify')
const [skill, ...options] = process.argv.slice(2)
if (!skill || options.some((option) => option !== '--check')) {
  throw new Error('Usage: node scripts/docs/render-archify.mjs <archify-skill-dir> [--check]')
}

const cli = resolve(skill, 'bin/archify.mjs')
const exporter = resolve(skill, 'bin/export-svg.mjs')
const scratch = join(root, '.archify')
mkdirSync(scratch, { recursive: true })
const run = mkdtempSync(join(scratch, 'maps-'))
const outputs = new Map()
const specs = readdirSync(sources).filter((name) => /^mico-.*\.json$/.test(name))
if (!specs.length) throw new Error('No Archify sources found.')
console.log(`Archify evidence: ${run}`)

function evidence(spec) {
  return {
    repository: spec.meta.repository,
    nodes: (spec.components ?? spec.nodes).map(({ id, type, sources }) => [id, type, sources]),
    edges: (spec.connections ?? spec.edges).map(({ from, to, citations }) => [from, to, citations])
  }
}

const jobs = specs.sort().map((name) => {
  const source = join(sources, name)
  const spec = JSON.parse(readFileSync(source, 'utf8'))
  const stem = basename(name, '.json')
  const html = join(run, `${stem}.html`)
  const svg = join(run, `${stem}.svg`)
  const locale = stem.endsWith('.zh-CN') ? 'zh-CN' : 'en'
  const sibling = locale === 'zh-CN' ? stem.slice(0, -6) : `${stem}.zh-CN`
  if (
    spec.meta.locale !== locale ||
    !specs.includes(`${sibling}.json`) ||
    spec.meta.output !== `docs/diagrams/${stem}.html`
  ) {
    throw new Error(`Check the language pair and meta.output in ${name}`)
  }
  if (locale === 'en') {
    const translation = JSON.parse(readFileSync(join(sources, `${sibling}.json`), 'utf8'))
    if (!isDeepStrictEqual(evidence(spec), evidence(translation))) {
      throw new Error(`Diagram structure or source citations differ between languages in ${name}`)
    }
  }
  return { source, spec, html, svg }
})

// Archify locks the HTML directory. Keep the original exports and receipts together.
for (const { source, spec, html, svg } of jobs) {
  execFileSync(
    process.execPath,
    [
      cli,
      'finalize',
      spec.diagram_type,
      source,
      html,
      '--repo-root',
      root,
      '--quality',
      'showcase',
      '--out-dir',
      join(run, 'checks')
    ],
    { cwd: root, stdio: 'inherit' }
  )
  execFileSync(process.execPath, [exporter, html, svg, 'auto'], { cwd: root, stdio: 'inherit' })
  for (const file of [html, svg]) {
    // Apply the repository whitespace convention only to the published copies.
    const content = readFileSync(file, 'utf8')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+$/gm, '')
    outputs.set(join(diagrams, basename(file)), content)
  }
}

// Finish every browser check and export before updating the documentation.
for (const [target, content] of outputs) {
  if (options.includes('--check')) {
    if (readFileSync(target, 'utf8') !== content) throw new Error(`Stale diagram: ${target}`)
  } else {
    writeFileSync(target, content)
  }
}
console.log(
  `${options.includes('--check') ? 'Verified' : 'Rendered'} ${outputs.size} diagram files.`
)

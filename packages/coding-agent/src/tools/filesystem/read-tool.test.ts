import { realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createTemporaryWorkspace, removeTemporaryPaths } from '../../test-helpers'
import { createEditTool } from './edit-tool'
import { FileContentTracker, computeContentHash } from './file-content-tracker'
import { createReadTool } from './read-tool'

describe('Read tool 15-format auto-outline', () => {
  afterEach(() => removeTemporaryPaths())

  async function createContext() {
    const cwd = await createTemporaryWorkspace('mico-read-outline-')
    return { cwd, toolCallId: 'read-outline', signal: new AbortController().signal }
  }

  it('user reads a large Markdown document when offset and limit are omitted, then Read returns a heading JumpTable skipping fenced blocks', async () => {
    const context = await createContext()
    const sections: string[] = ['# System Architecture', 'Overview paragraph.', '']
    for (let i = 1; i <= 18; i += 1) {
      sections.push(`## Section ${i}`)
      sections.push('```md')
      sections.push(`# Ignored Fenced Heading ${i}`)
      sections.push('```')
      for (let line = 0; line < 28; line += 1) {
        sections.push(`Body line ${line} for section ${i} describing invariants and contracts.`)
      }
      sections.push('')
    }
    const content = sections.join('\n')
    await writeFile(join(context.cwd, 'ARCHITECTURE.md'), content, 'utf8')

    const result = await createReadTool().execute({ file_path: 'ARCHITECTURE.md' }, context)

    expect(result.details).toMatchObject({
      path: 'ARCHITECTURE.md',
      mode: 'outline'
    })
    const jumpTableIndex = result.output.indexOf('[Symbol outline (JumpTable)]')
    expect(jumpTableIndex).toBeGreaterThan(-1)
    const jumpTableSection = result.output.slice(jumpTableIndex)
    expect(jumpTableSection).toContain('# System Architecture')
    expect(jumpTableSection).toContain('## Section 1')
    expect(jumpTableSection).toContain('## Section 18')
    expect(jumpTableSection).not.toContain('Ignored Fenced Heading')
    expect(result.output.length).toBeLessThan(content.length * 0.3)

    // Explicit offset bypasses auto-outline and returns verbatim lines.
    const verbatim = await createReadTool().execute(
      { file_path: 'ARCHITECTURE.md', offset: 1, limit: 10 },
      context
    )
    expect(verbatim.details).not.toHaveProperty('mode')
    expect(verbatim.output).toContain('# System Architecture')
  })

  it('user reads large JSON, YAML, SQL, CSS, and Shell files when unbounded, then Read returns structured JumpTables for each format', async () => {
    const context = await createContext()
    const tool = createReadTool()

    const bigJsonLines = ['{']
    for (let i = 0; i < 12; i += 1) {
      bigJsonLines.push(`  "section_${i}": [`)
      for (let j = 0; j < 44; j += 1) {
        const comma = j < 43 ? ',' : ''
        bigJsonLines.push(`    "entry-${i}-${j}-payload-value"${comma}`)
      }
      bigJsonLines.push(i < 11 ? '  ],' : '  ]')
    }
    bigJsonLines.push('}')
    await writeFile(join(context.cwd, 'config.json'), bigJsonLines.join('\n'), 'utf8')

    const bigYamlLines = ['version: 2', 'services:']
    for (let i = 0; i < 12; i += 1) {
      bigYamlLines.push(`  svc_${i}:`)
      for (let j = 0; j < 44; j += 1) {
        bigYamlLines.push(`    env_${j}: "value-${i}-${j}"`)
      }
    }
    await writeFile(join(context.cwd, 'compose.yaml'), bigYamlLines.join('\n'), 'utf8')

    const bigSqlLines = ['-- migration: 001_bootstrap']
    for (let i = 0; i < 12; i += 1) {
      bigSqlLines.push(`CREATE TABLE table_${i} (`)
      for (let j = 0; j < 44; j += 1) {
        const comma = j < 43 ? ',' : ''
        bigSqlLines.push(`  col_${j} TEXT NOT NULL${comma}`)
      }
      bigSqlLines.push(');')
    }
    await writeFile(join(context.cwd, 'schema.sql'), bigSqlLines.join('\n'), 'utf8')

    const bigCssLines = [':root {', '  --color-bg: #fff;', '}']
    for (let i = 0; i < 12; i += 1) {
      bigCssLines.push(`.panel-${i} {`)
      for (let j = 0; j < 44; j += 1) {
        bigCssLines.push(`  --token-${j}: ${j}px;`)
      }
      bigCssLines.push('}')
    }
    await writeFile(join(context.cwd, 'theme.css'), bigCssLines.join('\n'), 'utf8')

    const bigShLines = ['#!/usr/bin/env bash']
    for (let i = 0; i < 12; i += 1) {
      bigShLines.push(`task_${i}() {`)
      for (let j = 0; j < 44; j += 1) {
        bigShLines.push(`  echo "step ${i}-${j}"`)
      }
      bigShLines.push('}')
    }
    await writeFile(join(context.cwd, 'deploy.sh'), bigShLines.join('\n'), 'utf8')

    const jsonRes = await tool.execute({ file_path: 'config.json' }, context)
    expect(jsonRes.details).toMatchObject({ mode: 'outline' })
    expect(jsonRes.output).toContain('"section_11": [...]')

    const yamlRes = await tool.execute({ file_path: 'compose.yaml' }, context)
    expect(yamlRes.details).toMatchObject({ mode: 'outline' })
    expect(yamlRes.output).toContain('services:')
    expect(yamlRes.output).toContain('svc_11:')

    const sqlRes = await tool.execute({ file_path: 'schema.sql' }, context)
    expect(sqlRes.details).toMatchObject({ mode: 'outline' })
    expect(sqlRes.output).toContain('-- migration: 001_bootstrap')
    expect(sqlRes.output).toContain('CREATE TABLE table_11')

    const cssRes = await tool.execute({ file_path: 'theme.css' }, context)
    expect(cssRes.details).toMatchObject({ mode: 'outline' })
    expect(cssRes.output).toContain(':root')
    expect(cssRes.output).toContain('.panel-11')

    const shRes = await tool.execute({ file_path: 'deploy.sh' }, context)
    expect(shRes.details).toMatchObject({ mode: 'outline' })
    expect(shRes.output).toContain('task_11()')
  })

  it('user reads an auto-outlined file when contentTracker is attached, then tracker stores the full file hash without changing Read output', async () => {
    const context = await createContext()
    const tracker = new FileContentTracker()
    const sections: string[] = ['# Outline CAS Test', '']
    for (let i = 1; i <= 20; i += 1) {
      sections.push(`## Heading ${i}`)
      for (let line = 0; line < 26; line += 1) {
        sections.push(`Paragraph line ${i}-${line} padding content for outline threshold.`)
      }
      sections.push('')
    }
    const content = sections.join('\n')
    const filePath = join(context.cwd, 'GUIDE.md')
    await writeFile(filePath, content, 'utf8')

    const result = await createReadTool({ contentTracker: tracker }).execute(
      { file_path: 'GUIDE.md' },
      context
    )

    expect(result.details).toMatchObject({ path: 'GUIDE.md', mode: 'outline' })
    expect(result.output).not.toContain('contentHash')
    const canonical = await realpath(filePath)
    expect(tracker.get(canonical)?.sha256).toBe(computeContentHash(content))
  })

  it('user reads a BOM file when tracking content, then Edit succeeds without CAS conflict', async () => {
    const context = await createContext()
    const tracker = new FileContentTracker()
    const readTool = createReadTool({ contentTracker: tracker })
    const editTool = createEditTool({ contentTracker: tracker })

    const bomSource = '\uFEFFexport const count = 1\n'
    const bomPath = join(context.cwd, 'bom.ts')
    await writeFile(bomPath, bomSource, 'utf8')

    const readRes = await readTool.execute({ file_path: 'bom.ts' }, context)
    expect(readRes.output).toBe('export const count = 1\n')
    const canonicalBom = await realpath(bomPath)
    expect(tracker.get(canonicalBom)?.sha256).toBe(computeContentHash(bomSource))

    const editRes = await editTool.execute(
      { file_path: 'bom.ts', old_string: 'count = 1', new_string: 'count = 2' },
      context
    )
    expect(editRes.output).toContain('Successfully replaced 1 occurrence(s) in bom.ts.')
  })
})

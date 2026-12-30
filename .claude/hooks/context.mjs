import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readlink, realpath, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Adapted from delkon.us.kg/.claude/hooks/context.mjs; keep canonical path handling.
const scriptRoot = fileURLToPath(new URL('../../', import.meta.url))
const root = await realpath(process.env.CLAUDE_PROJECT_DIR || scriptRoot)
process.stdin.setEncoding('utf8')
let rawInput = ''
for await (const chunk of process.stdin) rawInput += chunk
const input = JSON.parse(rawInput)
const filePath = input.tool_input?.file_path

if (['Read', 'Edit', 'Write'].includes(input.tool_name) && typeof filePath === 'string') {
  const requested = path.resolve(input.cwd || root, filePath)
  const resolved = await resolveNewPath(requested)
  const relative = path.relative(root, resolved).split(path.sep).join('/')
  if (relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative)) {
    const documents = []
    if (
      relative.startsWith('.claude/hooks/') ||
      relative === '.claude/settings.json' ||
      relative.startsWith('.agents/skills/') ||
      ['AGENTS.md', 'CLAUDE.md'].includes(relative) ||
      relative === 'docs/agent-guide.md' ||
      relative.startsWith('docs/agent-context-')
    ) {
      documents.push('docs/agent-context-loading.md', 'docs/agent-guide.md')
    }
    if (
      relative.startsWith('src/') ||
      relative.startsWith('packages/') ||
      relative.startsWith('build/') ||
      /^(?:[^/]+\.config\.[^/]+|tsconfig[^/]*\.json|package\.json|pnpm-(?:workspace\.yaml|lock\.yaml)|electron-builder\.[^/]+|biome\.jsonc?|\.oxlintrc\.json)$/.test(
        relative
      )
    ) {
      documents.push('docs/agent-guide.md')
    }
    if (/(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[^/]+$/.test(relative)) {
      documents.push('docs/testing.md')
    }
    if (relative.endsWith('.css')) documents.push('docs/styling.md')
    const owner =
      /^packages\/(ui|ai-providers|agent-core|coding-agent|plugin-governance|plugin-code-mode|plugin-context|plugin-knowledge|plugin-subagents|agent-runtime|protocol|eval)\/src\//.exec(
        relative
      )?.[1]
    if (owner) documents.push(`packages/${owner}/README.md`)
    if (relative.startsWith('scripts/eval/')) documents.push('packages/eval/README.md')
    if (relative.startsWith('tests/e2e/')) documents.push('tests/e2e/README.md')
    if (
      (/^(src\/|packages\/[^/]+\/src\/)/.test(relative) && /(^|\/)index\.ts$/.test(relative)) ||
      relative.startsWith('src/shared/ipc/') ||
      relative === 'src/shared/IpcChannel.ts' ||
      relative.startsWith('src/renderer/api/') ||
      /^scripts\/lint\/architecture(?:\.test)?\.mjs$/.test(relative) ||
      relative === 'eslint.config.mjs'
    ) {
      documents.push('docs/design.md')
    }

    const pending = []
    for (const document of new Set(documents)) {
      // A direct read may be partial. Skip the echo without marking the whole document as seen.
      if (input.tool_name === 'Read' && relative === document) continue
      const content = await readFile(path.join(root, document), 'utf8')
      const digest = createHash('sha256').update(`${root}\0${document}\0${content}`).digest('hex')
      const session = input.session_id
      let first = true
      if (typeof session === 'string' && session.length > 0) {
        const state = path.join(os.tmpdir(), 'agent-context')
        await mkdir(state, { recursive: true, mode: 0o700 })
        const key = createHash('sha256').update(`${session}\0${digest}`).digest('hex')
        try {
          await writeFile(path.join(state, key), '', { flag: 'wx', mode: 0o600 })
        } catch (error) {
          if (error.code !== 'EEXIST') throw error
          first = false
        }
      }
      if (first) pending.push({ document, content })
    }
    if (pending.length > 0) {
      // PreToolUse context informs the next model request, not an already-emitted Edit.
      const contexts = pending.map(
        ({ document, content }) => `Project context from ${document}:\n\n${content}`
      )
      systemReminder(contexts.join('\n\n'))
    }
  }
}

async function resolveNewPath(requested) {
  const suffix = []
  let ancestor = requested
  let links = 0
  while (true) {
    try {
      return path.join(await realpath(ancestor), ...suffix)
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    }
    // realpath cannot resolve dangling links; inspect them before falling back to a parent.
    const entry = await lstat(ancestor).catch((error) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    })
    if (entry?.isSymbolicLink()) {
      if (++links > 40) {
        throw Object.assign(new Error('Too many symbolic links while resolving project path'), {
          code: 'ELOOP'
        })
      }
      ancestor = path.resolve(path.dirname(ancestor), await readlink(ancestor), ...suffix)
      suffix.length = 0
    } else {
      suffix.unshift(path.basename(ancestor))
      ancestor = path.dirname(ancestor)
    }
  }
}

function systemReminder(context) {
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: context }
    })}\n`
  )
}

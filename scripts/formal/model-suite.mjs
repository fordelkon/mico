import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

const skippedDirs = new Set(['node_modules', 'dist', 'out'])

export function collectModels(directory) {
  const entries = readdirSync(directory, { withFileTypes: true })
  const files = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name))
  const models = []
  for (const name of files) {
    if (name.endsWith('.tla')) {
      const config = name.replace(/\.tla$/u, '.cfg')
      if (!files.has(config))
        throw new Error('Missing TLA+ configuration: ' + join(directory, config))
      models.push(join(directory, name))
    } else if (basename(directory) === 'models' && name.endsWith('.cfg')) {
      const spec = name.replace(/\.cfg$/u, '.tla')
      if (!files.has(spec)) throw new Error('Orphan TLA+ configuration: ' + join(directory, name))
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory() && !skippedDirs.has(entry.name)) {
      models.push(...collectModels(join(directory, entry.name)))
    }
  }
  return models
}

// Each mutation targets one action in a disposable copy. A syntax error or a
// different counterexample must never count as evidence for the named property.
export const controls = [
  {
    model: 'packages/agent-runtime/models/FollowUpQueue',
    property: 'RejectedAdmissionPreservesQueue',
    action: 'RollbackTx',
    from: 'UNCHANGED <<queueIds, queueTexts, accepted, acceptedText>>',
    to: "queueIds' = Tail(queueIds)\n  /\\ queueTexts' = Tail(queueTexts)\n  /\\ UNCHANGED <<accepted, acceptedText>>"
  },
  {
    model: 'packages/plugin-code-mode/models/CodeModeApprovalReplay',
    property: 'DualTaintRequiresPriorApproval',
    action: 'ExecuteExternalReadLowRisk',
    from: '~(privateRead /\\ untrustedIngested)',
    to: 'TRUE'
  },
  {
    model: 'packages/agent-runtime/models/CompactionTurnAdmission',
    property: 'NoAcceptWithUnknown',
    action: 'CommitMidTurnCompaction',
    from: '~hasUnknownOutcome',
    to: 'TRUE'
  },
  {
    model: 'src/main/ai/mcp/models/McpCallRevalidation',
    property: 'NoStaleDispatch',
    action: 'PrepareComplete(c)',
    from: "poolVerified' = matches",
    to: "poolVerified' = Tools"
  }
]

export async function runControl(root, control, check) {
  const source = join(root, control.model)
  const text = readFileSync(source + '.tla', 'utf8').replace(/\r\n/gu, '\n')
  const start = text.indexOf('\n' + control.action + ' ==\n')
  const end = text.indexOf('\n\n', start + 1)
  const action = text.slice(start, end)
  if (start < 0 || end < 0 || action.split(control.from).length !== 2) {
    throw new Error('Update the negative control for ' + control.action)
  }
  const temp = mkdtempSync(join(tmpdir(), 'mico-tla-'))
  try {
    const target = join(temp, basename(source))
    writeFileSync(target + '.tla', text.replace(action, action.replace(control.from, control.to)))
    copyFileSync(source + '.cfg', target + '.cfg')
    return await check(target + '.tla', control.property)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

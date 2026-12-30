import { redactSecrets } from '@mico/coding-agent/primitives'

import type { WorkspaceGitFileDiff } from '@shared/ipc/schemas/workspace-inspector'

import { readWorkspaceFilePreview } from './file-tree'
import { execGit, probeGitWorkspace, spawnGitBounded } from './git-runner'
import { decodeUtf8Clean, resolveContainedPath } from './path-containment'

export const MAX_DIFF_BYTES = 128 * 1024

const BINARY_DIFF_MARKER_RE = /^(?:Binary files .+ and .+ differ|GIT binary patch)$/m

type SyntheticDiffResult = {
  readonly diff: string
  readonly truncated: boolean
}

function formatSyntheticUntrackedDiff(
  relativePath: string,
  text: string,
  maxBytes: number
): SyntheticDiffResult {
  const headerLines = [
    `diff --git a/${relativePath} b/${relativePath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relativePath}`
  ]
  if (text.length === 0) {
    const raw = `${headerLines.join('\n')}\n`
    const buf = Buffer.from(raw, 'utf8')
    if (buf.length > maxBytes) {
      return { diff: decodeUtf8Clean(buf.subarray(0, maxBytes), true), truncated: true }
    }
    return { diff: raw, truncated: false }
  }
  const endsWithNewline = text.endsWith('\n')
  const bodyText = endsWithNewline ? text.slice(0, -1) : text
  const lines = bodyText.split('\n')
  const diffLines = [
    ...headerLines,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`)
  ]
  if (!endsWithNewline) {
    diffLines.push('\\ No newline at end of file')
  }
  const raw = `${diffLines.join('\n')}\n`
  const buf = Buffer.from(raw, 'utf8')
  if (buf.length > maxBytes) {
    return { diff: decodeUtf8Clean(buf.subarray(0, maxBytes), true), truncated: true }
  }
  return { diff: raw, truncated: false }
}

async function isFileUntracked(realRoot: string, relativePath: string): Promise<boolean> {
  const statusStdout = await execGit(
    ['status', '--porcelain=v1', '-z', '--', relativePath],
    realRoot
  )
  return statusStdout.split('\0').some((record) => record.startsWith('?? '))
}

/**
 * Produces a bounded, secret-redacted unified git diff for a single workspace-contained path.
 */
export async function getWorkspaceGitFileDiff(
  rootPath: string,
  relativePath: string
): Promise<WorkspaceGitFileDiff> {
  try {
    return await readGitDiff(rootPath, relativePath)
  } catch (error) {
    // Native filesystem failures include absolute paths, unlike our validation errors.
    if (error instanceof Error && 'code' in error) {
      throw new Error('Cannot read the changed file. Check the file location and permissions.')
    }
    throw error
  }
}

async function readGitDiff(rootPath: string, relativePath: string): Promise<WorkspaceGitFileDiff> {
  const contained = await resolveContainedPath(rootPath, relativePath, { allowMissing: true })
  const workspace = await probeGitWorkspace(contained.realRoot)
  if (!workspace) {
    return {
      path: contained.relativePath,
      diff: '',
      truncated: false,
      isBinary: false,
      redactedSecretsCount: 0
    }
  }

  let diffBuffer: Buffer
  let truncated: boolean

  if (workspace.hasHead) {
    const headDiff = await spawnGitBounded(
      ['diff', 'HEAD', '--no-ext-diff', '--no-textconv', '--', contained.relativePath],
      contained.realRoot,
      MAX_DIFF_BYTES
    )
    diffBuffer = headDiff.buffer
    truncated = headDiff.truncated
  } else {
    const cachedDiff = await spawnGitBounded(
      ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--', contained.relativePath],
      contained.realRoot,
      MAX_DIFF_BYTES
    )
    diffBuffer = cachedDiff.buffer
    truncated = cachedDiff.truncated

    if (!truncated) {
      const remaining = MAX_DIFF_BYTES - diffBuffer.length
      const unstagedDiff = await spawnGitBounded(
        ['diff', '--no-ext-diff', '--no-textconv', '--', contained.relativePath],
        contained.realRoot,
        remaining
      )
      if (unstagedDiff.buffer.length > 0) {
        if (diffBuffer.length === 0) {
          diffBuffer = unstagedDiff.buffer
        } else {
          const needsSeparator = diffBuffer[diffBuffer.length - 1] !== 0x0a
          const parts = needsSeparator
            ? [diffBuffer, Buffer.from('\n', 'utf8'), unstagedDiff.buffer]
            : [diffBuffer, unstagedDiff.buffer]
          const combined = Buffer.concat(parts)
          if (combined.length > MAX_DIFF_BYTES) {
            diffBuffer = combined.subarray(0, MAX_DIFF_BYTES)
            truncated = true
          } else {
            diffBuffer = combined
          }
        }
      }
      if (unstagedDiff.truncated) {
        truncated = true
      }
    }
  }

  if (diffBuffer.length === 0 && contained.exists) {
    if (await isFileUntracked(contained.realRoot, contained.relativePath)) {
      const preview = await readWorkspaceFilePreview(contained.realRoot, contained.relativePath)
      if (preview.isBinary) {
        return {
          path: contained.relativePath,
          diff: '',
          truncated: false,
          isBinary: true,
          redactedSecretsCount: 0
        }
      }
      const synthetic = formatSyntheticUntrackedDiff(
        contained.relativePath,
        preview.text,
        MAX_DIFF_BYTES
      )
      return {
        path: contained.relativePath,
        diff: synthetic.diff,
        truncated: preview.truncated || synthetic.truncated,
        isBinary: false,
        redactedSecretsCount: preview.redactedSecretsCount
      }
    }
    return {
      path: contained.relativePath,
      diff: '',
      truncated: false,
      isBinary: false,
      redactedSecretsCount: 0
    }
  }

  if (diffBuffer.includes(0)) {
    return {
      path: contained.relativePath,
      diff: '',
      truncated: false,
      isBinary: true,
      redactedSecretsCount: 0
    }
  }

  const rawDiffText = decodeUtf8Clean(diffBuffer, truncated)
  if (BINARY_DIFF_MARKER_RE.test(rawDiffText)) {
    return {
      path: contained.relativePath,
      diff: '',
      truncated: false,
      isBinary: true,
      redactedSecretsCount: 0
    }
  }

  const redacted = redactSecrets(rawDiffText)
  return {
    path: contained.relativePath,
    diff: redacted.text,
    truncated,
    isBinary: false,
    redactedSecretsCount: redacted.redactedCount
  }
}

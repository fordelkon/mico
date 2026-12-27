import { Button } from '@mico/ui'
import { MxcToolRootsSchema } from '@shared/ipc/schemas/agent-settings'
import * as React from 'react'
import { useSystemSettings } from '../use-system-settings'
import type { PolicyPatch } from './policy-page'

const labels = new Map([
  ['node', 'Node.js'],
  ['python', 'Python'],
  ['git', 'Git'],
  ['rust', 'Rust'],
  ['go', 'Go'],
  ['dotnet', '.NET'],
  ['java', 'Java'],
  ['pwsh', 'PowerShell'],
  ['cmake', 'CMake'],
  ['bun', 'Bun']
])

function DetectedToolchains({
  windows,
  preferred,
  saving,
  patch
}: {
  windows: boolean
  preferred: string[]
  saving: boolean
  patch: PolicyPatch
}): React.JSX.Element {
  const { data, busy, error, reload } = useSystemSettings('toolchains')
  const [expanded, setExpanded] = React.useState(false)
  const [warning, setWarning] = React.useState('')
  const groups = new Map<string, string[]>()
  if (data?.kind === 'toolchains') {
    for (const { name, bin, root } of data.installations) {
      const folders = groups.get(name) ?? []
      const path = windows ? root : bin
      if (!folders.includes(path)) folders.push(path)
      groups.set(name, folders)
    }
  }
  function prefer(folder: string) {
    const next = [
      folder,
      ...preferred.filter((item) =>
        windows ? item.toLowerCase() !== folder.toLowerCase() : item !== folder
      )
    ]
    if (windows) {
      const parsed = MxcToolRootsSchema.safeParse(next)
      if (!parsed.success) {
        setWarning(parsed.error.issues[0]?.message ?? 'Choose another installation folder.')
        return
      }
      void patch({ sandbox: { mxcToolRoots: parsed.data } })
    } else if (next.length <= 12) {
      void patch({ sandbox: { macToolBins: next } })
    } else {
      setWarning('Clear your preferences before adding more than 12 folders.')
    }
  }
  const alternatives = [...groups.values()].some((folders) => folders.length > 1)
  return (
    <div className="space-y-2 px-4">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-[13px] font-medium text-text-primary">Detected tools</h4>
        <Button
          disabled={busy || saving}
          ink={false}
          onClick={reload}
          size="xs"
          type="button"
          variant="ghost"
        >
          {busy ? 'Checking…' : 'Rescan'}
        </Button>
      </div>
      <p className="text-xs text-text-secondary">
        {windows
          ? 'MXC checks the first matching installation for each tool. Preferring a folder grants read access in all workspaces.'
          : 'Preferred folders move ahead of other tools on PATH for all workspaces.'}{' '}
        Workspace restrictions still apply.
      </p>
      {error ? (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      ) : null}
      {!busy && !error && !groups.size ? (
        <p className="text-xs text-text-secondary">No supported installations found.</p>
      ) : null}
      {[...groups].map(([name, folders]) => (
        <div
          key={name}
          className="grid grid-cols-[5rem_minmax(0,1fr)] items-baseline gap-2 text-xs"
        >
          <span className="font-medium text-text-primary">{labels.get(name) ?? name}</span>
          <div className="space-y-1">
            {folders.slice(0, expanded ? folders.length : 1).map((folder, index) => (
              <div key={folder} className="flex flex-wrap items-center gap-1">
                <span className="min-w-28 flex-1 font-mono break-all text-text-secondary">
                  {folder}
                </span>
                {index > 0 ? (
                  <Button
                    aria-label={'Prefer ' + folder}
                    disabled={busy || saving}
                    ink={false}
                    onClick={() => prefer(folder)}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    {windows ? 'Allow and prefer' : 'Prefer'}
                  </Button>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ))}
      {warning ? (
        <p role="alert" className="text-xs text-danger">
          {warning}
        </p>
      ) : null}
      {alternatives ? (
        <Button
          aria-expanded={expanded}
          ink={false}
          onClick={() => setExpanded(!expanded)}
          size="xs"
          type="button"
          variant="ghost"
        >
          {expanded ? 'Hide other installations' : 'Show other installations'}
        </Button>
      ) : null}
      {!windows && preferred.length > 0 ? (
        <Button
          disabled={saving}
          ink={false}
          onClick={() => void patch({ sandbox: { macToolBins: [] } })}
          size="xs"
          type="button"
          variant="ghost"
        >
          Clear tool preferences
        </Button>
      ) : null}
    </div>
  )
}

export { DetectedToolchains }

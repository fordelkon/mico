import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Input,
  Toggle
} from '@mico/ui'
import { MxcToolRootsSchema } from '@shared/ipc/schemas/agent-settings'
import * as React from 'react'
import { SettingsRow } from '../settings-row'
import { SettingsHelpTip } from '../settings-shell'
import type { PolicyPatch } from './policy-page'

function MxcToolFolders({
  roots,
  saving,
  patch
}: {
  roots: string[]
  saving: boolean
  patch: PolicyPatch
}): React.JSX.Element {
  const inputId = React.useId()
  const [draft, setDraft] = React.useState('')
  const [error, setError] = React.useState<string>()

  const add = async () => {
    const result = MxcToolRootsSchema.safeParse([...roots, draft])
    if (!result.success) {
      setError(result.error.issues[0]?.message)
      return
    }
    const saved = await patch((current) => ({
      sandbox: { mxcToolRoots: [...(current.sandbox.mxcToolRoots ?? []), draft] }
    }))
    if (saved) setDraft('')
  }

  return (
    <div className="space-y-2.5 px-4">
      <div className="flex items-center gap-1.5">
        <label className="text-[13px] font-medium text-text-primary" htmlFor={inputId}>
          Windows tool folders
        </label>
        <SettingsHelpTip
          content="Add up to 12 installation folders for Rust, MSVC, Windows SDK, Git, Go, Node.js, Python, .NET, Java, CMake or PowerShell. MXC checks these folders in order before automatic detection."
          label="About Windows tool folders"
        />
      </div>
      <p className="text-xs text-text-secondary" id={inputId + '-help'}>
        Add a trusted installation folder or Rustup home if automatic detection misses a tool. MXC
        gives sandboxed commands read-only access to matching installations in every workspace.
      </p>
      {roots.map((root) => (
        <div className="flex items-center gap-2" key={root}>
          <span className="min-w-0 flex-1 font-mono text-xs break-all">{root}</span>
          <Button
            aria-label={'Remove tool folder ' + root}
            disabled={saving}
            ink={false}
            onClick={() => {
              setError(undefined)
              void patch((current) => ({
                sandbox: {
                  mxcToolRoots: (current.sandbox.mxcToolRoots ?? []).filter((path) => path !== root)
                }
              }))
            }}
            size="sm"
            type="button"
            variant="ghost"
          >
            Remove
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-describedby={inputId + '-help'}
          aria-invalid={Boolean(error) || undefined}
          className="h-8 min-w-36 flex-1 font-mono text-xs"
          disabled={saving}
          id={inputId}
          ink={false}
          onChange={(event) => {
            setError(undefined)
            setDraft(event.target.value)
          }}
          placeholder="D:\Rust\.rustup"
          value={draft}
        />
        <Button
          disabled={saving || !draft.trim()}
          ink={false}
          onClick={() => void add()}
          size="sm"
          type="button"
          variant="outline"
        >
          Allow read access
        </Button>
      </div>
      {error ? (
        <p className="text-xs text-danger" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  )
}

function MxcGitAccess({
  enabled,
  saving,
  patch
}: {
  enabled: boolean
  saving: boolean
  patch: PolicyPatch
}): React.JSX.Element {
  const [confirmOpen, setConfirmOpen] = React.useState(false)
  const save = (mxcReadGitMetadata: boolean) => {
    void patch({ sandbox: { mxcReadGitMetadata } })
  }
  return (
    <>
      <SettingsRow
        title="Read Git metadata"
        help="Give MXC commands read-only access to the .git directory at each workspace root. Git configuration and history may contain credentials."
      >
        <Toggle
          aria-label="Read Git metadata"
          data-settings-hit="permissions-git"
          checked={enabled}
          disabled={saving}
          onCheckedChange={(checked) => (checked ? setConfirmOpen(true) : save(false))}
        />
      </SettingsRow>
      <AlertDialog onOpenChange={setConfirmOpen} open={confirmOpen}>
        <AlertDialogContent seed="mxc-read-git-metadata">
          <AlertDialogHeader>
            <AlertDialogTitle>Allow Git metadata access in all workspaces?</AlertDialogTitle>
            <AlertDialogDescription>
              Any command in MXC can read repository history and configuration, which may contain
              credentials. Only regular .git directories at workspace roots are supported. This
              setting only grants read-only access; approved Git commands are authorized separately
              and cannot modify .git/hooks.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel ink={false}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={saving} ink={false} onClick={() => save(true)}>
              Allow Git reads
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export { MxcGitAccess, MxcToolFolders }

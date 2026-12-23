import {
  Button,
  Field,
  FieldLabel,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  RadioSelect,
  Spinner,
  Textarea,
  Toggle
} from '@mico/ui'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type { GitPreferences } from '@shared/ipc/schemas/workspace-settings'
import { Check, Copy, GitBranch, GitCommitHorizontal, Terminal } from 'lucide-react'
import * as React from 'react'

import { SettingsSegmentedControl, settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { SettingsAlert, SettingsPageShell, SettingsSectionCard } from '../settings-shell'
import { projectOptions, withProjectSettings } from '../workspaces/project-options'
import { useWorkspaceSettings } from '../workspaces/use-workspace-settings'

const formats = [
  { value: 'auto', label: 'Auto' },
  { value: 'conventional', label: 'Conventional' },
  { value: 'plain', label: 'Plain' }
] as const

function WorktreeCommand(): React.JSX.Element {
  const [name, setName] = React.useState('')
  const [feedback, setFeedback] = React.useState('')
  const [copied, setCopied] = React.useState(false)
  const copyTimerRef = React.useRef<number | null>(null)

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  const valid = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)
  const command = valid ? `git worktree add -b ${name} ../${name}` : ''

  const copy = async (): Promise<void> => {
    if (!command) return
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
      setFeedback('Copied to clipboard.')
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        setCopied(false)
      }, 2000)
    } catch {
      setCopied(false)
      setFeedback('Could not copy. Select the command and copy it manually.')
    }
  }

  return (
    <SettingsSectionCard
      contentClassName="space-y-3.5"
      description="Prepare a command for a new branch in a sibling folder. Review and run it from your repository root."
      icon={<GitBranch />}
      title="Worktree"
    >
      <Field>
        <FieldLabel htmlFor="worktree-name">Branch and folder name</FieldLabel>
        <InputGroup className="border-border-subtle bg-surface-primary shadow-none" ink={false}>
          <InputGroupAddon>
            <GitBranch aria-hidden="true" className="size-3.5 text-text-tertiary" />
          </InputGroupAddon>
          <InputGroupInput
            className="font-mono text-xs"
            id="worktree-name"
            maxLength={64}
            onChange={(event) => {
              setName(event.target.value)
              setFeedback('')
              setCopied(false)
            }}
            placeholder="feature-search"
            spellCheck={false}
            value={name}
          />
        </InputGroup>
      </Field>
      {name && !valid ? (
        <p className="text-xs text-danger" role="alert">
          Start with a letter or number. Use only letters, numbers, hyphens or underscores.
        </p>
      ) : null}
      {command ? (
        <div className="flex items-center gap-2.5 rounded-lg border border-border-hairline bg-surface-well px-3.5 py-2.5">
          <Terminal aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
          <code className="min-w-0 flex-1 select-text font-mono text-xs text-text-primary wrap-anywhere">
            {command}
          </code>
          <Button
            className="shrink-0"
            ink={false}
            onClick={() => void copy()}
            size="xs"
            type="button"
            variant="outline"
          >
            {copied ? (
              <Check aria-hidden="true" className="size-3.5 text-success" />
            ) : (
              <Copy aria-hidden="true" className="size-3.5" />
            )}
            {copied ? 'Copied' : 'Copy'}
          </Button>
        </div>
      ) : null}
      {feedback ? (
        <p className="text-xs text-text-secondary" role="status">
          {feedback}
        </p>
      ) : null}
    </SettingsSectionCard>
  )
}

function GitSettings({ initialProjectId }: { initialProjectId?: string }): React.JSX.Element {
  const { projects, isLoading, error: projectsError } = useWorkspaceSettings()
  const { value, saving, error, update, reload } = usePreferences('workspace')
  const [scope, setScope] = React.useState(initialProjectId ?? '')
  const projectId = projects.some((project) => project.id === scope) ? scope : ''
  const current = value?.projects.find((item) => item.id === projectId)?.git
  const [draft, setDraft] = React.useState<GitPreferences | null>()
  const selected = draft === undefined ? current : draft
  const settings = selected ?? value?.git
  const inherited = Boolean(projectId && !selected)
  const [saved, setSaved] = React.useState(false)

  const edit = (next: GitPreferences | null): void => {
    setDraft(next)
    setSaved(false)
  }

  const save = async (): Promise<void> => {
    if (!value || draft === undefined) return
    const next = projectId
      ? withProjectSettings(value, projectId, { git: draft ?? undefined })
      : { ...value, git: draft ?? value.git }
    if (await update(next)) {
      setDraft(undefined)
      setSaved(true)
    }
  }

  return (
    <SettingsPageShell
      description="Guide the model when it drafts commit messages. These preferences leave your Git configuration untouched."
      icon={<GitBranch />}
      title="Git"
    >
      {projectsError ? <SettingsAlert>{projectsError}</SettingsAlert> : null}
      {error ? (
        <SettingsAlert
          action={
            !value ? (
              <Button ink={false} onClick={reload} size="sm" type="button" variant="outline">
                Retry
              </Button>
            ) : undefined
          }
        >
          {error}
        </SettingsAlert>
      ) : null}
      {isLoading || (!value && !error) ? (
        <div className="flex min-h-40 items-center justify-center">
          <Spinner aria-label="Loading Git settings" />
        </div>
      ) : settings ? (
        <SettingsSectionCard
          action={
            <RadioSelect
              aria-label="Git settings scope"
              className="max-w-64 truncate [&_span]:truncate"
              disabled={saving || draft !== undefined}
              ink={false}
              onValueChange={(id) => {
                setScope(id)
                setSaved(false)
              }}
              options={projectOptions(projects)}
              value={projectId}
            />
          }
          contentClassName={settingsRowListClass}
          description="Applies to new turns in project conversations."
          icon={<GitCommitHorizontal />}
          padded={false}
          title="Commit messages"
        >
          {projectId ? (
            <SettingsRow
              help="Inherit commit format, language, and instructions from global settings."
              htmlFor="inherit-git"
              title="Use global preferences"
            >
              <Toggle
                aria-label="Use global preferences"
                checked={inherited}
                disabled={saving}
                id="inherit-git"
                ink={false}
                onCheckedChange={(next) => edit(next ? null : (current ?? settings))}
              />
            </SettingsRow>
          ) : null}
          <fieldset
            className={`min-w-0 ${settingsRowListClass} disabled:opacity-60`}
            disabled={inherited || saving}
          >
            <SettingsRow
              help="Subject line convention used when drafting commit messages."
              title="Commit format"
            >
              <SettingsSegmentedControl
                aria-label="Commit format"
                disabled={inherited || saving}
                onValueChange={(format) => edit({ ...settings, format })}
                options={formats}
                value={settings.format}
              />
            </SettingsRow>
            <SettingsRow
              help="Leave blank to match the repository's existing history."
              htmlFor="commit-language"
              title="Language"
            >
              <Input
                className="w-56 max-w-full"
                id="commit-language"
                ink={false}
                maxLength={64}
                onChange={(event) => edit({ ...settings, language: event.target.value })}
                placeholder="Follow the repository"
                value={settings.language}
              />
            </SettingsRow>
            <div className="px-4 py-4">
              <Field>
                <FieldLabel htmlFor="commit-instructions">
                  Commit template or instructions
                </FieldLabel>
                <Textarea
                  className="min-h-24 text-[13px]"
                  id="commit-instructions"
                  ink={false}
                  maxLength={1024}
                  onChange={(event) => edit({ ...settings, instructions: event.target.value })}
                  placeholder="Use a lowercase scope and keep the summary under 72 characters."
                  rows={3}
                  value={settings.instructions}
                />
              </Field>
            </div>
          </fieldset>
          <div className="flex flex-wrap items-center justify-end gap-2 rounded-b-xl border-t border-border-hairline bg-surface-well px-4 py-3">
            {saved ? (
              <span
                className="mr-auto inline-flex items-center gap-1.5 text-xs text-success"
                role="status"
              >
                <Check aria-hidden="true" className="size-3.5" />
                Preferences saved.
              </span>
            ) : draft !== undefined ? (
              <span className="mr-auto text-xs text-text-tertiary">Unsaved changes</span>
            ) : null}
            <Button
              disabled={saving || draft === undefined}
              ink={false}
              onClick={() => setDraft(undefined)}
              size="sm"
              type="button"
              variant="ghost"
            >
              Discard changes
            </Button>
            <Button
              disabled={saving || draft === undefined}
              ink={true}
              onClick={() => void save()}
              size="sm"
              type="button"
            >
              Save preferences
            </Button>
          </div>
        </SettingsSectionCard>
      ) : null}
      <WorktreeCommand />
    </SettingsPageShell>
  )
}

export { GitSettings }

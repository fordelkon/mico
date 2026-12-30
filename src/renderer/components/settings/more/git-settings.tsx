import { Button, Field, FieldLabel, Input, RadioSelect, Textarea, Toggle } from '@mico/ui'
import { isWindowsPlatform } from '@renderer/api'
import { usePreferences } from '@renderer/hooks/use-preferences'
import { settingsDeepHits } from '../settings-catalog'
import { useSettingsNavigation } from '../settings-navigation'
import type { GitPreferences } from '@shared/ipc/schemas/workspace-settings'
import { Check, Copy } from 'lucide-react'
import * as React from 'react'

import { SettingsSegmentedControl, settingsRowListClass } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import {
  SettingsAlert,
  SettingsPageShell,
  SettingsRowsSkeleton,
  SettingsSectionCard
} from '../settings-shell'
import { projectOptions, withProjectSettings } from '../workspaces/project-options'
import { useWorkspaceSettings } from '../workspaces/use-workspace-settings'

const formats = [
  { value: 'auto', label: 'Auto' },
  { value: 'conventional', label: 'Conventional' },
  { value: 'plain', label: 'Plain' }
] as const

function WorktreeCommand(): React.JSX.Element {
  const [name, setName] = React.useState('')
  const [copyError, setCopyError] = React.useState('')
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
      setCopyError('')
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        setCopied(false)
      }, 2000)
    } catch {
      setCopied(false)
      setCopyError('Could not copy. Select the command and copy it manually.')
    }
  }

  return (
    <SettingsSectionCard
      anchorId="settings-git-worktree"
      contentClassName="space-y-3.5"
      description="Generate a command for a new branch in a sibling folder to run from your repository root."
      title="Worktree"
    >
      <Field>
        <FieldLabel htmlFor="worktree-name">Branch and folder name</FieldLabel>
        <Input
          className="font-mono text-xs"
          id="worktree-name"
          ink={false}
          maxLength={64}
          onChange={(event) => {
            setName(event.target.value)
            setCopyError('')
            setCopied(false)
          }}
          placeholder="feature-search"
          spellCheck={false}
          value={name}
        />
      </Field>
      {name && !valid ? (
        <p className="text-xs text-danger" role="alert">
          Start with a letter or number. Use only letters, numbers, hyphens or underscores.
        </p>
      ) : null}
      {command ? (
        <div className="flex items-center gap-2.5 rounded-lg bg-surface-well px-3.5 py-2.5">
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
            {copied ? 'Copied' : 'Copy command'}
          </Button>
        </div>
      ) : null}
      {copyError ? (
        <p className="text-xs text-danger" role="alert">
          {copyError}
        </p>
      ) : null}
    </SettingsSectionCard>
  )
}

function GitSettings({ initialProjectId }: { initialProjectId?: string }): React.JSX.Element {
  const navigate = useSettingsNavigation()
  const { projects, isLoading, error: projectsError } = useWorkspaceSettings()
  const { value, saving, error, patch, reload } = usePreferences('workspace')
  const [scope, setScope] = React.useState(initialProjectId ?? '')
  const projectId = projects.some((project) => project.id === scope) ? scope : ''
  const current = value?.projects.find((item) => item.id === projectId)?.git
  const [draft, setDraft] = React.useState<GitPreferences | null>()
  const pendingDraftRef = React.useRef<{ projectId: string; draft: GitPreferences | null } | null>(
    null
  )
  const selected = draft === undefined ? current : draft
  const settings = selected ?? value?.git
  const inherited = Boolean(projectId && !selected)
  const [saved, setSaved] = React.useState(false)

  React.useEffect(() => {
    pendingDraftRef.current = draft !== undefined ? { projectId, draft } : null
  }, [draft, projectId])

  const commitDraft = React.useCallback(
    async (targetProjectId: string, nextDraft: GitPreferences | null): Promise<boolean> => {
      if (targetProjectId) {
        return patch((currentPrefs) => ({
          projects: withProjectSettings(currentPrefs, targetProjectId, {
            git: nextDraft ?? undefined
          }).projects
        }))
      }
      if (!nextDraft) return true
      return patch({ git: nextDraft })
    },
    [patch]
  )

  React.useEffect(() => {
    return () => {
      const pending = pendingDraftRef.current
      if (pending !== null) {
        void commitDraft(pending.projectId, pending.draft)
      }
    }
  }, [commitDraft])

  const edit = (next: GitPreferences | null): void => {
    setDraft(next)
    setSaved(false)
  }

  const save = async (): Promise<void> => {
    if (!value || draft === undefined || saving) return
    const pendingProjectId = projectId
    const pendingDraft = draft
    pendingDraftRef.current = null
    if (await commitDraft(pendingProjectId, pendingDraft)) {
      setDraft(undefined)
      setSaved(true)
    } else {
      pendingDraftRef.current = { projectId: pendingProjectId, draft: pendingDraft }
    }
  }

  const discard = (): void => {
    pendingDraftRef.current = null
    setDraft(undefined)
  }

  return (
    <SettingsPageShell
      description="Customize commit message conventions and generate worktree commands."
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
        <SettingsSectionCard aria-label="Loading Git settings" padded={false}>
          <SettingsRowsSkeleton label="Loading Git settings" />
        </SettingsSectionCard>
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
          anchorId="settings-git-commits"
          description="Guide drafted commit messages without modifying your Git configuration."
          padded={false}
          title="Commit messages"
        >
          <div
            className={settingsRowListClass}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) void save()
            }}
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
              className="flex min-w-0 flex-col gap-5 disabled:opacity-60"
              disabled={inherited || saving}
            >
              <SettingsRow title="Commit format">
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
                  placeholder="Follow repository"
                  value={settings.language}
                />
              </SettingsRow>
              <div className="px-4">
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
            {draft !== undefined || saved ? (
              <div
                className="flex flex-wrap items-center justify-end gap-2 border-t border-border-hairline bg-surface-well px-4 py-3"
                data-slot="settings-card-footer"
              >
                {saved ? (
                  <span
                    className="mr-auto inline-flex items-center gap-1.5 text-xs text-success"
                    role="status"
                  >
                    <Check aria-hidden="true" className="size-3.5" />
                    Preferences saved.
                  </span>
                ) : (
                  <span className="mr-auto text-xs text-text-tertiary">Unsaved changes</span>
                )}
                {draft !== undefined ? (
                  <>
                    <Button
                      disabled={saving}
                      ink={false}
                      onClick={discard}
                      onMouseDown={(event) => event.preventDefault()}
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      Discard changes
                    </Button>
                    <Button
                      disabled={saving}
                      ink={true}
                      onClick={() => void save()}
                      onMouseDown={(event) => event.preventDefault()}
                      size="sm"
                      type="button"
                    >
                      Save preferences
                    </Button>
                  </>
                ) : null}
              </div>
            ) : null}
          </div>
        </SettingsSectionCard>
      ) : null}
      {isWindowsPlatform() && navigate ? (
        <SettingsSectionCard title="Sandbox access" padded={false}>
          <SettingsRow
            title="Git metadata"
            help="Basic git status and git diff checks work on their own. Review whether all Windows MXC commands can read Git history and configuration."
          >
            <Button
              ink={false}
              size="sm"
              type="button"
              variant="outline"
              onClick={() =>
                navigate(
                  'permissions',
                  settingsDeepHits.find((hit) => hit.id === 'permissions-git')
                )
              }
            >
              Review Git access
            </Button>
          </SettingsRow>
        </SettingsSectionCard>
      ) : null}
      <WorktreeCommand />
    </SettingsPageShell>
  )
}

export { GitSettings }

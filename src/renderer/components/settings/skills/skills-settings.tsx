import type { SkillCatalog, SkillSource } from '@mico/coding-agent/contracts'
import {
  Badge,
  Button,
  Card,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  IconTooltipButton,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  RadioSelect,
  Spinner,
  Toggle,
  TooltipProvider
} from '@mico/ui'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type { SkillSettings } from '@shared/ipc/schemas/skill-settings'
import { ChevronRight, Folder, RefreshCw, ScrollText, Search, Star, User } from 'lucide-react'
import * as React from 'react'

import { SettingsAlert, SettingsPageShell } from '../settings-shell'
import { SkillDetailDialog } from './skill-detail-dialog'
import { sourceLabels } from './skill-presentation'
import { useSkillsCatalog } from './use-skills-catalog'
import './skills-settings.css'

type Skill = SkillCatalog['skills'][number]

interface SkillsListProps {
  skills: Skill[]
  onSelect: (skill: Skill, button: HTMLButtonElement) => void
  preferences?: SkillSettings
  saving: boolean
  update: (next: SkillSettings) => Promise<boolean>
}

// SAFETY: sourceLabels satisfies Record<SkillSource, string>, so its keys are exhaustive SkillSource values.
const sources = Object.keys(sourceLabels) as SkillSource[]
const workspaceSources = sources.filter((item) => item.startsWith('project-'))
const userSources = sources.filter((item) => !item.startsWith('project-'))

function changeMembership<T extends string>(values: T[], item: T, included: boolean): T[] {
  return included ? [...new Set([...values, item])] : values.filter((value) => value !== item)
}

function sourceDisplayName(source: SkillSource): string {
  const label = sourceLabels[source]
  const separatorIndex = label.indexOf(' · ')
  return separatorIndex === -1 ? label : label.slice(separatorIndex + 3)
}

interface SourceGroupProps {
  title: string
  icon: React.ReactNode
  items: readonly SkillSource[]
  disabledSources: readonly SkillSource[]
  saving: boolean
  onToggle: (source: SkillSource, enabled: boolean) => void
}

function SourceGroup({
  title,
  icon,
  items,
  disabledSources,
  saving,
  onToggle
}: SourceGroupProps): React.JSX.Element {
  const enabledCount = items.filter((item) => !disabledSources.includes(item)).length

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2 px-0.5">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-text-tertiary">
          <span aria-hidden="true" className="[&_svg]:size-3">
            {icon}
          </span>
          {title}
        </span>
        <span className="font-mono text-[11px] text-text-tertiary tabular-nums">
          {enabledCount}/{items.length}
        </span>
      </div>
      <div className="grid gap-1.5 sm:grid-cols-2">
        {items.map((item) => {
          const enabled = !disabledSources.includes(item)
          return (
            <div
              className="flex items-center justify-between gap-2.5 rounded-lg border border-border-subtle/70 bg-surface-secondary/35 px-3 py-2 transition-[background-color,border-color] duration-150 ease-out hover:bg-surface-secondary/60 motion-reduce:transition-none"
              key={item}
            >
              <span
                className={
                  enabled
                    ? 'min-w-0 font-mono text-xs text-text-primary wrap-anywhere'
                    : 'min-w-0 font-mono text-xs text-text-tertiary wrap-anywhere'
                }
              >
                {sourceDisplayName(item)}
              </span>
              <Toggle
                aria-label={`Enable ${sourceLabels[item]}`}
                checked={enabled}
                disabled={saving}
                ink={false}
                onCheckedChange={(checked) => onToggle(item, checked)}
              />
            </div>
          )
        })}
      </div>
    </div>
  )
}

function SkillsList({
  skills,
  onSelect,
  preferences,
  saving,
  update
}: SkillsListProps): React.JSX.Element {
  const { containerProps, getItemProps, highlightProps } = useGlidingHighlight<HTMLButtonElement>()

  return (
    <TooltipProvider delayDuration={350}>
      <div className="relative flex flex-col gap-0.5 p-2" {...containerProps}>
        <span
          {...highlightProps}
          className={`${highlightProps.className} inset-x-2 rounded-lg bg-surface-secondary/75`}
        />
        {skills.map((skill) => {
          const favorite = Boolean(preferences?.favorites.includes(skill.id))
          const disabledSource = Boolean(preferences?.disabledSources.includes(skill.source))
          const isSkillDisabled =
            disabledSource || Boolean(preferences?.disabledSkills.includes(skill.id))

          return (
            <div className="relative z-10 flex min-w-0 items-center gap-1.5 pr-3" key={skill.id}>
              <button
                {...getItemProps(skill.id)}
                aria-label={`View ${skill.name}`}
                className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 rounded-lg p-3 text-left transition-colors duration-150 ease-out hover:text-text-primary focus-visible:bg-transparent focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none"
                onClick={(event) => onSelect(skill, event.currentTarget)}
                type="button"
              >
                <span
                  className={
                    isSkillDisabled
                      ? 'flex size-9 shrink-0 items-center justify-center rounded-lg bg-surface-secondary text-text-tertiary'
                      : 'flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand/10 text-brand'
                  }
                >
                  <ScrollText aria-hidden="true" className="size-4" />
                </span>
                <span
                  className={
                    isSkillDisabled
                      ? 'flex min-w-0 flex-1 flex-col gap-1 opacity-75'
                      : 'flex min-w-0 flex-1 flex-col gap-1'
                  }
                >
                  <span className="text-sm font-medium text-text-primary wrap-anywhere">
                    {skill.name}
                  </span>
                  <span className="line-clamp-2 text-[13px] leading-relaxed text-text-secondary wrap-anywhere">
                    {skill.description}
                  </span>
                  <span className="mt-1 flex flex-wrap items-center gap-1.5">
                    <Badge
                      className="border-border-subtle/80 bg-surface-secondary/50 text-text-secondary"
                      ink={false}
                      size="sm"
                      variant="outline"
                    >
                      {sourceLabels[skill.source]}
                    </Badge>
                    {disabledSource ? (
                      <Badge ink={false} size="sm" variant="secondary">
                        Source off
                      </Badge>
                    ) : null}
                    {!skill.userInvocable ? (
                      <Badge
                        className="border-border-subtle/80 bg-surface-secondary/50 text-text-secondary"
                        ink={false}
                        size="sm"
                        variant="outline"
                      >
                        Model only
                      </Badge>
                    ) : null}
                    {skill.disableModelInvocation ? (
                      <Badge
                        className="border-border-subtle/80 bg-surface-secondary/50 text-text-secondary"
                        ink={false}
                        size="sm"
                        variant="outline"
                      >
                        Model-disabled
                      </Badge>
                    ) : null}
                  </span>
                </span>
              </button>
              {preferences ? (
                <>
                  <IconTooltipButton
                    aria-pressed={favorite}
                    className="rounded-lg text-text-tertiary transition-[background-color,color] duration-150 ease-out hover:bg-surface-secondary/80 hover:text-text-primary aria-pressed:bg-brand/10 aria-pressed:text-brand aria-pressed:hover:bg-brand/15 motion-reduce:transition-none"
                    disabled={saving}
                    icon={
                      <Star
                        aria-hidden="true"
                        className={favorite ? 'size-3.5 fill-current' : 'size-3.5'}
                      />
                    }
                    ink={false}
                    label={`Favorite ${skill.name}`}
                    onClick={() =>
                      void update({
                        ...preferences,
                        favorites: changeMembership(preferences.favorites, skill.id, !favorite)
                      })
                    }
                    size="icon-sm"
                    tooltip={favorite ? 'Remove from favorites' : 'Add to favorites'}
                    type="button"
                    variant="ghost"
                  />
                  <Toggle
                    aria-label={`Enable ${skill.name}`}
                    checked={!disabledSource && !preferences.disabledSkills.includes(skill.id)}
                    disabled={saving || disabledSource}
                    ink={false}
                    onCheckedChange={(enabled) =>
                      void update({
                        ...preferences,
                        disabledSkills: changeMembership(
                          preferences.disabledSkills,
                          skill.id,
                          !enabled
                        )
                      })
                    }
                  />
                </>
              ) : null}
            </div>
          )
        })}
      </div>
    </TooltipProvider>
  )
}

function SkillsSettings({ initialProjectId }: { initialProjectId?: string }): React.JSX.Element {
  const { value, saving, update, error, reload } = usePreferences('skills')
  const {
    currentWorkspaces,
    activeProject,
    projectId,
    current,
    refresh: refreshCatalog
  } = useSkillsCatalog(initialProjectId)
  const [query, setQuery] = React.useState('')
  const [source, setSource] = React.useState<SkillSource | 'all'>('all')
  const [favoritesOnly, setFavoritesOnly] = React.useState(false)
  const [selection, setSelection] = React.useState<{ projectId: string; skill: Skill } | null>(null)
  const selectedSkill = selection && selection.projectId === projectId ? selection.skill : null
  const selectedButton = React.useRef<HTMLButtonElement | null>(null)

  const normalizedQuery = query.trim().toLocaleLowerCase()
  const skills = (current?.catalog?.skills ?? []).filter(
    (skill) =>
      (source === 'all' || skill.source === source) &&
      (!favoritesOnly || value?.favorites.includes(skill.id)) &&
      `${skill.name} ${skill.description} ${sourceLabels[skill.source]}`
        .toLocaleLowerCase()
        .includes(normalizedQuery)
  )
  const editable = skills.filter((skill) => !value?.disabledSources.includes(skill.source))
  const enabledVisibleCount = value
    ? editable.filter((skill) => !value.disabledSkills.includes(skill.id)).length
    : 0

  const changeAll = (enabled: boolean): void => {
    if (!value) return
    const disabledSkills = new Set(value.disabledSkills)
    for (const skill of editable) {
      if (enabled) disabledSkills.delete(skill.id)
      else disabledSkills.add(skill.id)
    }
    void update({ ...value, disabledSkills: [...disabledSkills] })
  }

  const toggleSource = (item: SkillSource, enabled: boolean): void => {
    if (!value) return
    void update({
      ...value,
      disabledSources: changeMembership(value.disabledSources, item, !enabled)
    })
  }

  const refresh = (): void => {
    setSelection(null)
    refreshCatalog()
  }

  const restoreFocus = (event: Event): void => {
    event.preventDefault()
    selectedButton.current?.focus({ preventScroll: true })
  }

  return (
    <>
      <SettingsPageShell
        actions={
          <Button
            className="rounded-lg border-border-subtle bg-surface-primary hover:bg-surface-secondary/70"
            disabled={!currentWorkspaces}
            ink={false}
            onClick={refresh}
            size="sm"
            type="button"
            variant="outline"
          >
            <RefreshCw aria-hidden="true" />
            Refresh
          </Button>
        }
        description={
          activeProject ? (
            <>
              Workspace and user skills for{' '}
              <span className="font-medium text-text-secondary">{activeProject.name}</span>.
            </>
          ) : (
            'Browse workspace and user skills available in conversations.'
          )
        }
        icon={<ScrollText />}
        title="Skills"
      >
        {error ? (
          <SettingsAlert
            action={
              <Button ink={false} onClick={reload} size="sm" type="button" variant="outline">
                Reload preferences
              </Button>
            }
          >
            {error}
          </SettingsAlert>
        ) : null}
        {value ? (
          <Card className="gap-0 rounded-xl py-0" ink={true} radius={12} shadow="hair" stock="card">
            <Collapsible className="px-4 py-3.5">
              <CollapsibleTrigger asChild>
                <button
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md text-left text-sm font-medium text-text-primary transition-colors duration-150 ease-out hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
                  type="button"
                >
                  <ChevronRight
                    aria-hidden="true"
                    className="size-4 shrink-0 text-text-tertiary transition-transform duration-150 ease-out group-data-[state=open]/collapsible-trigger:rotate-90 motion-reduce:transition-none"
                  />
                  <span>Skill sources</span>
                  <Badge
                    className="ml-auto border-border-subtle/80 bg-surface-secondary/50 font-mono text-[11px] text-text-secondary tabular-nums"
                    ink={false}
                    size="sm"
                    variant="outline"
                  >
                    {sources.length - value.disabledSources.length} / {sources.length} on
                  </Badge>
                </button>
              </CollapsibleTrigger>
              <p className="mt-1 pl-6 text-xs leading-relaxed text-text-tertiary">
                Changes apply to matching skills in all workspaces on new turns. Files stay on disk.
              </p>
              <CollapsibleContent className="pt-3.5" ink={false}>
                <div className="space-y-4 border-t border-border-subtle/70 pt-3.5">
                  <SourceGroup
                    disabledSources={value.disabledSources}
                    icon={<Folder />}
                    items={workspaceSources}
                    onToggle={toggleSource}
                    saving={saving}
                    title="Workspace sources"
                  />
                  <div className="border-t border-border-subtle/70 pt-3.5">
                    <SourceGroup
                      disabledSources={value.disabledSources}
                      icon={<User />}
                      items={userSources}
                      onToggle={toggleSource}
                      saving={saving}
                      title="User sources"
                    />
                  </div>
                </div>
              </CollapsibleContent>
            </Collapsible>
          </Card>
        ) : null}
        <Card
          aria-label="Skill catalog"
          as="section"
          className="gap-0 rounded-xl py-0"
          ink={true}
          radius={12}
          shadow="hair"
          stock="card"
        >
          <div className="overflow-hidden rounded-xl">
            <section
              aria-label="Skill catalog controls"
              className="flex flex-wrap items-center justify-between gap-2.5 border-b border-border-subtle/70 bg-surface-secondary/35 px-4 py-3"
            >
              <InputGroup
                className="min-w-0 flex-1 basis-52 border-border-subtle bg-surface-primary shadow-none"
                ink={false}
              >
                <InputGroupAddon>
                  <Search aria-hidden="true" className="size-3.5 text-text-tertiary" />
                </InputGroupAddon>
                <InputGroupInput
                  aria-label="Search skills"
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search skills..."
                  value={query}
                />
              </InputGroup>
              <RadioSelect<SkillSource | 'all'>
                aria-label="Filter by skill source"
                onValueChange={setSource}
                options={[
                  { label: 'All sources', value: 'all' },
                  ...sources.map((item) => ({ label: sourceLabels[item], value: item }))
                ]}
                value={source}
              />
              <IconTooltipButton
                aria-pressed={favoritesOnly}
                className="rounded-lg text-text-secondary transition-[background-color,color] duration-150 ease-out hover:bg-surface-secondary/80 hover:text-text-primary aria-pressed:bg-brand/10 aria-pressed:text-brand aria-pressed:hover:bg-brand/15 motion-reduce:transition-none"
                icon={
                  <Star
                    aria-hidden="true"
                    className={favoritesOnly ? 'size-4 fill-current' : 'size-4'}
                  />
                }
                ink={false}
                label="Show favorites"
                onClick={() => setFavoritesOnly(!favoritesOnly)}
                size="icon-sm"
                tooltip={favoritesOnly ? 'Showing favorites only' : 'Filter by favorites'}
                type="button"
                variant="ghost"
              />
              {current?.catalog ? (
                <Badge
                  className="border-border-subtle bg-surface-primary font-mono text-[11px] text-text-secondary tabular-nums"
                  ink={false}
                  size="sm"
                  variant="outline"
                >
                  {skills.length} {skills.length === 1 ? 'skill' : 'skills'}
                </Badge>
              ) : null}
            </section>
            {value && editable.length > 1 ? (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle/50 bg-surface-secondary/20 px-4 py-1.5">
                <span className="text-xs text-text-tertiary tabular-nums">
                  {enabledVisibleCount} of {skills.length} enabled
                </span>
                <div className="flex items-center gap-1">
                  <Button
                    disabled={
                      saving || !editable.some((skill) => value.disabledSkills.includes(skill.id))
                    }
                    ink={false}
                    onClick={() => changeAll(true)}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    Enable visible
                  </Button>
                  <Button
                    disabled={
                      saving || editable.every((skill) => value.disabledSkills.includes(skill.id))
                    }
                    ink={false}
                    onClick={() => changeAll(false)}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    Disable visible
                  </Button>
                </div>
              </div>
            ) : null}
            {!currentWorkspaces ? (
              <div className="flex min-h-40 items-center justify-center">
                <Spinner aria-label="Loading workspaces" />
              </div>
            ) : currentWorkspaces.error ? (
              <div className="p-4">
                <SettingsAlert
                  action={
                    <Button ink={false} onClick={refresh} size="sm" type="button" variant="outline">
                      Retry
                    </Button>
                  }
                  variant="destructive"
                >
                  {currentWorkspaces.error}
                </SettingsAlert>
              </div>
            ) : !projectId ? (
              <Empty className="rounded-none border-0 bg-transparent py-12" ink={false}>
                <EmptyHeader>
                  <EmptyMedia
                    className="size-10 rounded-xl bg-surface-secondary text-text-tertiary"
                    ink={false}
                    variant="icon"
                  >
                    <ScrollText aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>No workspace selected</EmptyTitle>
                  <EmptyDescription>
                    Add a workspace in Workspace Settings to browse skills.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : !current ? (
              <div className="flex min-h-40 items-center justify-center">
                <Spinner aria-label="Loading skills" />
              </div>
            ) : current.error ? (
              <div className="p-4">
                <SettingsAlert
                  action={
                    <Button ink={false} onClick={refresh} size="sm" type="button" variant="outline">
                      Retry
                    </Button>
                  }
                  variant="destructive"
                >
                  {current.error}
                </SettingsAlert>
              </div>
            ) : skills.length ? (
              <SkillsList
                onSelect={(skill, button) => {
                  selectedButton.current = button
                  setSelection({ projectId, skill })
                }}
                preferences={value}
                saving={saving}
                skills={skills}
                update={update}
              />
            ) : (
              <Empty className="rounded-none border-0 bg-transparent py-12" ink={false}>
                <EmptyHeader>
                  <EmptyMedia
                    className="size-10 rounded-xl bg-surface-secondary text-text-tertiary"
                    ink={false}
                    variant="icon"
                  >
                    <ScrollText aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>
                    {current.catalog?.skills.length ? 'No matching skills' : 'No skills found'}
                  </EmptyTitle>
                  <EmptyDescription>
                    {current.catalog?.skills.length
                      ? 'No matching skills.'
                      : 'No skills found in this workspace.'}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </div>
        </Card>
        {current?.catalog?.diagnostics.length ? (
          <Card
            as="section"
            className="gap-0 rounded-xl py-0"
            ink={true}
            radius={12}
            shadow="hair"
            stock="card"
          >
            <div className="overflow-hidden rounded-xl">
              <Collapsible className="px-4 py-3.5">
                <CollapsibleTrigger asChild>
                  <button
                    className="flex w-full cursor-pointer items-center justify-between gap-3 text-left text-sm font-medium text-text-secondary transition-colors duration-150 ease-out hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none"
                    type="button"
                  >
                    <span className="flex items-center gap-2">
                      <ChevronRight
                        aria-hidden="true"
                        className="size-4 shrink-0 transition-transform duration-150 ease-out group-data-[state=open]/collapsible-trigger:rotate-90 motion-reduce:transition-none"
                      />
                      <span>Discovery notices</span>
                    </span>
                    <Badge ink={false} size="sm" variant="warning">
                      {current.catalog.diagnostics.length}
                    </Badge>
                  </button>
                </CollapsibleTrigger>
                <CollapsibleContent className="pt-3" ink={false} marginRule="pencil">
                  <ul className="flex flex-col gap-3">
                    {current.catalog.diagnostics.map(
                      ({ path, source: diagnosticSource, message }, index) => (
                        <li
                          className="text-xs text-text-secondary wrap-anywhere"
                          key={`${path}:${index}`}
                        >
                          <p className="font-mono font-medium text-text-primary">
                            {sourceLabels[diagnosticSource]} · {path}
                          </p>
                          <p className="mt-1 leading-relaxed">{message}</p>
                        </li>
                      )
                    )}
                  </ul>
                </CollapsibleContent>
              </Collapsible>
            </div>
          </Card>
        ) : null}
      </SettingsPageShell>
      {selectedSkill && projectId ? (
        <SkillDetailDialog
          disabled={Boolean(
            value?.disabledSources.includes(selectedSkill.source) ||
              value?.disabledSkills.includes(selectedSkill.id)
          )}
          key={`${projectId}:${selectedSkill.id}`}
          onClose={() => setSelection(null)}
          onCloseAutoFocus={restoreFocus}
          projectId={projectId}
          skill={selectedSkill}
        />
      ) : null}
    </>
  )
}

export { SkillsSettings }

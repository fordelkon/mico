import type { SkillCatalog, SkillSource, SkillTrustGrade } from '@mico/coding-agent/contracts'
import {
  Badge,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  IconTooltipButton,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  RadioSelect,
  Spinner,
  Toggle,
  TooltipProvider
} from '@mico/ui'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type { SkillSettings, SkillTrustPolicy } from '@shared/ipc/schemas/skill-settings'
import {
  AlertTriangle,
  ChevronRight,
  Folder,
  RefreshCw,
  ScrollText,
  Search,
  Star,
  User,
  X
} from 'lucide-react'
import * as React from 'react'

import { type SegmentedOption, SettingsSegmentedControl } from '../settings-controls'
import { SettingsRow } from '../settings-row'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsCardAlert,
  SettingsPageShell,
  SettingsSectionCard
} from '../settings-shell'
import { SkillDetailDialog } from './skill-detail-dialog'
import { sourceLabels } from './skill-presentation'
import { useSkillsCatalog } from './use-skills-catalog'
import './skills-settings.css'

type Skill = SkillCatalog['skills'][number]

const TRUST_POLICY_OPTIONS: readonly SegmentedOption<SkillTrustPolicy>[] = [
  { value: 'reject-only', label: 'Reject only' },
  { value: 'block-unsafe', label: 'Block Unsafe' },
  { value: 'safe-only', label: 'Safe only' }
]

const TRUST_GRADE_META = {
  SAFE: { label: 'Safe', variant: 'success' },
  CAUTION: { label: 'Caution', variant: 'warning' },
  UNSAFE: { label: 'Unsafe', variant: 'destructive' },
  REJECT: { label: 'Reject', variant: 'destructive' }
} as const satisfies Record<
  SkillTrustGrade,
  { label: string; variant: 'success' | 'warning' | 'destructive' }
>

function isBlockedByTrustPolicy(
  grade: SkillTrustGrade | undefined,
  policy: SkillTrustPolicy
): boolean {
  if (!grade) return false
  if (grade === 'REJECT') return true
  if (policy === 'block-unsafe' && grade === 'UNSAFE') return true
  if (policy === 'safe-only' && grade !== 'SAFE') return true
  return false
}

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
        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-eyebrow text-text-tertiary uppercase">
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
          const toggleId = `skill-source-${item}`
          return (
            <div
              className={
                enabled
                  ? 'flex items-center justify-between gap-2.5 rounded-lg border border-border-hairline bg-surface-well px-3 py-2 transition-[background-color,border-color,opacity] duration-150 ease-ll-out hover:bg-surface-hover motion-reduce:transition-none'
                  : 'flex items-center justify-between gap-2.5 rounded-lg border border-border-hairline bg-surface-well/60 px-3 py-2 opacity-75 transition-[background-color,border-color,opacity] duration-150 ease-ll-out hover:bg-surface-hover hover:opacity-100 motion-reduce:transition-none'
              }
              key={item}
            >
              <label
                className={
                  enabled
                    ? 'min-w-0 flex-1 cursor-pointer font-mono text-xs text-text-primary wrap-anywhere'
                    : 'min-w-0 flex-1 cursor-pointer font-mono text-xs text-text-tertiary wrap-anywhere'
                }
                htmlFor={toggleId}
              >
                {sourceDisplayName(item)}
              </label>
              <Toggle
                aria-label={`Enable ${sourceLabels[item]}`}
                checked={enabled}
                disabled={saving}
                id={toggleId}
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
  const { containerProps, getItemProps, highlightProps } = useGlidingHighlight<HTMLDivElement>()

  return (
    <TooltipProvider delayDuration={350}>
      <div className="relative flex flex-col gap-0.5 px-2 pb-2" {...containerProps}>
        <span
          {...highlightProps}
          className={`${highlightProps.className} inset-x-2 rounded-lg bg-surface-hover`}
        />
        {skills.map((skill) => {
          const favorite = Boolean(preferences?.favorites.includes(skill.id))
          const disabledSource = Boolean(preferences?.disabledSources.includes(skill.source))
          const trustPolicy = preferences?.trustPolicy ?? 'reject-only'
          const trustBlocked = isBlockedByTrustPolicy(skill.trustGrade, trustPolicy)
          const isSkillDisabled =
            disabledSource ||
            trustBlocked ||
            Boolean(preferences?.disabledSkills.includes(skill.id))
          const trustMeta = skill.trustGrade ? TRUST_GRADE_META[skill.trustGrade] : undefined
          const lintCount = skill.lintWarnings?.length ?? 0
          const collisionCount = skill.collisions?.length ?? 0

          return (
            <div
              {...getItemProps(skill.id)}
              className="relative z-10 flex min-w-0 items-start gap-2 rounded-lg pr-2"
              key={skill.id}
            >
              <button
                aria-label={`View ${skill.name}`}
                className="flex min-w-0 flex-1 cursor-pointer items-start rounded-lg py-2 pr-2 pl-4 text-left focus-visible:outline-2 focus-visible:outline-ring"
                onClick={(event) => onSelect(skill, event.currentTarget)}
                type="button"
              >
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={
                        isSkillDisabled
                          ? 'text-sm font-medium text-text-secondary wrap-anywhere'
                          : 'text-sm font-medium text-text-primary wrap-anywhere'
                      }
                    >
                      {skill.name}
                    </span>
                    {trustMeta ? (
                      <Badge ink={false} size="sm" variant={trustMeta.variant}>
                        {trustMeta.label}
                      </Badge>
                    ) : null}
                    {skill.domain ? (
                      <Badge
                        className="border-border-hairline bg-surface-well text-text-secondary"
                        ink={false}
                        size="sm"
                        variant="outline"
                      >
                        {skill.domain}
                      </Badge>
                    ) : null}
                    {lintCount > 0 ? (
                      <Badge
                        className="font-mono text-[11px] tabular-nums"
                        ink={false}
                        size="sm"
                        variant="warning"
                      >
                        {lintCount} lint
                      </Badge>
                    ) : null}
                    {collisionCount > 0 ? (
                      <Badge ink={false} size="sm" variant="warning">
                        Overlap
                      </Badge>
                    ) : null}
                    {trustBlocked ? (
                      <Badge ink={false} size="sm" variant="secondary">
                        Blocked by policy
                      </Badge>
                    ) : null}
                    {!skill.userInvocable ? (
                      <Badge ink={false} size="sm" variant="secondary">
                        Model only
                      </Badge>
                    ) : null}
                    {skill.disableModelInvocation ? (
                      <Badge ink={false} size="sm" variant="secondary">
                        Model-disabled
                      </Badge>
                    ) : null}
                  </span>
                  <span className="line-clamp-2 text-xs leading-relaxed text-text-secondary wrap-anywhere">
                    {skill.description}
                  </span>
                </span>
              </button>
              {preferences ? (
                <div className="mt-1 flex shrink-0 items-center gap-1.5">
                  <IconTooltipButton
                    aria-pressed={favorite}
                    className="rounded-lg text-text-tertiary transition-[background-color,color] duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary aria-pressed:bg-brand-surface aria-pressed:text-brand aria-pressed:hover:bg-brand-surface motion-reduce:transition-none"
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
                    tooltip={
                      favorite ? 'Unpin from $ skill picker' : 'Pin to top of $ skill picker'
                    }
                    type="button"
                    variant="ghost"
                  />
                  <Toggle
                    aria-label={`Enable ${skill.name}`}
                    checked={
                      !disabledSource &&
                      !trustBlocked &&
                      !preferences.disabledSkills.includes(skill.id)
                    }
                    disabled={saving || disabledSource || trustBlocked}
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
                </div>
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
    projects,
    activeProject,
    projectId,
    selectProject,
    current,
    refresh: refreshCatalog
  } = useSkillsCatalog(initialProjectId)
  const [query, setQuery] = React.useState('')
  const [source, setSource] = React.useState<SkillSource | 'all'>('all')
  const [favoritesOnly, setFavoritesOnly] = React.useState(false)
  const [collapsedSources, setCollapsedSources] = React.useState<SkillSource[]>([])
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
  const groups = sources
    .map((item) => ({
      source: item,
      skills: skills.filter((skill) => skill.source === item)
    }))
    .filter((group) => group.skills.length > 0)
  const visible = skills.filter((skill) => !collapsedSources.includes(skill.source))
  const trustPolicy = value?.trustPolicy ?? 'reject-only'
  const editable = visible.filter(
    (skill) =>
      !value?.disabledSources.includes(skill.source) &&
      !isBlockedByTrustPolicy(skill.trustGrade, trustPolicy)
  )
  const enabledVisibleCount = value
    ? editable.filter((skill) => !value.disabledSkills.includes(skill.id)).length
    : 0
  const policyAdvancedCount = value
    ? (value.trustPolicy !== 'reject-only' ? 1 : 0) + (value.suggestExtraction ? 1 : 0)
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
          <>
            {activeProject && projects.length > 1 ? (
              <RadioSelect
                align="end"
                aria-label="Skills workspace"
                ink={false}
                onValueChange={(nextId) => {
                  setSelection(null)
                  selectProject(nextId)
                }}
                options={projects.map((candidate) => ({
                  value: candidate.id,
                  label: <span className="block max-w-40 truncate">{candidate.name}</span>
                }))}
                value={activeProject.id}
              />
            ) : null}
            <Button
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
          </>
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
          <SettingsSectionCard
            contentClassName="overflow-hidden divide-y divide-border-hairline"
            padded={false}
          >
            <Collapsible className="px-4 py-3.5">
              <CollapsibleTrigger asChild>
                <button
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md text-left text-sm font-medium text-text-primary transition-colors duration-150 ease-ll-out hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
                  type="button"
                >
                  <ChevronRight
                    aria-hidden="true"
                    className="size-4 shrink-0 text-text-tertiary transition-transform duration-150 ease-ll-out group-data-[state=open]/collapsible-trigger:rotate-90 motion-reduce:transition-none"
                  />
                  <span>Skill sources</span>
                  <Badge
                    className="ml-auto border-border-hairline bg-surface-well font-mono text-[11px] text-text-secondary tabular-nums"
                    ink={false}
                    size="sm"
                    variant="outline"
                  >
                    {sources.length - value.disabledSources.length} / {sources.length} on
                  </Badge>
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent className="pt-3.5" ink={false}>
                <div className="space-y-4 border-t border-border-hairline pt-3.5">
                  <p className="text-xs leading-relaxed text-text-secondary">
                    Source changes apply to new turns in all workspaces. Files stay on disk.
                  </p>
                  <SourceGroup
                    disabledSources={value.disabledSources}
                    icon={<Folder />}
                    items={workspaceSources}
                    onToggle={toggleSource}
                    saving={saving}
                    title="Workspace sources"
                  />
                  <div className="border-t border-border-hairline pt-3.5">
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
            <SettingsAdvancedDisclosure
              customizedCount={policyAdvancedCount}
              onReset={() =>
                void update({
                  ...value,
                  trustPolicy: 'reject-only',
                  suggestExtraction: false
                })
              }
              resetDisabled={saving}
              resetLabel="Reset policy"
              summary="Reject only · extraction off"
              title="Trust & extraction policy"
            >
              <SettingsRow
                help="Control which skill trust grades may load on new turns. Rejected skills are always disabled."
                title="Skill trust policy"
              >
                <SettingsSegmentedControl
                  aria-label="Skill trust policy"
                  disabled={saving}
                  onValueChange={(nextPolicy) => void update({ ...value, trustPolicy: nextPolicy })}
                  options={TRUST_POLICY_OPTIONS}
                  value={value.trustPolicy}
                />
              </SettingsRow>
              <SettingsRow
                help={
                  <span id="extraction-help">
                    {value.disabledSources.includes('project-agents')
                      ? 'Enable Workspace · .agents in Skill sources to use this feature.'
                      : 'After checks pass, Mico can propose a workflow for review. Approved skills stay in that project and run only when you select them.'}
                  </span>
                }
                htmlFor="skills-suggest-extraction"
                title="Suggest reusable skills"
              >
                <Toggle
                  aria-describedby="extraction-help"
                  aria-label="Suggest reusable skills"
                  checked={value.suggestExtraction ?? false}
                  disabled={saving || value.disabledSources.includes('project-agents')}
                  id="skills-suggest-extraction"
                  ink={false}
                  onCheckedChange={(checked) =>
                    void update({ ...value, suggestExtraction: checked })
                  }
                />
              </SettingsRow>
            </SettingsAdvancedDisclosure>
          </SettingsSectionCard>
        ) : null}
        <SettingsSectionCard
          aria-label="Skill catalog"
          contentClassName="overflow-hidden"
          padded={false}
        >
          <section
            aria-label="Skill catalog controls"
            className="flex flex-wrap items-center justify-between gap-2.5 border-b border-border-hairline bg-surface-well px-4 py-3"
          >
            <InputGroup
              className="h-8 min-w-0 flex-1 basis-52 border-border-subtle bg-surface-primary shadow-none dark:bg-surface-primary"
              ink={false}
            >
              <InputGroupAddon align="inline-start">
                <Search aria-hidden="true" className="size-3.5 text-text-tertiary" />
              </InputGroupAddon>
              <InputGroupInput
                aria-label="Search skills"
                onChange={(event) => {
                  setQuery(event.target.value)
                  setCollapsedSources([])
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && query) {
                    event.preventDefault()
                    setQuery('')
                    setCollapsedSources([])
                  }
                }}
                placeholder="Search skills..."
                value={query}
              />
              {query ? (
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    aria-label="Clear search"
                    onClick={() => {
                      setQuery('')
                      setCollapsedSources([])
                    }}
                    size="icon-xs"
                  >
                    <X aria-hidden="true" />
                  </InputGroupButton>
                </InputGroupAddon>
              ) : null}
            </InputGroup>
            <RadioSelect<SkillSource | 'all'>
              aria-label="Filter by skill source"
              className="h-8 border-border-subtle bg-surface-primary hover:bg-surface-hover"
              ink={false}
              onValueChange={(item) => {
                setSource(item)
                setCollapsedSources([])
              }}
              options={[
                { label: 'All sources', value: 'all' },
                ...sources
                  .filter(
                    (item) =>
                      item === source ||
                      current?.catalog?.skills.some((skill) => skill.source === item)
                  )
                  .map((item) => ({ label: sourceLabels[item], value: item }))
              ]}
              value={source}
            />
            <IconTooltipButton
              aria-pressed={favoritesOnly}
              className="rounded-lg border border-border-subtle bg-surface-primary text-text-secondary transition-[background-color,border-color,color] duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary aria-pressed:border-brand-border aria-pressed:bg-brand-surface aria-pressed:text-brand motion-reduce:transition-none"
              icon={
                <Star
                  aria-hidden="true"
                  className={favoritesOnly ? 'size-4 fill-current' : 'size-4'}
                />
              }
              ink={false}
              label="Show favorites"
              onClick={() => {
                setFavoritesOnly(!favoritesOnly)
                setCollapsedSources([])
              }}
              size="icon"
              tooltip={favoritesOnly ? 'Showing favorites only' : 'Filter by favorites'}
              type="button"
              variant="ghost"
            />
            {current?.catalog ? (
              <Badge
                className="border-border-hairline bg-surface-primary font-mono text-[11px] text-text-secondary tabular-nums"
                ink={false}
                size="sm"
                variant="outline"
              >
                {skills.length} {skills.length === 1 ? 'skill' : 'skills'}
              </Badge>
            ) : null}
          </section>
          {value && visible.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-hairline px-4 py-2">
              <span className="text-xs text-text-tertiary tabular-nums">
                {enabledVisibleCount} of {visible.length} visible{' '}
                {visible.length === 1 ? 'skill' : 'skills'} enabled
              </span>
              {editable.length > 1 ? (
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
              ) : null}
            </div>
          ) : null}
          {!currentWorkspaces ? (
            <div className="flex min-h-40 items-center justify-center">
              <Spinner aria-label="Loading workspaces" />
            </div>
          ) : currentWorkspaces.error ? (
            <SettingsCardAlert
              action={
                <Button ink={false} onClick={refresh} size="sm" type="button" variant="outline">
                  Retry
                </Button>
              }
              variant="destructive"
            >
              {currentWorkspaces.error}
            </SettingsCardAlert>
          ) : !projectId ? (
            <Empty className="rounded-none border-0 bg-transparent py-12" ink={false}>
              <EmptyHeader>
                <EmptyMedia
                  className="size-10 rounded-xl bg-surface-well text-text-tertiary"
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
            <SettingsCardAlert
              action={
                <Button ink={false} onClick={refresh} size="sm" type="button" variant="outline">
                  Retry
                </Button>
              }
              variant="destructive"
            >
              {current.error}
            </SettingsCardAlert>
          ) : skills.length ? (
            <div className="divide-y divide-border-hairline">
              {groups.map(({ source: item, skills: groupSkills }) => {
                const sourceOff = value?.disabledSources.includes(item)
                const SourceIcon = workspaceSources.includes(item) ? Folder : User
                return (
                  <Collapsible
                    key={item}
                    onOpenChange={(open) =>
                      setCollapsedSources(changeMembership(collapsedSources, item, !open))
                    }
                    open={!collapsedSources.includes(item)}
                  >
                    <CollapsibleTrigger
                      className="flex w-full cursor-pointer items-center gap-2 px-4 py-2.5 text-left text-xs font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
                      type="button"
                    >
                      <ChevronRight
                        aria-hidden="true"
                        className="size-3.5 shrink-0 transition-transform duration-150 ease-ll-out group-data-[state=open]/collapsible-trigger:rotate-90 motion-reduce:transition-none"
                      />
                      <SourceIcon aria-hidden="true" className="size-3.5 shrink-0" />
                      <span>{sourceLabels[item]}</span>
                      {sourceOff ? (
                        <Badge ink={false} size="sm" variant="secondary">
                          Source off
                        </Badge>
                      ) : null}
                      <span className="ml-auto font-mono text-text-tertiary tabular-nums">
                        {groupSkills.length}
                      </span>
                    </CollapsibleTrigger>
                    <CollapsibleContent ink={false}>
                      <SkillsList
                        onSelect={(skill, button) => {
                          selectedButton.current = button
                          setSelection({ projectId, skill })
                        }}
                        preferences={value}
                        saving={saving}
                        skills={groupSkills}
                        update={update}
                      />
                    </CollapsibleContent>
                  </Collapsible>
                )
              })}
            </div>
          ) : (
            <Empty className="rounded-none border-0 bg-transparent py-12" ink={false}>
              <EmptyHeader>
                <EmptyMedia
                  className="size-10 rounded-xl bg-surface-well text-text-tertiary"
                  ink={false}
                  variant="icon"
                >
                  <ScrollText aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>
                  {current.catalog?.skills.length ? 'No results' : 'Add your first skill'}
                </EmptyTitle>
                <EmptyDescription>
                  {current.catalog?.skills.length
                    ? 'No matching skills.'
                    : 'Open Skill sources to find an enabled folder. Add a skill there, then select Refresh.'}
                </EmptyDescription>
              </EmptyHeader>
              {normalizedQuery || source !== 'all' || favoritesOnly ? (
                <EmptyContent>
                  <Button
                    ink={false}
                    onClick={() => {
                      setSource('all')
                      setQuery('')
                      setFavoritesOnly(false)
                      setCollapsedSources([])
                    }}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    Reset filters
                  </Button>
                </EmptyContent>
              ) : null}
            </Empty>
          )}
        </SettingsSectionCard>
        {current?.catalog?.diagnostics.length ? (
          <SettingsSectionCard contentClassName="overflow-hidden" padded={false}>
            <Collapsible className="px-4 py-3.5">
              <CollapsibleTrigger asChild>
                <button
                  className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-md text-left text-sm font-medium text-text-primary transition-colors duration-150 ease-ll-out focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
                  type="button"
                >
                  <span className="flex items-center gap-2">
                    <ChevronRight
                      aria-hidden="true"
                      className="size-4 shrink-0 text-text-tertiary transition-transform duration-150 ease-ll-out group-data-[state=open]/collapsible-trigger:rotate-90 motion-reduce:transition-none"
                    />
                    <AlertTriangle aria-hidden="true" className="size-4 shrink-0 text-warning" />
                    <span>Discovery notices</span>
                  </span>
                  <Badge ink={false} size="sm" variant="warning">
                    {current.catalog.diagnostics.length}
                  </Badge>
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent className="pt-3.5" ink={false}>
                <ul className="flex flex-col gap-3 border-t border-border-hairline pt-3.5">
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
          </SettingsSectionCard>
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

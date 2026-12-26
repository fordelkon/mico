import type { SkillCatalog, SkillSource } from '@mico/protocol'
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
  EmptyTitle,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput
} from '@mico/ui'
import { isMacPlatform } from '@renderer/api'
import type { SkillSettings } from '@shared/ipc/schemas/skill-settings'
import {
  AlertTriangle,
  ChevronRight,
  FolderGit2,
  Plus,
  Search,
  Sparkles,
  Star,
  Terminal,
  User,
  X
} from 'lucide-react'
import type * as React from 'react'

import { SettingsCardAlert, SettingsRowsSkeleton, SettingsSectionCard } from '../settings-shell'
import { SkillsCardGroup } from './skill-card-group'
import { type Skill, sourceLabels, sourceShortLabels } from './skill-presentation'
import type { InlineContentEntry, StatusFilter } from './use-skills-settings'

function sourceIcon(source: SkillSource): React.JSX.Element {
  if (source.startsWith('project-')) {
    return <FolderGit2 aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
  }
  if (source === 'user-claude' || source === 'user-codex') {
    return <Terminal aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
  }
  if (source === 'user-agents' || source === 'user-config-agents') {
    return <User aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
  }
  return <Sparkles aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
}

interface SkillCatalogSectionProps {
  preferences?: SkillSettings
  saving: boolean
  update: (next: SkillSettings) => Promise<boolean>
  currentWorkspaces: { error?: string } | null
  projectId: string | undefined
  current: { catalog?: SkillCatalog; error?: string } | null
  query: string
  onQueryChange: (next: string) => void
  searchInputRef: React.RefObject<HTMLInputElement | null>
  statusFilter: StatusFilter
  onStatusFilterChange: (next: StatusFilter) => void
  statusPills: readonly { id: StatusFilter; label: string; count: number }[]
  effectiveSourceFilter: SkillSource | 'all'
  onSourceFilterChange: (next: SkillSource | 'all') => void
  sourcesWithSkills: readonly SkillSource[]
  sourceCounts: ReadonlyMap<SkillSource, number>
  allSkillsCount: number
  skills: Skill[]
  groups: ReadonlyArray<{ source: SkillSource; skills: Skill[] }>
  visibleCount: number
  editableSkills: readonly Skill[]
  enabledVisibleCount: number
  collapsedSources: readonly SkillSource[]
  onSetSourceCollapsed: (source: SkillSource, collapsed: boolean) => void
  hasActiveFilters: boolean
  expandedInlineSet: ReadonlySet<string>
  inlineContent: Readonly<Record<string, InlineContentEntry>>
  editingSkillId: string | null
  onChangeAll: (enabled: boolean) => void
  onResetFilters: () => void
  onRefresh: () => void
  onOpenCreate: () => void
  onToggleInlineContent: (skill: Skill) => void
  onRetryInlineContent: (skill: Skill) => void
  onInspect: (skill: Skill, button: HTMLButtonElement) => void
  onEdit: (skill: Skill) => void
  onReveal: (skill: Skill) => void
  onRequestDelete: (skill: Skill) => void
}

function SkillCatalogSection({
  preferences,
  saving,
  update,
  currentWorkspaces,
  projectId,
  current,
  query,
  onQueryChange,
  searchInputRef,
  statusFilter,
  onStatusFilterChange,
  statusPills,
  effectiveSourceFilter,
  onSourceFilterChange,
  sourcesWithSkills,
  sourceCounts,
  allSkillsCount,
  skills,
  groups,
  visibleCount,
  editableSkills,
  enabledVisibleCount,
  collapsedSources,
  onSetSourceCollapsed,
  hasActiveFilters,
  expandedInlineSet,
  inlineContent,
  editingSkillId,
  onChangeAll,
  onResetFilters,
  onRefresh,
  onOpenCreate,
  onToggleInlineContent,
  onRetryInlineContent,
  onInspect,
  onEdit,
  onReveal,
  onRequestDelete
}: SkillCatalogSectionProps): React.JSX.Element {
  return (
    <SettingsSectionCard
      aria-label="Skill catalog"
      contentClassName="overflow-hidden"
      padded={false}
    >
      <section
        aria-label="Skill catalog controls"
        className="space-y-2.5 border-b border-border-hairline bg-surface-well px-4 py-3"
      >
        <div className="flex flex-wrap items-center gap-2">
          <InputGroup
            className="h-8 min-w-0 flex-1 basis-56 border-border-subtle bg-surface-primary shadow-none dark:bg-surface-primary"
            ink={false}
          >
            <InputGroupAddon align="inline-start">
              <Search aria-hidden="true" className="size-3.5 text-text-tertiary" />
            </InputGroupAddon>
            <InputGroupInput
              aria-label="Search skills"
              onChange={(event) => onQueryChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && query) {
                  event.preventDefault()
                  onQueryChange('')
                }
              }}
              placeholder={`Search skills by name, tag, domain, or source… (/ or ${isMacPlatform() ? '⌘F' : 'Ctrl+F'})`}
              ref={searchInputRef}
              value={query}
            />
            {allSkillsCount > 0 ? (
              <InputGroupAddon align="inline-end">
                <span className="text-[11px] text-text-tertiary tabular-nums">
                  {skills.length}/{allSkillsCount}
                </span>
              </InputGroupAddon>
            ) : null}
            {query ? (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  aria-label="Clear search"
                  onClick={() => onQueryChange('')}
                  size="icon-xs"
                >
                  <X aria-hidden="true" />
                </InputGroupButton>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
        </div>

        <div
          aria-label="Filter by status"
          className="flex flex-wrap items-center gap-1.5"
          role="group"
        >
          {statusPills.map((pill) => {
            const active = statusFilter === pill.id
            return (
              <button
                aria-pressed={active}
                className={
                  active
                    ? 'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full border border-brand-border bg-brand-surface px-2.5 text-xs font-medium text-brand transition-colors duration-150 ease-ll-out focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none'
                    : 'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full border border-border-subtle bg-surface-primary px-2.5 text-xs font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none'
                }
                key={pill.id}
                onClick={() => onStatusFilterChange(pill.id)}
                type="button"
              >
                {pill.id === 'favorites' ? (
                  <Star aria-hidden="true" className={active ? 'size-3 fill-current' : 'size-3'} />
                ) : null}
                <span>{pill.label}</span>
                {pill.count > 0 && pill.id !== 'all' ? (
                  <span className="text-[11px] opacity-80 tabular-nums">{pill.count}</span>
                ) : null}
              </button>
            )
          })}
        </div>

        {sourcesWithSkills.length > 1 ? (
          <div
            aria-label="Filter by source"
            className="flex flex-wrap items-center gap-1.5 border-t border-border-hairline/70 pt-2"
            role="group"
          >
            <button
              aria-pressed={effectiveSourceFilter === 'all'}
              className={
                effectiveSourceFilter === 'all'
                  ? 'inline-flex h-6 cursor-pointer items-center gap-1 rounded-full bg-surface-active px-2.5 text-xs font-medium text-text-primary transition-colors duration-150 ease-ll-out focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none'
                  : 'inline-flex h-6 cursor-pointer items-center gap-1 rounded-full bg-transparent px-2.5 text-xs font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none'
              }
              onClick={() => onSourceFilterChange('all')}
              type="button"
            >
              All sources
            </button>
            {sourcesWithSkills.map((item) => {
              const active = effectiveSourceFilter === item
              const count = sourceCounts.get(item) ?? 0
              return (
                <button
                  aria-pressed={active}
                  className={
                    active
                      ? 'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full bg-surface-active px-2.5 text-xs font-medium text-text-primary transition-colors duration-150 ease-ll-out focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none'
                      : 'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full bg-transparent px-2.5 text-xs font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none'
                  }
                  key={item}
                  onClick={() => onSourceFilterChange(item)}
                  type="button"
                >
                  <span>{sourceShortLabels[item]}</span>
                  <span className="text-[11px] text-text-tertiary tabular-nums">{count}</span>
                </button>
              )
            })}
          </div>
        ) : null}
      </section>

      {preferences && visibleCount > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-hairline px-4 py-2">
          <span className="text-xs text-text-tertiary tabular-nums">
            {enabledVisibleCount} of {visibleCount} visible{' '}
            {visibleCount === 1 ? 'skill' : 'skills'} enabled
          </span>
          {editableSkills.length > 1 ? (
            <div className="flex items-center gap-1">
              <Button
                disabled={
                  saving ||
                  !editableSkills.some((skill) => preferences.disabledSkills.includes(skill.id))
                }
                ink={false}
                onClick={() => onChangeAll(true)}
                size="xs"
                type="button"
                variant="ghost"
              >
                Enable visible
              </Button>
              <Button
                disabled={
                  saving ||
                  editableSkills.every((skill) => preferences.disabledSkills.includes(skill.id))
                }
                ink={false}
                onClick={() => onChangeAll(false)}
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
        <SettingsRowsSkeleton label="Loading workspaces" />
      ) : currentWorkspaces.error ? (
        <SettingsCardAlert
          action={
            <Button ink={false} onClick={onRefresh} size="sm" type="button" variant="outline">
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
            <EmptyTitle>No workspace selected</EmptyTitle>
            <EmptyDescription>Add a workspace in Workspaces to browse skills.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : !current ? (
        <SettingsRowsSkeleton label="Loading skills" />
      ) : current.error ? (
        <SettingsCardAlert
          action={
            <Button ink={false} onClick={onRefresh} size="sm" type="button" variant="outline">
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
            const sourceOff = preferences?.disabledSources.includes(item)
            return (
              <Collapsible
                key={item}
                onOpenChange={(open) => onSetSourceCollapsed(item, !open)}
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
                  {sourceIcon(item)}
                  <span>{sourceLabels[item]}</span>
                  {sourceOff ? (
                    <span className="text-xs font-normal text-text-tertiary">Source off</span>
                  ) : null}
                  <Badge className="ml-auto" ink={false} size="sm" variant="secondary">
                    {groupSkills.length}
                  </Badge>
                </CollapsibleTrigger>
                <CollapsibleContent ink={false}>
                  <SkillsCardGroup
                    editingSkillId={editingSkillId}
                    expandedIds={expandedInlineSet}
                    inlineContent={inlineContent}
                    onEdit={onEdit}
                    onInspect={onInspect}
                    onRequestDelete={onRequestDelete}
                    onRetryInlineContent={onRetryInlineContent}
                    onReveal={onReveal}
                    onToggleInlineContent={onToggleInlineContent}
                    preferences={preferences}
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
            <EmptyTitle>{allSkillsCount ? 'No matching skills' : 'No skills found'}</EmptyTitle>
            <EmptyDescription>
              {allSkillsCount
                ? 'No skills match the current filters.'
                : 'Create a new skill, import one from disk, or add a SKILL.md folder and refresh.'}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            {hasActiveFilters ? (
              <Button
                ink={false}
                onClick={onResetFilters}
                size="xs"
                type="button"
                variant="outline"
              >
                Reset filters
              </Button>
            ) : (
              <Button ink={false} onClick={onOpenCreate} size="xs" type="button" variant="outline">
                <Plus aria-hidden="true" className="size-3.5" />
                Create skill
              </Button>
            )}
          </EmptyContent>
        </Empty>
      )}
    </SettingsSectionCard>
  )
}

function SkillDiagnosticsCard({
  diagnostics
}: {
  diagnostics: SkillCatalog['diagnostics']
}): React.JSX.Element {
  return (
    <SettingsSectionCard contentClassName="overflow-hidden" padded={false}>
      <Collapsible className="px-4 py-3">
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
            <span className="text-xs font-medium text-warning tabular-nums">
              {diagnostics.length}
            </span>
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-3.5" ink={false}>
          <ul className="divide-y divide-border-hairline border-t border-border-hairline">
            {diagnostics.map(({ path, source: diagnosticSource, message }, index) => (
              <li
                className="py-2.5 text-xs text-text-secondary wrap-anywhere first:pt-3 last:pb-0"
                key={`${path}:${index}`}
              >
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="font-medium text-text-primary">
                    {sourceLabels[diagnosticSource]}
                  </span>
                  <span className="font-mono text-[11px] text-text-tertiary">{path}</span>
                </div>
                <p className="mt-1 leading-relaxed">{message}</p>
              </li>
            ))}
          </ul>
        </CollapsibleContent>
      </Collapsible>
    </SettingsSectionCard>
  )
}

export { SkillCatalogSection, SkillDiagnosticsCard }

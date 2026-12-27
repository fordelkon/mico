import { Badge, Button, IconTooltipButton, Skeleton, Toggle, TooltipProvider } from '@mico/ui'
import type { SkillSettings } from '@shared/ipc/schemas/skill-settings'
import { ChevronDown, Eye, FolderOpen, Pencil, Star, Trash2 } from 'lucide-react'
import * as React from 'react'

import { SettingsAlert } from '../settings-shell'
import {
  EXCEPTION_TRUST_BADGE,
  isBlockedByTrustPolicy,
  isWritableSource,
  type Skill
} from './skill-presentation'
import { changeMembership, type InlineContentEntry } from './use-skills-settings'

const SKILLS_PER_SOURCE_CAP = 10

interface SkillsCardGroupProps {
  skills: Skill[]
  preferences?: SkillSettings
  saving: boolean
  expandedIds: ReadonlySet<string>
  inlineContent: Readonly<Record<string, InlineContentEntry>>
  editingSkillId: string | null
  onToggleInlineContent: (skill: Skill) => void
  onRetryInlineContent: (skill: Skill) => void
  onInspect: (skill: Skill, button: HTMLButtonElement) => void
  onEdit: (skill: Skill) => void
  onReveal: (skill: Skill) => void
  onRequestDelete: (skill: Skill) => void
  update: (next: SkillSettings) => Promise<boolean>
}

interface SkillCardItemProps {
  skill: Skill
  hasPreferences: boolean
  favorite: boolean
  disabledSource: boolean
  isRejected: boolean
  isSkillOff: boolean
  trustBlocked: boolean
  saving: boolean
  contentOpen: boolean
  contentEntry: InlineContentEntry | undefined
  isLoadingEdit: boolean
  onToggleFavorite: (skillId: string, nextFavorite: boolean) => void
  onToggleEnabled: (skillId: string, enabled: boolean) => void
  onToggleInlineContent: (skill: Skill) => void
  onRetryInlineContent: (skill: Skill) => void
  onInspect: (skill: Skill, button: HTMLButtonElement) => void
  onEdit: (skill: Skill) => void
  onReveal: (skill: Skill) => void
  onRequestDelete: (skill: Skill) => void
}

const SkillCardItem = React.memo(function SkillCardItem({
  skill,
  hasPreferences,
  favorite,
  disabledSource,
  isRejected,
  isSkillOff,
  trustBlocked,
  saving,
  contentOpen,
  contentEntry,
  isLoadingEdit,
  onToggleFavorite,
  onToggleEnabled,
  onToggleInlineContent,
  onRetryInlineContent,
  onInspect,
  onEdit,
  onReveal,
  onRequestDelete
}: SkillCardItemProps): React.JSX.Element {
  const trustMeta =
    skill.trustGrade && skill.trustGrade !== 'SAFE'
      ? EXCEPTION_TRUST_BADGE[skill.trustGrade]
      : undefined
  const hasReviewIssues =
    (skill.lintWarnings?.length ?? 0) > 0 || (skill.collisions?.length ?? 0) > 0

  return (
    <div
      className="rounded-xl border border-border-hairline bg-surface-primary/80 p-3.5 transition-colors duration-150 ease-ll-out hover:border-border-subtle motion-reduce:transition-none"
      data-slot="skill-card"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={
                isSkillOff
                  ? 'text-sm font-medium text-text-secondary wrap-anywhere'
                  : 'text-sm font-medium text-text-primary wrap-anywhere'
              }
            >
              {skill.name}
            </span>
            {skill.disableModelInvocation && skill.userInvocable ? (
              <Badge ink={false} size="sm" variant="outline">
                Manual only
              </Badge>
            ) : null}
            {!skill.userInvocable ? (
              <Badge ink={false} size="sm" variant="outline">
                Model only
              </Badge>
            ) : null}
            {trustMeta ? (
              <Badge ink={false} size="sm" variant={trustMeta.variant}>
                {trustMeta.label}
              </Badge>
            ) : null}
            {hasReviewIssues ? (
              <Badge ink={false} size="sm" variant="warning">
                Needs review
              </Badge>
            ) : null}
            {trustBlocked ? (
              <Badge ink={false} size="sm" variant="secondary">
                Model blocked
              </Badge>
            ) : null}
          </div>
          <p className="line-clamp-2 text-xs leading-relaxed text-text-secondary wrap-anywhere">
            {skill.description}
          </p>
          {skill.domain || skill.tags?.length ? (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-text-tertiary">
              {skill.domain ? <span>{skill.domain}</span> : null}
              {skill.tags?.length ? (
                <span className="truncate">{skill.tags.slice(0, 5).join(' · ')}</span>
              ) : null}
            </div>
          ) : null}
        </div>
        {hasPreferences ? (
          <div className="flex shrink-0 items-center gap-1.5">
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
              onClick={() => onToggleFavorite(skill.id, !favorite)}
              size="icon-sm"
              tooltip={favorite ? 'Unpin from $ skill picker' : 'Pin to top of $ skill picker'}
              type="button"
              variant="ghost"
            />
            <Toggle
              aria-label={`Enable ${skill.name}`}
              checked={!isSkillOff}
              disabled={saving || disabledSource || isRejected}
              ink={false}
              onCheckedChange={(enabled) => onToggleEnabled(skill.id, enabled)}
            />
          </div>
        ) : null}
      </div>

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border-hairline/70 pt-2">
        <button
          aria-expanded={contentOpen}
          className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-xs font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:bg-surface-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none"
          onClick={() => onToggleInlineContent(skill)}
          type="button"
        >
          <ChevronDown
            aria-hidden="true"
            className={
              contentOpen
                ? 'size-3.5 rotate-180 text-text-tertiary transition-transform duration-150 ease-ll-out motion-reduce:transition-none'
                : 'size-3.5 text-text-tertiary transition-transform duration-150 ease-ll-out motion-reduce:transition-none'
            }
          />
          <span>View content</span>
        </button>
        <div className="flex items-center gap-1">
          <Button
            aria-label={`View ${skill.name}`}
            className="h-6 gap-1 px-2 text-xs text-text-secondary hover:text-text-primary"
            ink={false}
            onClick={(event) => onInspect(skill, event.currentTarget)}
            size="xs"
            type="button"
            variant="ghost"
          >
            <Eye aria-hidden="true" className="size-3.5" />
            Inspect
          </Button>
          <Button
            aria-label={`${isWritableSource(skill.source) ? 'Edit' : 'Edit copy of'} ${skill.name}`}
            className="h-6 gap-1 px-2 text-xs text-text-secondary hover:text-text-primary"
            disabled={isLoadingEdit}
            ink={false}
            onClick={() => onEdit(skill)}
            size="xs"
            type="button"
            variant="ghost"
          >
            <Pencil aria-hidden="true" className="size-3.5" />
            {isLoadingEdit ? 'Opening…' : isWritableSource(skill.source) ? 'Edit' : 'Edit copy'}
          </Button>
          <IconTooltipButton
            className="text-text-tertiary hover:text-text-primary"
            icon={<FolderOpen aria-hidden="true" className="size-3.5" />}
            ink={false}
            label={`Reveal ${skill.name}`}
            onClick={() => onReveal(skill)}
            size="icon-xs"
            tooltip="Reveal SKILL.md in file manager"
            type="button"
            variant="ghost"
          />
          {isWritableSource(skill.source) && (
            <IconTooltipButton
              className="text-text-tertiary hover:bg-danger-surface/65 hover:text-destructive"
              icon={<Trash2 aria-hidden="true" className="size-3.5" />}
              ink={false}
              label={`Delete ${skill.name}`}
              onClick={() => onRequestDelete(skill)}
              size="icon-xs"
              tooltip="Delete skill"
              type="button"
              variant="ghost"
            />
          )}
        </div>
      </div>

      {contentOpen ? (
        <div className="mt-2.5 overflow-hidden rounded-lg border border-border-hairline bg-code-body">
          {!contentEntry || contentEntry.status === 'loading' ? (
            <div className="space-y-2 p-3" role="status">
              <span className="sr-only">Loading {skill.name} content</span>
              <Skeleton className="h-3 w-3/4 rounded-sm" />
              <Skeleton className="h-3 w-full rounded-sm" />
              <Skeleton className="h-3 w-2/3 rounded-sm" />
            </div>
          ) : contentEntry.status === 'error' ? (
            <div className="p-3">
              <SettingsAlert
                action={
                  <Button
                    ink={false}
                    onClick={() => onRetryInlineContent(skill)}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    Retry
                  </Button>
                }
                variant="destructive"
              >
                {contentEntry.error}
              </SettingsAlert>
            </div>
          ) : (
            <pre className="max-h-56 overflow-auto p-3 font-mono text-xs leading-relaxed text-text-primary">
              <code>{contentEntry.document?.content ?? ''}</code>
            </pre>
          )}
        </div>
      ) : null}
    </div>
  )
})

function SkillsCardGroup({
  skills,
  preferences,
  saving,
  expandedIds,
  inlineContent,
  editingSkillId,
  onToggleInlineContent,
  onRetryInlineContent,
  onInspect,
  onEdit,
  onReveal,
  onRequestDelete,
  update
}: SkillsCardGroupProps): React.JSX.Element {
  const [expandedList, setExpandedList] = React.useState(false)
  const visibleSkills = expandedList ? skills : skills.slice(0, SKILLS_PER_SOURCE_CAP)
  const hiddenCount = skills.length - visibleSkills.length
  const preferencesRef = React.useRef(preferences)
  React.useLayoutEffect(() => {
    preferencesRef.current = preferences
  }, [preferences])

  const handleToggleFavorite = React.useCallback(
    (skillId: string, nextFavorite: boolean): void => {
      const current = preferencesRef.current
      if (!current) return
      void update({
        ...current,
        favorites: changeMembership(current.favorites, skillId, nextFavorite)
      })
    },
    [update]
  )

  const handleToggleEnabled = React.useCallback(
    (skillId: string, enabled: boolean): void => {
      const current = preferencesRef.current
      if (!current) return
      void update({
        ...current,
        disabledSkills: changeMembership(current.disabledSkills, skillId, !enabled)
      })
    },
    [update]
  )

  const favoriteSet = React.useMemo(
    () => new Set(preferences?.favorites ?? []),
    [preferences?.favorites]
  )
  const disabledSourceSet = React.useMemo(
    () => new Set(preferences?.disabledSources ?? []),
    [preferences?.disabledSources]
  )
  const disabledSkillSet = React.useMemo(
    () => new Set(preferences?.disabledSkills ?? []),
    [preferences?.disabledSkills]
  )
  const trustPolicy = preferences?.trustPolicy ?? 'reject-only'
  const hasPreferences = Boolean(preferences)

  return (
    <TooltipProvider delayDuration={350}>
      <div className="flex flex-col gap-2 px-3 pb-3">
        {visibleSkills.map((skill) => {
          const favorite = favoriteSet.has(skill.id)
          const disabledSource = disabledSourceSet.has(skill.source)
          const isRejected = skill.trustGrade === 'REJECT'
          const isSkillOff = disabledSource || isRejected || disabledSkillSet.has(skill.id)
          const trustBlocked = isBlockedByTrustPolicy(skill.trustGrade, trustPolicy)

          return (
            <SkillCardItem
              contentEntry={inlineContent[skill.id]}
              contentOpen={expandedIds.has(skill.id)}
              disabledSource={disabledSource}
              favorite={favorite}
              hasPreferences={hasPreferences}
              isLoadingEdit={editingSkillId === skill.id}
              isRejected={isRejected}
              isSkillOff={isSkillOff}
              key={skill.id}
              onEdit={onEdit}
              onInspect={onInspect}
              onRequestDelete={onRequestDelete}
              onRetryInlineContent={onRetryInlineContent}
              onReveal={onReveal}
              onToggleEnabled={handleToggleEnabled}
              onToggleFavorite={handleToggleFavorite}
              onToggleInlineContent={onToggleInlineContent}
              saving={saving}
              skill={skill}
              trustBlocked={trustBlocked}
            />
          )
        })}
        {skills.length > SKILLS_PER_SOURCE_CAP ? (
          <div className="flex justify-center pt-1">
            <Button
              ink={false}
              onClick={() => setExpandedList((prev) => !prev)}
              size="xs"
              type="button"
              variant="ghost"
            >
              {expandedList ? 'Show less' : `Show more (${hiddenCount})`}
            </Button>
          </div>
        ) : null}
      </div>
    </TooltipProvider>
  )
}

export { SkillsCardGroup }

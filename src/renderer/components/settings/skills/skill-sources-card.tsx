import type { SkillSource } from '@mico/protocol'
import {
  Badge,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  IconTooltipButton,
  Toggle,
  TooltipProvider
} from '@mico/ui'
import type {
  SkillSettings,
  SkillSourceInfo,
  SkillTrustPolicy
} from '@shared/ipc/schemas/skill-settings'
import { ChevronRight, FolderOpen, RotateCcw } from 'lucide-react'
import type * as React from 'react'

import {
  type SegmentedOption,
  SettingsSegmentedControl,
  settingsRowListClass
} from '../settings-controls'
import { SettingsRow } from '../settings-row'
import { useSettingsSearchState } from '../settings-search-target'
import { SettingsSectionCard } from '../settings-shell'
import { sourceLabels, sourceShortLabels } from './skill-presentation'

const TRUST_POLICY_OPTIONS: readonly SegmentedOption<SkillTrustPolicy>[] = [
  { value: 'reject-only', label: 'Reject only' },
  { value: 'block-unsafe', label: 'Block unsafe' },
  { value: 'safe-only', label: 'Safe only' }
]

interface SkillPolicyCardProps {
  value: SkillSettings
  saving: boolean
  onUpdate: (next: SkillSettings) => Promise<boolean>
}

function SkillPolicyCard({ value, saving, onUpdate }: SkillPolicyCardProps): React.JSX.Element {
  const policyCustomized = Boolean(
    value.manualOnly || value.suggestExtraction || value.trustPolicy !== 'reject-only'
  )

  return (
    <SettingsSectionCard
      action={
        policyCustomized ? (
          <Button
            disabled={saving}
            ink={false}
            onClick={() =>
              void onUpdate({
                ...value,
                manualOnly: false,
                suggestExtraction: false,
                trustPolicy: 'reject-only'
              })
            }
            size="xs"
            type="button"
            variant="ghost"
          >
            <RotateCcw aria-hidden="true" className="size-3" />
            Restore defaults
          </Button>
        ) : undefined
      }
      anchorId="settings-skills-policy"
      contentClassName={settingsRowListClass}
      padded={false}
      title="Invocation & trust policy"
    >
      <SettingsRow
        description="Let the model discover and load eligible skills automatically. Turn off to run skills only when invoked manually with $skill (synced with Chat → Tools)."
        htmlFor="skills-auto-discovery"
        title="Automatic skill discovery"
      >
        <Toggle
          aria-label="Automatic skill discovery"
          checked={!(value.manualOnly ?? false)}
          disabled={saving}
          id="skills-auto-discovery"
          ink={false}
          onCheckedChange={(auto) => void onUpdate({ ...value, manualOnly: !auto })}
        />
      </SettingsRow>
      <SettingsRow
        description="Propose a reusable workflow after checks pass. Approved skills run only when selected."
        help={
          value.disabledSources.includes('project-agents') ? (
            <span id="extraction-help">
              Enable Workspace (.agents) in Skill sources to use this feature.
            </span>
          ) : undefined
        }
        htmlFor="skills-suggest-extraction"
        title="Suggest reusable skills"
      >
        <Toggle
          aria-describedby={
            value.disabledSources.includes('project-agents') ? 'extraction-help' : undefined
          }
          aria-label="Suggest reusable skills"
          checked={value.suggestExtraction ?? false}
          disabled={saving || value.disabledSources.includes('project-agents')}
          id="skills-suggest-extraction"
          ink={false}
          onCheckedChange={(checked) => void onUpdate({ ...value, suggestExtraction: checked })}
        />
      </SettingsRow>
      <SettingsRow
        help="Blocked skills cannot be loaded automatically by the model. REJECT skills are always blocked; explicit $skill invocation remains available for non-rejected skills."
        title="Skill trust policy"
      >
        <SettingsSegmentedControl
          aria-label="Skill trust policy"
          disabled={saving}
          onValueChange={(nextPolicy) => void onUpdate({ ...value, trustPolicy: nextPolicy })}
          options={TRUST_POLICY_OPTIONS}
          value={value.trustPolicy}
        />
      </SettingsRow>
    </SettingsSectionCard>
  )
}

interface SourceFolderGroupProps {
  title: string
  items: readonly SkillSourceInfo[]
  disabledSources: readonly SkillSource[]
  projectId: string | undefined
  saving: boolean
  onToggle: (source: SkillSource, enabled: boolean) => void
  onOpenFolder: (item: SkillSourceInfo) => void
}

function SourceFolderGroup({
  title,
  items,
  disabledSources,
  projectId,
  saving,
  onToggle,
  onOpenFolder
}: SourceFolderGroupProps): React.JSX.Element {
  return (
    <div className="space-y-2">
      <div className="px-0.5 text-xs font-medium text-text-secondary">{title}</div>
      <div className="grid gap-1.5 sm:grid-cols-2">
        {items.map((item) => {
          const enabled = !disabledSources.includes(item.source)
          const toggleId = `skill-source-${item.source}`
          const canOpen = Boolean(projectId) && (item.exists || item.writable)
          const countLabel =
            item.skillCount > 0
              ? `${item.skillCount} ${item.skillCount === 1 ? 'skill' : 'skills'}`
              : item.exists
                ? 'Empty'
                : 'Not created'

          return (
            <div
              className={
                enabled
                  ? 'flex items-center justify-between gap-2.5 rounded-lg border border-border-hairline bg-surface-well/55 px-3 py-2 transition-[background-color,opacity] duration-150 ease-ll-out hover:bg-surface-hover motion-reduce:transition-none'
                  : 'flex items-center justify-between gap-2.5 rounded-lg border border-border-hairline/70 bg-surface-well/30 px-3 py-2 opacity-75 transition-[background-color,opacity] duration-150 ease-ll-out hover:bg-surface-hover hover:opacity-100 motion-reduce:transition-none'
              }
              key={item.source}
            >
              <label className="min-w-0 flex-1 cursor-pointer space-y-1" htmlFor={toggleId}>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    className={
                      enabled
                        ? 'text-xs font-medium text-text-primary'
                        : 'text-xs font-medium text-text-tertiary'
                    }
                  >
                    {sourceShortLabels[item.source]}
                  </span>
                  {item.skillCount > 0 ? (
                    <Badge ink={false} size="sm" variant="secondary">
                      {countLabel}
                    </Badge>
                  ) : (
                    <span className="text-[11px] text-text-tertiary">{countLabel}</span>
                  )}
                </div>
                <div className="truncate font-mono text-[11px] text-text-tertiary">
                  {item.displayPath}
                </div>
              </label>
              <div className="flex shrink-0 items-center gap-1">
                <IconTooltipButton
                  className="text-text-tertiary hover:text-text-primary"
                  disabled={!canOpen}
                  icon={<FolderOpen aria-hidden="true" className="size-3.5" />}
                  ink={false}
                  label={`Open ${sourceLabels[item.source]} folder`}
                  onClick={() => onOpenFolder(item)}
                  size="icon-xs"
                  tooltip={
                    item.exists
                      ? `Open ${item.displayPath}`
                      : item.writable
                        ? `Create and open ${item.displayPath}`
                        : 'Folder has not been created yet'
                  }
                  type="button"
                  variant="ghost"
                />
                <Toggle
                  aria-label={`Enable ${sourceLabels[item.source]}`}
                  checked={enabled}
                  disabled={saving}
                  id={toggleId}
                  ink={false}
                  onCheckedChange={(checked) => onToggle(item.source, checked)}
                />
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

interface SkillSourcesCardProps {
  sourceInfos: readonly SkillSourceInfo[]
  disabledSources: readonly SkillSource[]
  projectId: string | undefined
  saving: boolean
  onToggle: (source: SkillSource, enabled: boolean) => void
  onOpenFolder: (item: SkillSourceInfo) => void
}

function SkillSourcesCard({
  sourceInfos,
  disabledSources,
  projectId,
  saving,
  onToggle,
  onOpenFolder
}: SkillSourcesCardProps): React.JSX.Element {
  const [open, setOpen] = useSettingsSearchState<boolean>(false, (id) =>
    id === 'skills-discovery' ? true : undefined
  )
  const workspaceSourceInfos = sourceInfos.filter((item) => item.scope === 'project')
  const userSourceInfos = sourceInfos.filter((item) => item.scope === 'user')
  const activeFolderCount = sourceInfos.filter((item) => item.skillCount > 0).length

  return (
    <SettingsSectionCard
      anchorId="settings-skills-sources"
      contentClassName="overflow-hidden"
      padded={false}
    >
      <Collapsible className="px-4 py-3" open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger asChild>
          <button
            data-settings-hit="skills-discovery"
            className="flex w-full cursor-pointer items-center gap-2 rounded-md text-left text-[13px] font-medium text-text-secondary transition-colors duration-150 ease-ll-out hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
            type="button"
          >
            <ChevronRight
              aria-hidden="true"
              className="size-3.5 shrink-0 text-text-tertiary transition-transform duration-150 ease-ll-out group-data-[state=open]/collapsible-trigger:rotate-90 motion-reduce:transition-none"
            />
            <span>Skill sources</span>
            <span className="ml-auto flex items-center gap-2 text-xs font-normal text-text-tertiary tabular-nums">
              {activeFolderCount > 0 ? <span>{activeFolderCount} active</span> : null}
              {disabledSources.length > 0 ? <span>{disabledSources.length} off</span> : null}
            </span>
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-3.5" ink={false}>
          <TooltipProvider delayDuration={350}>
            <div className="space-y-4 border-t border-border-hairline pt-3.5">
              <SourceFolderGroup
                disabledSources={disabledSources}
                items={workspaceSourceInfos}
                onOpenFolder={onOpenFolder}
                onToggle={onToggle}
                projectId={projectId}
                saving={saving}
                title="Workspace folders"
              />
              <div className="border-t border-border-hairline pt-3.5">
                <SourceFolderGroup
                  disabledSources={disabledSources}
                  items={userSourceInfos}
                  onOpenFolder={onOpenFolder}
                  onToggle={onToggle}
                  projectId={projectId}
                  saving={saving}
                  title="User folders"
                />
              </div>
            </div>
          </TooltipProvider>
        </CollapsibleContent>
      </Collapsible>
    </SettingsSectionCard>
  )
}

export { SkillPolicyCard, SkillSourcesCard }

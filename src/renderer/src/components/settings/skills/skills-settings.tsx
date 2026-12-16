import type { SkillCatalog } from '@mico/coding-agent/contracts'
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
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  Spinner
} from '@mico/ui'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { ChevronRight, RefreshCw, ScrollText, Search } from 'lucide-react'
import * as React from 'react'

import { SettingsAlert, SettingsPageShell } from '../settings-shell'
import { SkillDetailDialog } from './skill-detail-dialog'
import { loadError, sourceLabels } from './skill-presentation'
import './skills-settings.css'

type Skill = SkillCatalog['skills'][number]

interface SkillsListProps {
  skills: Skill[]
  onSelect: (skill: Skill, button: HTMLButtonElement) => void
}

function SkillsList({ skills, onSelect }: SkillsListProps): React.JSX.Element {
  const { containerProps, getItemProps, highlightProps } = useGlidingHighlight<HTMLButtonElement>()

  return (
    <div className="relative flex flex-col gap-0.5 p-2" {...containerProps}>
      <span
        {...highlightProps}
        className={`${highlightProps.className} inset-x-2 rounded-lg bg-surface-secondary/75`}
      />
      {skills.map((skill) => (
        <button
          {...getItemProps(skill.id)}
          key={skill.id}
          aria-label={`View ${skill.name}`}
          type="button"
          className="relative z-10 flex min-w-0 cursor-pointer items-start gap-3 rounded-lg p-3 text-left transition-colors hover:text-text-primary focus-visible:bg-transparent focus-visible:outline-2 focus-visible:outline-ring"
          onClick={(event) => onSelect(skill, event.currentTarget)}
        >
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand/10 text-brand">
            <ScrollText aria-hidden="true" className="size-4" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="break-words text-sm font-medium text-text-primary">{skill.name}</span>
            <span className="line-clamp-2 break-words text-[13px] leading-relaxed text-text-secondary">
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
      ))}
    </div>
  )
}

function SkillsSettings({ initialProjectId }: { initialProjectId?: string }): React.JSX.Element {
  const [revision, setRevision] = React.useState(0)
  const [workspaceResult, setWorkspaceResult] = React.useState<{
    revision: number
    projects?: WorkspaceProject[]
    error?: string
  } | null>(null)
  React.useEffect(() => {
    let active = true
    void window.api.workspaces.list().then(
      (projects) => {
        if (active) setWorkspaceResult({ revision, projects })
      },
      (error) => {
        if (active)
          setWorkspaceResult({
            revision,
            error: loadError(error instanceof Error ? error.message : '', 'Workspaces')
          })
      }
    )
    return () => {
      active = false
    }
  }, [revision])
  const currentWorkspaces = workspaceResult?.revision === revision ? workspaceResult : null
  const projects = currentWorkspaces?.projects ?? []
  const activeProject =
    projects.find(({ id }) => id === initialProjectId) ??
    projects.find(({ isDefault }) => isDefault) ??
    projects[0]
  const projectId = activeProject?.id
  const [query, setQuery] = React.useState('')
  const [selection, setSelection] = React.useState<{ projectId: string; skill: Skill } | null>(null)
  const selectedSkill = selection && selection.projectId === projectId ? selection.skill : null
  const [result, setResult] = React.useState<{
    projectId: string
    revision: number
    catalog?: SkillCatalog
    error?: string
  } | null>(null)
  const selectedButton = React.useRef<HTMLButtonElement | null>(null)

  React.useEffect(() => {
    if (!projectId) return
    let active = true
    void window.api.skills.list({ projectId }).then(
      (catalog) => {
        if (active) setResult({ projectId, revision, catalog })
      },
      (error) => {
        if (active)
          setResult({
            projectId,
            revision,
            error: loadError(error instanceof Error ? error.message : '', 'Skills')
          })
      }
    )
    return () => {
      active = false
    }
  }, [projectId, revision])
  const current =
    result && result.projectId === projectId && result.revision === revision ? result : null
  const normalizedQuery = query.trim().toLocaleLowerCase()
  const skills = (current?.catalog?.skills ?? []).filter(({ name, description }) =>
    `${name} ${description}`.toLocaleLowerCase().includes(normalizedQuery)
  )
  const refresh = (): void => {
    setSelection(null)
    setRevision((value) => value + 1)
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
              className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle/70 bg-surface-secondary/35 px-4 py-3"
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
              {current?.catalog ? (
                <Badge
                  className="border-border-subtle bg-surface-primary font-mono text-[11px] text-text-secondary"
                  ink={false}
                  size="sm"
                  variant="outline"
                >
                  {current.catalog.skills.length}{' '}
                  {current.catalog.skills.length === 1 ? 'skill' : 'skills'}
                </Badge>
              ) : null}
            </section>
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
            ) : (
              <>
                {skills.length ? (
                  <SkillsList
                    onSelect={(skill, button) => {
                      selectedButton.current = button
                      setSelection({ projectId, skill })
                    }}
                    skills={skills}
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
              </>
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
                    className="flex w-full cursor-pointer items-center justify-between gap-3 text-left text-sm font-medium text-text-secondary transition-colors hover:text-text-primary focus-visible:outline-2 focus-visible:outline-ring"
                    type="button"
                  >
                    <span className="flex items-center gap-2">
                      <ChevronRight
                        aria-hidden="true"
                        className="size-4 shrink-0 transition-transform duration-150 group-data-[state=open]/collapsible-trigger:rotate-90"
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
                    {current.catalog.diagnostics.map(({ path, source, message }, index) => (
                      <li
                        className="break-words text-xs text-text-secondary"
                        key={`${path}:${index}`}
                      >
                        <p className="font-mono font-medium text-text-primary">
                          {sourceLabels[source]} · {path}
                        </p>
                        <p className="mt-1 leading-relaxed">{message}</p>
                      </li>
                    ))}
                  </ul>
                </CollapsibleContent>
              </Collapsible>
            </div>
          </Card>
        ) : null}
      </SettingsPageShell>
      {selectedSkill && projectId ? (
        <SkillDetailDialog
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

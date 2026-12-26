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
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconTooltipButton,
  RadioSelect,
  Spinner,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  TooltipProvider
} from '@mico/ui'
import { useWorkspaceCatalog } from '@renderer/stores'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { Plus, RefreshCw } from 'lucide-react'
import * as React from 'react'

import { useSettingsSearchState } from '../settings-search-target'
import {
  SettingsAlert,
  SettingsPageShell,
  SettingsRowsSkeleton,
  SettingsSectionCard
} from '../settings-shell'
import { projectOptions } from '../workspaces/project-options'
import { MemoryEditor } from './memory-editor'
import { MemoryHistoryDialog } from './memory-history-dialog'
import { MemoryRecordCard } from './memory-record-card'
import { MemorySettingsControls } from './memory-settings-controls'
import { MemoryToolbar } from './memory-toolbar'
import { useMemorySettings } from './use-memory-settings'

function MemorySettings({ initialProjectId }: { initialProjectId?: string }): React.JSX.Element {
  const catalog = useWorkspaceCatalog()
  const [projectId, setProjectId] = React.useState(initialProjectId)

  const hasLoadedProjects = catalog.status === 'loaded' || catalog.projects.length > 0
  const projects = hasLoadedProjects ? catalog.projects : undefined

  const project =
    projects?.find((candidate) => candidate.id === projectId) ??
    projects?.find((candidate) => candidate.isDefault) ??
    projects?.[0]

  const workspaceSelectOptions = React.useMemo(
    () =>
      projects
        ? projectOptions(projects)
            .slice(1)
            .map((option) => ({
              value: option.value,
              label: <span className="block max-w-40 truncate">{option.label}</span>
            }))
        : [],
    [projects]
  )

  return (
    <SettingsPageShell
      actions={
        project && workspaceSelectOptions.length > 1 ? (
          <RadioSelect
            align="end"
            aria-label="Memory workspace"
            ink={false}
            onValueChange={setProjectId}
            options={workspaceSelectOptions}
            value={project.id}
          />
        ) : undefined
      }
      description="Review saved user and project memories and tune automatic recall."
      title="Memory"
    >
      {catalog.error ? (
        <SettingsAlert
          action={
            <Button
              ink={false}
              onClick={() => void catalog.refresh()}
              size="sm"
              type="button"
              variant="outline"
            >
              Retry
            </Button>
          }
        >
          {catalog.error}
        </SettingsAlert>
      ) : null}
      {projects ? (
        <MemoryCatalog key={project?.id} project={project} />
      ) : !catalog.error ? (
        <SettingsSectionCard aria-label="Loading workspaces" padded={false}>
          <SettingsRowsSkeleton label="Loading workspaces" />
        </SettingsSectionCard>
      ) : null}
    </SettingsPageShell>
  )
}

function MemoryCatalog({ project }: { project?: WorkspaceProject }): React.JSX.Element {
  const projectId = project?.id
  const [tab, setTab] = useSettingsSearchState<string>('memories', (id) =>
    id === 'memory-recall' ? 'preferences' : id === 'memory-catalog' ? 'memories' : undefined
  )
  const {
    state,
    busy,
    pageCurrent,
    hasMore,
    linkedRecordsCount,
    totalMemories,
    setQuery,
    setScope,
    setCategory,
    togglePinnedOnly,
    setPrompt,
    setTaskPhase,
    openEditor,
    closeEditor,
    refresh,
    onRolledBack,
    loadMore,
    mutate,
    verifyVisibleDrift,
    configure
  } = useMemorySettings(projectId)

  const refreshButton = (
    <IconTooltipButton
      disabled={busy}
      icon={
        <RefreshCw
          aria-hidden="true"
          className={busy ? 'size-3.5 animate-spin motion-reduce:animate-none' : 'size-3.5'}
        />
      }
      ink={false}
      label="Refresh memories"
      onClick={refresh}
      size="icon-sm"
      type="button"
      variant="outline"
    />
  )

  if (!state.page || !state.settings) {
    return state.error ? (
      <SettingsAlert action={refreshButton}>{state.error}</SettingsAlert>
    ) : (
      <SettingsSectionCard aria-label="Loading memories" padded={false}>
        <SettingsRowsSkeleton label="Loading memories" />
      </SettingsSectionCard>
    )
  }

  return (
    <TooltipProvider delayDuration={350}>
      {state.error && !state.editor ? (
        <SettingsAlert action={refreshButton}>{state.error}</SettingsAlert>
      ) : null}
      {state.notice ? (
        <SettingsAlert role="status" variant="info">
          {state.notice}
        </SettingsAlert>
      ) : null}

      <div
        className="rounded-xl transition-shadow duration-300 ease-ll-out data-[anchor-highlight=true]:ring-2 data-[anchor-highlight=true]:ring-brand/60 data-[anchor-highlight=true]:ring-offset-4 data-[anchor-highlight=true]:ring-offset-background motion-reduce:transition-none"
        data-settings-anchor="settings-memory-catalog"
        id="settings-memory-catalog"
      >
        <Tabs className="gap-5" value={tab} onValueChange={setTab} ink={false}>
          <TabsList variant="segmented">
            <TabsTrigger data-settings-hit="memory-catalog" value="memories">
              Memories
            </TabsTrigger>
            <TabsTrigger value="preferences">Preferences</TabsTrigger>
          </TabsList>

          <TabsContent className="flex flex-col gap-7" value="memories">
            <MemoryToolbar
              busy={busy}
              category={state.category}
              hasMore={hasMore}
              linkedRecordsCount={linkedRecordsCount}
              onAddMemory={() => openEditor({ kind: 'edit' })}
              onCategoryChange={setCategory}
              onQueryChange={setQuery}
              onScopeChange={setScope}
              onTogglePinnedOnly={togglePinnedOnly}
              onVerifyDrift={() => void verifyVisibleDrift()}
              pageCurrent={pageCurrent}
              pinnedOnly={state.pinnedOnly}
              query={state.query}
              refreshButton={refreshButton}
              scope={state.scope}
              totalMemories={totalMemories}
              verifyingDrift={state.verifyingDrift}
            />

            {pageCurrent && state.checkSummary ? (
              <SettingsAlert role="status" variant="info">
                {state.checkSummary}
              </SettingsAlert>
            ) : null}
            {!pageCurrent ? (
              state.error ? null : (
                <SettingsRowsSkeleton label="Refreshing memories" rows={3} />
              )
            ) : totalMemories === 0 && state.scope === 'all' ? (
              <SettingsSectionCard aria-label="Empty memories" padded={false}>
                <Empty className="rounded-xl border-0 bg-transparent py-12" ink={false}>
                  <EmptyHeader>
                    <EmptyTitle>No memories yet</EmptyTitle>
                    <EmptyDescription>
                      Save preferences, conventions, or project notes so Mico can recall them in
                      future conversations.
                    </EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <Button
                      disabled={busy}
                      ink={true}
                      onClick={() => openEditor({ kind: 'edit' })}
                      size="sm"
                      type="button"
                    >
                      <Plus aria-hidden="true" />
                      Add memory
                    </Button>
                  </EmptyContent>
                </Empty>
              </SettingsSectionCard>
            ) : (
              (['user', 'project'] as const).map((group) => {
                if (
                  (state.scope !== 'all' && group !== state.scope) ||
                  (!project && group === 'project')
                ) {
                  return null
                }

                const items = state.records.filter((item) => item.scope === group)
                const totalInScope =
                  group === 'user' ? state.scopeCounts.user : state.scopeCounts.project

                return (
                  <SettingsSectionCard
                    contentClassName="divide-y divide-border-hairline overflow-hidden rounded-xl"
                    description={
                      group === 'user'
                        ? 'Shared across workspaces.'
                        : `Available in ${project?.name}.`
                    }
                    key={group}
                    padded={false}
                    title={group === 'user' ? 'User memories' : 'Project memories'}
                  >
                    {items.length === 0 ? (
                      <Empty className="rounded-none border-0 bg-transparent py-10" ink={false}>
                        <EmptyHeader>
                          <EmptyTitle>
                            {totalInScope > 0
                              ? 'No matching memories'
                              : group === 'user'
                                ? 'No user memories yet'
                                : 'No project memories yet'}
                          </EmptyTitle>
                          <EmptyDescription>
                            {totalInScope > 0
                              ? 'Try adjusting your search or filter selections.'
                              : group === 'user'
                                ? 'Save preferences or feedback to reuse across workspaces.'
                                : `Store notes and conventions specific to ${project?.name}.`}
                          </EmptyDescription>
                        </EmptyHeader>
                      </Empty>
                    ) : (
                      items.map((item) => (
                        <MemoryRecordCard
                          busy={busy}
                          item={item}
                          key={`${item.scope}:${item.key}`}
                          onEdit={(target) => openEditor({ kind: 'edit', item: target })}
                          onForget={(target) => openEditor({ kind: 'forget', item: target })}
                          onHistory={(target) => openEditor({ kind: 'history', item: target })}
                        />
                      ))
                    )}
                  </SettingsSectionCard>
                )
              })
            )}

            {hasMore ? (
              <div className="flex justify-center">
                <Button
                  disabled={busy || state.verifyingDrift}
                  ink={false}
                  onClick={() => void loadMore()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {busy ? <Spinner /> : null}
                  Show more
                </Button>
              </div>
            ) : null}
          </TabsContent>

          <TabsContent className="flex flex-col gap-7" value="preferences">
            <MemorySettingsControls
              busy={busy}
              onConfigure={configure}
              onPromptChange={setPrompt}
              onTaskPhaseChange={setTaskPhase}
              onTestRecall={() =>
                void mutate({
                  action: 'preview',
                  query: state.prompt,
                  taskPhase: state.taskPhase
                })
              }
              preview={state.preview}
              prompt={state.prompt}
              settings={state.settings}
              taskPhase={state.taskPhase}
            />
          </TabsContent>
        </Tabs>
      </div>

      {state.editor?.kind === 'edit' ? (
        <MemoryEditor
          busy={busy}
          error={state.error}
          item={state.editor.item}
          onCancel={closeEditor}
          onSave={(request) => void mutate(request)}
          projectId={projectId}
          workspaceName={project?.name}
        />
      ) : null}

      {state.editor?.kind === 'history' ? (
        <MemoryHistoryDialog
          item={state.editor.item}
          onClose={closeEditor}
          onRolledBack={(_record, nextSettings) => onRolledBack(nextSettings)}
          projectId={projectId}
        />
      ) : null}

      {state.editor?.kind === 'forget' ? (
        <AlertDialog
          onOpenChange={(open) => {
            if (!open && !busy) closeEditor()
          }}
          open
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Forget this {state.editor.item.scope} memory?</AlertDialogTitle>
              <AlertDialogDescription className="wrap-anywhere">
                {state.editor.item.summary} This removes the saved note. Previous conversations keep
                their history.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {state.error ? <SettingsAlert>{state.error}</SettingsAlert> : null}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy} ink={false}>
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                disabled={busy}
                ink={false}
                onClick={(event) => {
                  event.preventDefault()
                  if (state.editor?.kind !== 'forget') return
                  void mutate({
                    action: 'forget',
                    scope: state.editor.item.scope,
                    key: state.editor.item.key,
                    expectedRevision: state.editor.item.revision
                  })
                }}
                variant="destructive"
              >
                Forget memory
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </TooltipProvider>
  )
}

export { MemorySettings }

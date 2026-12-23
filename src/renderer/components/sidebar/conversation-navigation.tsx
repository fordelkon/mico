import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconTooltipButton,
  Separator,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  Spinner
} from '@mico/ui'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import type { Conversation } from '@renderer/types/chat'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { ChevronRight, FolderOpen, Plus } from 'lucide-react'
import * as React from 'react'
import { ApprovalIndicator, ConversationRow } from './conversation-row'

type ConversationGroup = {
  id: string
  name: string
  path: string | null
  isDefault: boolean
  /** The registered project backing the group; synthesized unavailable groups have none. */
  project: WorkspaceProject | null
  conversations: Conversation[]
}

type ConversationNavigationProps = {
  awaitingApprovalIds?: ReadonlySet<string>
  // Compaction lives in the chat area; the sidebar only receives which
  // conversations have a pending summary so deletion can stay protected.
  compactingConversationIds?: ReadonlySet<string>
  groups: ConversationGroup[]
  recent: Conversation[]
  activeConversationId: string | null
  respondingConversationIds: ReadonlySet<string>
  commandKeyPressed: boolean
  isGroupOpen: (group: ConversationGroup) => boolean
  onToggleGroup: (group: ConversationGroup) => void
  shortcutIndexes: ReadonlyMap<string, number>
  onDeleteConversation: (id: string) => Promise<void>
  onRenameConversation: (id: string, title: string) => Promise<void>
  onSelectConversation: (id: string, options?: { focusComposer?: boolean }) => void
  onSelectProject: (project: WorkspaceProject) => void
}

function latestActivity(conversations: Conversation[]): number {
  return conversations.reduce(
    (latest, { lastActivityAt }) => Math.max(latest, lastActivityAt ?? 0),
    0
  )
}

type GroupedSidebarConversations = {
  groups: ConversationGroup[]
  recent: Conversation[]
}

function groupSidebarConversations(
  conversations: Conversation[],
  projects: WorkspaceProject[]
): GroupedSidebarConversations {
  const byProject = new Map<string, ConversationGroup>(
    projects.map((project) => [
      project.id,
      {
        id: project.id,
        name: project.name,
        path: project.rootPath,
        isDefault: project.isDefault,
        project,
        conversations: []
      }
    ])
  )
  const recent: Conversation[] = []
  const sorted = [...conversations].sort(
    (a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)
  )
  for (const conversation of sorted) {
    if (!conversation.projectId) {
      recent.push(conversation)
      continue
    }
    let group = byProject.get(conversation.projectId)
    if (!group) {
      const name = conversation.cwd?.split(/[\\/]/).filter(Boolean).at(-1) ?? conversation.projectId
      group = {
        id: conversation.projectId,
        name: `Unavailable workspace: ${name}`,
        path: conversation.cwd ?? null,
        isDefault: false,
        project: null,
        conversations: []
      }
      byProject.set(group.id, group)
    }
    group.conversations.push(conversation)
  }
  return {
    groups: [...byProject.values()].sort(
      (a, b) => latestActivity(b.conversations) - latestActivity(a.conversations)
    ),
    recent
  }
}

type ConversationListProps = {
  awaitingApprovalIds?: ReadonlySet<string>
  compactingConversationIds?: ReadonlySet<string>
  conversations: Conversation[]
  activeConversationId: string | null
  respondingConversationIds: ReadonlySet<string>
  commandKeyPressed: boolean
  onDeleteConversation: (id: string) => Promise<void>
  onRenameConversation: (id: string, title: string) => Promise<void>
  onRequestDelete: (conversation: Conversation, confirm: () => void) => void
  onSelectConversation: (id: string, options?: { focusComposer?: boolean }) => void
  shortcutIndexes: ReadonlyMap<string, number>
}

function ConversationList({
  awaitingApprovalIds,
  compactingConversationIds,
  conversations,
  activeConversationId,
  respondingConversationIds,
  commandKeyPressed,
  onDeleteConversation,
  onRenameConversation,
  onRequestDelete,
  onSelectConversation,
  shortcutIndexes
}: ConversationListProps): React.JSX.Element {
  const highlight = useGlidingHighlight<HTMLLIElement>()
  return (
    <SidebarMenu className="relative" {...highlight.containerProps}>
      <span
        {...highlight.highlightProps}
        className={`${highlight.highlightProps.className} app-sidebar__gliding-highlight inset-x-1.5 rounded-lg bg-sidebar-row-hover`}
      />
      {conversations.map((conversation) => (
        <ConversationRow
          key={conversation.id}
          conversation={conversation}
          awaitingApproval={awaitingApprovalIds?.has(conversation.id)}
          isCompacting={compactingConversationIds?.has(conversation.id) ?? false}
          isResponding={respondingConversationIds.has(conversation.id)}
          shortcutNumber={commandKeyPressed ? shortcutIndexes.get(conversation.id) : undefined}
          selected={conversation.id === activeConversationId}
          onDeleteConversation={onDeleteConversation}
          onRenameConversation={onRenameConversation}
          onRequestDelete={onRequestDelete}
          onSelectConversation={onSelectConversation}
          glidingHighlightItemProps={highlight.getItemProps(conversation.id)}
        />
      ))}
    </SidebarMenu>
  )
}

function ProjectConversations({
  group,
  open,
  onToggle,
  onSelectProject,
  ...listProps
}: Omit<ConversationListProps, 'conversations'> & {
  group: ConversationGroup
  open: boolean
  onToggle: () => void
  onSelectProject: (project: WorkspaceProject) => void
}): React.JSX.Element {
  const responding = group.conversations.some(({ id }) =>
    listProps.respondingConversationIds.has(id)
  )
  const awaitingApproval = group.conversations.some(({ id }) =>
    listProps.awaitingApprovalIds?.has(id)
  )
  const hasCollapsedStatus = !open && (awaitingApproval || responding)
  const project = group.project

  return (
    <Collapsible
      asChild
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen !== open) onToggle()
      }}
    >
      <section aria-label={group.name}>
        <SidebarMenu>
          <SidebarMenuItem className="project-group__header mx-1.5 my-px">
            <div className="project-group__bar flex items-center rounded-lg">
              <CollapsibleTrigger asChild>
                <SidebarMenuButton
                  aria-label={`Toggle ${group.name} conversations`}
                  className="h-8.5 w-7 shrink-0 justify-center rounded-l-lg rounded-r-none px-1.5 text-[13px] font-normal text-text-secondary transition-[background-color,color,transform] duration-150 ease-out hover:bg-transparent hover:text-text-primary active:scale-[0.96] active:bg-transparent motion-reduce:transition-none motion-reduce:active:scale-100"
                >
                  <ChevronRight
                    aria-hidden="true"
                    className={
                      open
                        ? 'size-3.5 rotate-90 transition-transform duration-200 ease-ll-out motion-reduce:transition-none'
                        : 'size-3.5 transition-transform duration-200 ease-ll-out motion-reduce:transition-none'
                    }
                  />
                </SidebarMenuButton>
              </CollapsibleTrigger>
              <SidebarMenuButton
                aria-label={group.name}
                className="project-group__main h-8.5 min-w-0 flex-1 rounded-l-none rounded-r-lg px-2 text-[13px] font-medium text-text-primary transition-[background-color,color,transform] duration-150 ease-out hover:bg-transparent active:scale-[0.99] active:bg-transparent motion-reduce:transition-none motion-reduce:active:scale-100"
                data-has-status={hasCollapsedStatus || undefined}
                onClick={() => {
                  if (project) onSelectProject(project)
                  else onToggle()
                }}
                title={!open && awaitingApproval ? 'Approval needed' : (group.path ?? group.name)}
              >
                <FolderOpen aria-hidden="true" className="size-3.5 shrink-0 text-text-tertiary" />
                <span className="min-w-0 flex-1 truncate">{group.name}</span>
                {!open && awaitingApproval ? (
                  <ApprovalIndicator name={group.name} />
                ) : !open && responding ? (
                  <Spinner
                    aria-label={`Generating response in ${group.name}`}
                    className="size-3.5 shrink-0 text-text-tertiary"
                  />
                ) : (
                  <Badge
                    className="project-group__count h-4 min-w-5 px-1 text-[11px] font-normal text-text-tertiary tabular-nums hover:bg-transparent"
                    ink={false}
                    size="sm"
                    variant="ghost"
                  >
                    {group.conversations.length}
                  </Badge>
                )}
              </SidebarMenuButton>
              {project && (
                <div className="project-group__new-chat">
                  <IconTooltipButton
                    className="text-text-tertiary transition-[background-color,color,transform] duration-150 ease-out hover:bg-sidebar-row-action hover:text-text-primary active:scale-[0.95] motion-reduce:transition-none motion-reduce:active:scale-100"
                    icon={<Plus aria-hidden="true" />}
                    ink={false}
                    label={`New chat in ${group.name}`}
                    onClick={() => onSelectProject(project)}
                    size="icon-xs"
                    tooltip={`New chat in ${group.name}`}
                  />
                </div>
              )}
            </div>
          </SidebarMenuItem>
        </SidebarMenu>
        <CollapsibleContent className="ml-[19.5px] border-l border-border-hairline pl-1">
          {group.conversations.length ? (
            <ConversationList {...listProps} conversations={group.conversations} />
          ) : (
            <Empty
              ink={false}
              className="items-start gap-0.5 rounded-none border-0 px-2.5 py-2 text-left"
            >
              <EmptyDescription className="text-[11px] leading-snug text-text-tertiary">
                No chats in this project
              </EmptyDescription>
            </Empty>
          )}
        </CollapsibleContent>
      </section>
    </Collapsible>
  )
}

function ConversationNavigation({
  groups,
  recent,
  isGroupOpen,
  onToggleGroup,
  onSelectProject,
  ...listProps
}: ConversationNavigationProps): React.JSX.Element {
  const [pendingDelete, setPendingDelete] = React.useState<{
    conversation: Conversation
    confirm: () => void
  } | null>(null)

  const handleRequestDelete = React.useCallback(
    (conversation: Conversation, confirm: () => void): void => {
      setPendingDelete({ conversation, confirm })
    },
    []
  )

  return (
    <>
      {groups.length > 0 && (
        <SidebarGroupLabel className="px-4 text-[10.5px] font-semibold tracking-eyebrow text-text-tertiary/85 uppercase">
          Projects
        </SidebarGroupLabel>
      )}
      {groups.map((group) => (
        <ProjectConversations
          key={group.id}
          {...listProps}
          group={group}
          onRequestDelete={handleRequestDelete}
          onSelectProject={onSelectProject}
          onToggle={() => onToggleGroup(group)}
          open={isGroupOpen(group)}
        />
      ))}
      {recent.length > 0 && (
        <>
          {groups.length > 0 && (
            <div className="px-3 py-2">
              <Separator className="bg-border-hairline" ink={false} variant="hairline" />
            </div>
          )}
          <SidebarGroupLabel className="px-4 text-[10.5px] font-semibold tracking-eyebrow text-text-tertiary/85 uppercase">
            Recent chats
          </SidebarGroupLabel>
          <ConversationList
            {...listProps}
            conversations={recent}
            onRequestDelete={handleRequestDelete}
          />
        </>
      )}
      {!groups.length && !recent.length && (
        <Empty
          ink={false}
          className="mx-1.5 my-2 gap-1.5 rounded-lg border border-dashed border-border-subtle px-3 py-5 text-center"
        >
          <EmptyHeader className="gap-1">
            <EmptyTitle className="font-serif text-[13px] font-medium text-text-secondary">
              No conversations yet
            </EmptyTitle>
            <EmptyDescription className="text-[11px] leading-relaxed text-text-tertiary">
              Start a new chat to begin a fresh page.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete conversation?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently deletes &ldquo;{pendingDelete?.conversation.title}&rdquo; and its
              messages.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                const target = pendingDelete
                setPendingDelete(null)
                target?.confirm()
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export { type ConversationGroup, ConversationNavigation, groupSidebarConversations }

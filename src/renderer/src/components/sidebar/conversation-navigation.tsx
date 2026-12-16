import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  Spinner
} from '@mico/ui'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import type { Conversation } from '@renderer/types/chat'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { ChevronRight, FolderOpen } from 'lucide-react'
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
        className={`${highlight.highlightProps.className} inset-x-1.5 rounded-lg bg-sidebar-row-hover`}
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
  const contentId = React.useId()
  const responding = group.conversations.some(({ id }) =>
    listProps.respondingConversationIds.has(id)
  )
  const awaitingApproval = group.conversations.some(({ id }) =>
    listProps.awaitingApprovalIds?.has(id)
  )
  const project = group.project

  return (
    <section aria-label={group.name}>
      <SidebarMenu>
        <SidebarMenuItem className="mx-1.5 my-px">
          <div className="flex items-center">
            <SidebarMenuButton
              aria-label={`Toggle ${group.name} conversations`}
              aria-controls={contentId}
              aria-expanded={open}
              className="h-[34px] w-8 shrink-0 rounded-r-none px-2 text-[13px] font-normal text-text-secondary"
              onClick={onToggle}
            >
              <ChevronRight
                aria-hidden="true"
                className={open ? 'size-3.5 rotate-90' : 'size-3.5'}
              />
            </SidebarMenuButton>
            <SidebarMenuButton
              aria-label={group.name}
              className="h-[34px] min-w-0 flex-1 rounded-l-none px-[10px] text-[13px] font-medium text-text-primary"
              onClick={() => {
                if (project) onSelectProject(project)
                else onToggle()
              }}
              title={!open && awaitingApproval ? 'Approval needed' : (group.path ?? group.name)}
            >
              <FolderOpen aria-hidden="true" className="size-3.5" />
              <span className="min-w-0 flex-1 truncate">{group.name}</span>
              {!open && awaitingApproval ? (
                <ApprovalIndicator name={group.name} />
              ) : !open && responding ? (
                <Spinner
                  aria-label={`Generating response in ${group.name}`}
                  className="size-3.5 shrink-0 text-text-tertiary"
                />
              ) : (
                <span className="text-[11px] text-text-tertiary">{group.conversations.length}</span>
              )}
            </SidebarMenuButton>
          </div>
        </SidebarMenuItem>
      </SidebarMenu>
      <div id={contentId} hidden={!open} className="ml-3 mr-1">
        {group.conversations.length ? (
          <ConversationList {...listProps} conversations={group.conversations} />
        ) : (
          <p className="px-3 py-2 text-[11px] text-text-tertiary">No conversations yet.</p>
        )}
      </div>
    </section>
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
        <SidebarGroupLabel className="px-3 text-[11px] font-medium tracking-wide text-text-tertiary">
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
          <SidebarGroupLabel className="mt-3 px-3 text-[11px] font-medium tracking-wide text-text-tertiary">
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
        <p className="px-3 py-3 text-[11px] text-text-tertiary">
          No conversations yet. Start a new chat.
        </p>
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

export { ConversationNavigation, groupSidebarConversations, type ConversationGroup }

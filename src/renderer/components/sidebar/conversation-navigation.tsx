import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  IconTooltipButton,
  Separator,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
  Spinner
} from '@mico/ui'
import { useGlidingHighlight } from '@renderer/hooks/use-gliding-highlight'
import type { Conversation } from '@renderer/types/chat'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { ChevronRight, Plus } from 'lucide-react'
import * as React from 'react'
import {
  ApprovalIndicator,
  ConversationRow,
  DeleteChatDialog,
  formatCompactRelativeTime
} from './conversation-row'

const DEFAULT_VISIBLE_CONVERSATIONS = 8
const LOADING_SKELETON_ROWS = 5
const RELATIVE_TIME_REFRESH_MS = 60_000

function getVisibleConversations(
  conversations: Conversation[],
  activeConversationId: string | null,
  expanded: boolean
): Conversation[] {
  if (expanded || conversations.length <= DEFAULT_VISIBLE_CONVERSATIONS) {
    return conversations
  }
  const capped = conversations.slice(0, DEFAULT_VISIBLE_CONVERSATIONS)
  if (!activeConversationId || capped.some(({ id }) => id === activeConversationId)) {
    return capped
  }
  const active = conversations.find(({ id }) => id === activeConversationId)
  if (!active) return capped
  return [...conversations.slice(0, DEFAULT_VISIBLE_CONVERSATIONS - 1), active]
}

type ConversationGroup = {
  id: string
  name: string
  path: string | null
  isDefault: boolean
  /** The registered project backing the group; synthesized unavailable groups have none. */
  project: WorkspaceProject | null
  conversations: Conversation[]
}

type ConversationDeletion = { pending: true; error?: never } | { pending: false; error: string }

type ConversationNavigationProps = {
  deletions: ReadonlyMap<string, ConversationDeletion>
  awaitingApprovalIds?: ReadonlySet<string>
  // Compaction lives in the chat area; the sidebar only receives which
  // conversations have a pending summary so deletion can stay protected.
  compactingConversationIds?: ReadonlySet<string>
  groups: ConversationGroup[]
  isLoading?: boolean
  recent: Conversation[]
  activeConversationId: string | null
  respondingConversationIds: ReadonlySet<string>
  commandKeyPressed: boolean
  expandedListIds?: ReadonlySet<string>
  isGroupOpen: (group: ConversationGroup) => boolean
  onToggleExpandedList?: (listId: string) => void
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
  listId: string
  deletions: ReadonlyMap<string, ConversationDeletion>
  awaitingApprovalIds?: ReadonlySet<string>
  compactingConversationIds?: ReadonlySet<string>
  conversations: Conversation[]
  activeConversationId: string | null
  respondingConversationIds: ReadonlySet<string>
  commandKeyPressed: boolean
  expanded?: boolean
  now: number
  onToggleExpanded?: (listId: string) => void
  onRenameConversation: (id: string, title: string) => Promise<void>
  onRequestDelete: (conversation: Conversation) => void
  onSelectConversation: (id: string, options?: { focusComposer?: boolean }) => void
  shortcutIndexes: ReadonlyMap<string, number>
}

function ConversationList({
  listId,
  awaitingApprovalIds,
  compactingConversationIds,
  conversations,
  activeConversationId,
  respondingConversationIds,
  commandKeyPressed,
  expanded: controlledExpanded,
  now,
  onToggleExpanded,
  deletions,
  onRenameConversation,
  onRequestDelete,
  onSelectConversation,
  shortcutIndexes
}: ConversationListProps): React.JSX.Element {
  const [uncontrolledExpanded, setUncontrolledExpanded] = React.useState(false)
  const expanded = controlledExpanded ?? uncontrolledExpanded
  const toggleExpanded = React.useCallback((): void => {
    if (onToggleExpanded) onToggleExpanded(listId)
    else setUncontrolledExpanded((current) => !current)
  }, [listId, onToggleExpanded])
  const highlight = useGlidingHighlight<HTMLLIElement>()
  const visibleConversations = React.useMemo(
    () => getVisibleConversations(conversations, activeConversationId, expanded),
    [activeConversationId, conversations, expanded]
  )
  const hasOverflow = conversations.length > DEFAULT_VISIBLE_CONVERSATIONS
  const hiddenCount = conversations.length - visibleConversations.length

  return (
    <SidebarMenu className="relative" {...highlight.containerProps}>
      <span
        {...highlight.highlightProps}
        className={`${highlight.highlightProps.className} inset-x-1.5 rounded-lg bg-sidebar-row-hover`}
      />
      {visibleConversations.map((conversation) => (
        <ConversationRow
          key={conversation.id}
          conversation={conversation}
          awaitingApproval={awaitingApprovalIds?.has(conversation.id)}
          isCompacting={compactingConversationIds?.has(conversation.id) ?? false}
          isResponding={respondingConversationIds.has(conversation.id)}
          relativeTime={formatCompactRelativeTime(conversation.lastActivityAt, now)}
          shortcutNumber={commandKeyPressed ? shortcutIndexes.get(conversation.id) : undefined}
          selected={conversation.id === activeConversationId}
          deleting={deletions.get(conversation.id)?.pending}
          deleteError={deletions.get(conversation.id)?.error}
          onRenameConversation={onRenameConversation}
          onRequestDelete={onRequestDelete}
          onSelectConversation={onSelectConversation}
          glidingHighlightItemProps={highlight.getItemProps(conversation.id)}
        />
      ))}
      {hasOverflow && (
        <SidebarMenuItem className="relative z-10 mx-1.5 my-px">
          <SidebarMenuButton
            className="h-7 rounded-lg px-2.5 text-xs font-normal text-text-tertiary tabular-nums transition-[background-color,color] duration-150 ease-out hover:bg-sidebar-row-hover hover:text-text-primary focus-visible:ring-2 focus-visible:ring-sidebar-ring/75 motion-reduce:transition-none"
            onClick={toggleExpanded}
          >
            <span>{expanded ? 'Show less' : `Show more (${hiddenCount})`}</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      )}
    </SidebarMenu>
  )
}

const ProjectConversations = React.memo(function ProjectConversations({
  group,
  open,
  onToggle,
  onSelectProject,
  ...listProps
}: Omit<ConversationListProps, 'conversations' | 'listId'> & {
  group: ConversationGroup
  open: boolean
  onToggle: (group: ConversationGroup) => void
  onSelectProject: (project: WorkspaceProject) => void
}): React.JSX.Element {
  const responding = group.conversations.some(({ id }) =>
    listProps.respondingConversationIds.has(id)
  )
  const awaitingApproval = group.conversations.some(({ id }) =>
    listProps.awaitingApprovalIds?.has(id)
  )
  const project = group.project

  return (
    <Collapsible
      asChild
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen !== open) onToggle(group)
      }}
    >
      <section aria-label={group.name}>
        <SidebarMenu>
          <SidebarMenuItem className="project-group__header mx-1.5 my-px">
            <div className="project-group__bar flex items-center rounded-lg">
              <CollapsibleTrigger asChild>
                <SidebarMenuButton
                  aria-label={`Toggle ${group.name} conversations`}
                  className="project-group__main h-8.5 min-w-0 flex-1 gap-1.5 rounded-lg px-2 text-[13px] font-medium text-text-primary transition-[background-color,color,transform] duration-150 ease-out hover:bg-transparent active:scale-[0.99] active:bg-transparent focus-visible:ring-2 focus-visible:ring-sidebar-ring/75 motion-reduce:transition-none motion-reduce:active:scale-100 [&>svg]:size-3.5"
                  title={!open && awaitingApproval ? 'Approval needed' : (group.path ?? group.name)}
                >
                  <ChevronRight
                    aria-hidden="true"
                    className={
                      open
                        ? 'size-3.5 shrink-0 rotate-90 text-text-tertiary transition-transform duration-200 ease-ll-out motion-reduce:transition-none'
                        : 'size-3.5 shrink-0 text-text-tertiary transition-transform duration-200 ease-ll-out motion-reduce:transition-none'
                    }
                  />
                  <span className="min-w-0 flex-1 truncate">{group.name}</span>
                  {!open && awaitingApproval ? (
                    <ApprovalIndicator name={group.name} />
                  ) : !open && responding ? (
                    <Spinner
                      aria-label={`Generating response in ${group.name}`}
                      className="size-3.5 shrink-0 text-text-tertiary"
                    />
                  ) : null}
                </SidebarMenuButton>
              </CollapsibleTrigger>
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
        <CollapsibleContent className="ml-[20px] border-l border-border-hairline pl-1.5">
          {group.conversations.length ? (
            <ConversationList
              {...listProps}
              conversations={group.conversations}
              listId={group.id}
            />
          ) : (
            <p className="px-2.5 py-2 text-[11px] leading-snug text-text-tertiary">
              No chats in this workspace
            </p>
          )}
        </CollapsibleContent>
      </section>
    </Collapsible>
  )
})

function ConversationNavigation({
  expandedListIds,
  groups,
  isLoading = false,
  onDeleteConversation,
  recent,
  isGroupOpen,
  onToggleExpandedList,
  onToggleGroup,
  onSelectProject,
  ...listProps
}: ConversationNavigationProps): React.JSX.Element {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), RELATIVE_TIME_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [])
  const [pendingDelete, setPendingDelete] = React.useState<Conversation | null>(null)

  return (
    <>
      {groups.length > 0 && (
        <SidebarGroupLabel className="px-4 text-xs font-medium text-text-tertiary">
          Workspaces
        </SidebarGroupLabel>
      )}
      {groups.map((group) => (
        <ProjectConversations
          key={group.id}
          {...listProps}
          expanded={expandedListIds?.has(group.id)}
          group={group}
          now={now}
          onRequestDelete={setPendingDelete}
          onSelectProject={onSelectProject}
          onToggle={onToggleGroup}
          onToggleExpanded={onToggleExpandedList}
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
          <SidebarGroupLabel className="px-4 text-xs font-medium text-text-tertiary">
            Recent chats
          </SidebarGroupLabel>
          <ConversationList
            {...listProps}
            conversations={recent}
            expanded={expandedListIds?.has('recent')}
            listId="recent"
            now={now}
            onRequestDelete={setPendingDelete}
            onToggleExpanded={onToggleExpandedList}
          />
        </>
      )}
      {!groups.length && !recent.length && isLoading && (
        <SidebarMenu aria-busy="true" aria-label="Loading chats">
          {Array.from({ length: LOADING_SKELETON_ROWS }, (_, index) => (
            <SidebarMenuItem key={index} className="mx-1.5 my-px">
              <SidebarMenuSkeleton className="h-8.5 px-2.5" />
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      )}
      {!groups.length && !recent.length && !isLoading && (
        <p className="px-4 py-6 text-xs text-text-tertiary">No chats yet</p>
      )}
      <DeleteChatDialog
        chatTitle={pendingDelete?.title}
        onConfirm={() => {
          const target = pendingDelete
          setPendingDelete(null)
          if (target) void onDeleteConversation(target.id)
        }}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null)
        }}
        open={pendingDelete !== null}
      />
    </>
  )
}

export {
  type ConversationDeletion,
  type ConversationGroup,
  ConversationNavigation,
  getVisibleConversations,
  groupSidebarConversations
}

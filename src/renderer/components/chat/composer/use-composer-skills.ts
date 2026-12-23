import {
  type ChatSkillInvocationPart,
  ChatSkillInvocationPartSchema,
  type SkillCatalog,
  type SkillSource
} from '@mico/coding-agent/contracts'
import * as React from 'react'
import { usePreferences } from '@renderer/hooks/use-preferences'
import type { PromptTemplate } from '@shared/ipc/schemas/workspace-settings'
import { visiblePrompts } from './prompt-template'
import { localCommands } from './composer-commands'

type CatalogState = {
  projectId: string | undefined
  revision: number
  status: 'loading' | 'ready' | 'error'
  catalog?: SkillCatalog
  error?: string
}

type ComposerCommandItem = {
  kind: 'command'
  prompt?: PromptTemplate
  id: string
  name: string
  token: string
  label: string
  description: string
}

type ComposerSkillItem = {
  kind: 'skill'
  id: string
  name: string
  description: string
  source: SkillSource
  favorite?: boolean
}

type ComposerMenuItem = ComposerCommandItem | ComposerSkillItem

type ComposerCompletion = {
  text: string
  /** Caret after completing: right behind the token and its separating space. */
  caret: number
  /** Start of the draft range the completion transaction replaces. */
  replacedStart: number
  /** End of the draft range the completion transaction replaces. */
  replacedEnd: number
}

const EMPTY_MATCHES: readonly ComposerMenuItem[] = []
const EMPTY_DIAGNOSTICS: readonly SkillCatalog['diagnostics'][number][] = []

/** Everything after the leading invocation token; empty when there is none. */
function commandArguments(draft: string): string {
  return /^\$[^\s]*(?:\s([\s\S]*))?$/.exec(draft)?.[1] ?? ''
}

/**
 * How the menu was opened: a leading `/` query offers the built-in commands, a
 * leading `$` query offers skills only, and `null` means the menu is closed.
 */
type ComposerQueryMode = 'slash' | 'dollar' | null

function useComposerSkills(
  projectId: string | null | undefined,
  draft: string,
  {
    offerCompactCommand,
    contextOnly,
    caret
  }: {
    offerCompactCommand: boolean
    contextOnly: boolean
    caret: number
  }
) {
  const requestedProjectId = projectId ?? undefined
  const { value: workspace } = usePreferences('workspace')
  const { value: skillSettings } = usePreferences('skills')
  const favoriteSet = React.useMemo(
    () => new Set(skillSettings?.favorites ?? []),
    [skillSettings?.favorites]
  )
  const prompts = React.useMemo(
    () => visiblePrompts(workspace?.prompts ?? [], requestedProjectId),
    [workspace, requestedProjectId]
  )
  const [state, setState] = React.useState<CatalogState>({
    projectId: requestedProjectId,
    revision: 0,
    status: 'loading'
  })
  const [revision, setRevision] = React.useState(0)
  const [dismissedDraft, setDismissedDraft] = React.useState<string | null>(null)
  const [selection, setSelection] = React.useState({ draft: '', index: 0 })
  const draftRef = React.useRef(draft)
  React.useLayoutEffect(() => {
    draftRef.current = draft
  }, [draft])

  React.useEffect(() => {
    let isCurrent = true
    if (!requestedProjectId) return
    void (async () => {
      try {
        const catalog = await window.api.chat.getSkillCatalog({ projectId: requestedProjectId })
        if (isCurrent)
          setState({ projectId: requestedProjectId, revision, status: 'ready', catalog })
      } catch (cause) {
        if (!isCurrent) return
        const detail = cause instanceof Error ? ` ${cause.message}` : ''
        setState({
          projectId: requestedProjectId,
          revision,
          status: 'error',
          error: `Could not load skills.${detail} Retry to choose a skill. Your draft is kept.`
        })
      }
    })()
    return () => {
      isCurrent = false
    }
  }, [requestedProjectId, revision])

  const status = !requestedProjectId
    ? 'ready'
    : state.projectId === requestedProjectId && state.revision === revision
      ? state.status
      : 'loading'
  const catalog = requestedProjectId && status === 'ready' ? state.catalog : undefined
  // Only the leading token can be an invocation. Slash commands allow leading
  // whitespace (matching readLocalCommand); `$` skills must start at offset
  // zero. A leading `/skill:` prefix is plain text and never opens a menu.
  const slashMatch = /^(\s*)(\/[^\s]*)/.exec(draft)
  const slashQuery =
    slashMatch && !slashMatch[2].startsWith('/skill:') ? slashMatch[2].slice(1) : undefined
  const dollarMatch = slashQuery === undefined ? /^(\$[^\s]*)/.exec(draft) : null
  const dollarQuery = dollarMatch ? dollarMatch[1].slice(1) : undefined
  const queryMode: ComposerQueryMode =
    slashQuery !== undefined ? 'slash' : dollarQuery !== undefined ? 'dollar' : null
  const query = slashQuery ?? dollarQuery ?? ''
  const tokenStart = slashQuery !== undefined && slashMatch ? slashMatch[1].length : 0
  const tokenEnd =
    slashQuery !== undefined && slashMatch
      ? tokenStart + slashMatch[2].length
      : dollarMatch
        ? dollarMatch[1].length
        : 0
  const isOpen =
    queryMode !== null && caret >= tokenStart && caret <= tokenEnd && dismissedDraft !== draft

  const invocableSkills = React.useMemo(
    () => (catalog?.skills ?? []).filter((skill) => skill.userInvocable),
    [catalog]
  )
  const knownSkillNames = React.useMemo(
    () => new Set(invocableSkills.map(({ name }) => name)),
    [invocableSkills]
  )
  // Built-in commands are independent of the skill catalog: they stay available
  // while skills load, fail, or need a workspace, and only the slash menu
  // offers them — a `$` query selects skills alone.
  const matches = React.useMemo<readonly ComposerMenuItem[]>(() => {
    if (!queryMode) return EMPTY_MATCHES
    const normalizedQuery = query.toLocaleLowerCase()
    // Matching ignores case and ranks prefix matches first so "$comp" offers
    // "compact"-like names before loose substring hits.
    const matchesQuery = (name: string): boolean =>
      name.toLocaleLowerCase().includes(normalizedQuery)
    if (queryMode === 'slash') {
      const commands: ComposerCommandItem[] = localCommands.filter(
        ({ name }) =>
          (name === 'context' || (!contextOnly && offerCompactCommand)) && matchesQuery(name)
      )
      if (contextOnly) return commands
      for (const prompt of prompts) {
        if (!matchesQuery(prompt.name)) continue
        commands.push({
          kind: 'command',
          id: prompt.id,
          name: prompt.name,
          token: `/${prompt.name}`,
          label: prompt.projectId ? 'Workspace prompt' : 'Prompt',
          description: prompt.description || prompt.content,
          prompt
        })
      }
      return commands
    }
    const skillMatches = invocableSkills.filter((skill) => matchesQuery(skill.name))
    skillMatches.sort((left, right) => {
      const leftPrefix = left.name.toLocaleLowerCase().startsWith(normalizedQuery) ? 0 : 1
      const rightPrefix = right.name.toLocaleLowerCase().startsWith(normalizedQuery) ? 0 : 1
      if (leftPrefix !== rightPrefix) return leftPrefix - rightPrefix
      const leftFav = favoriteSet.has(left.id) ? 0 : 1
      const rightFav = favoriteSet.has(right.id) ? 0 : 1
      return leftFav - rightFav
    })
    return skillMatches.map(
      (skill): ComposerSkillItem => ({
        ...skill,
        kind: 'skill',
        favorite: favoriteSet.has(skill.id)
      })
    )
  }, [contextOnly, favoriteSet, invocableSkills, offerCompactCommand, prompts, query, queryMode])

  const selectedIndex =
    selection.draft === draft ? Math.min(selection.index, Math.max(0, matches.length - 1)) : 0
  const diagnostics =
    queryMode === 'dollar' ? (catalog?.diagnostics ?? EMPTY_DIAGNOSTICS) : EMPTY_DIAGNOSTICS

  // Completing an entry rewrites only the leading token; the arguments after
  // it stay untouched. The trailing space separates the token from its
  // arguments, and the caret lands right after it.
  const applyCompletion = React.useCallback(
    (item: ComposerMenuItem, expanded?: string): ComposerCompletion => {
      // Skill entries always complete to `$name`; the slash menu offers commands
      // only, so no slash skill token exists.
      if (item.kind === 'command' && item.prompt) {
        const text = expanded ?? item.prompt.content
        return {
          text,
          caret: tokenStart + text.length,
          replacedStart: tokenStart,
          replacedEnd: tokenEnd
        }
      }
      const token = item.kind === 'command' ? item.token : `$${item.name}`
      const existingSuffix = draft.slice(tokenEnd)
      return {
        text: `${token}${existingSuffix[0] || ' '}`,
        caret: tokenStart + token.length + 1,
        replacedStart: tokenStart,
        replacedEnd: tokenEnd + (existingSuffix ? 1 : 0)
      }
    },
    [draft, tokenEnd, tokenStart]
  )

  const resolveInvocation = React.useCallback(
    (text = draft): ChatSkillInvocationPart['data'] | undefined => {
      // A leading `$name` invokes a skill only when the name exactly matches an
      // invocable one; once the catalog is ready, unknown names stay ordinary
      // text. Until then, a leading $name is ambiguous and requires a retry.
      // Inline references, a bare $, and any leading / token (including the
      // historic `/skill:` form) remain ordinary text.
      const dollarReference = /^\$([^\s]+)(?:\s([\s\S]*))?$/.exec(text)
      if (!dollarReference) return undefined
      if (status !== 'ready')
        throw new Error(
          'Skills are unavailable. Retry loading skills before sending this invocation.'
        )
      const skill = invocableSkills.find(({ name: candidate }) => candidate === dollarReference[1])
      if (!skill) return undefined
      const invocation = { skillId: skill.id, name: skill.name, arguments: commandArguments(text) }
      const validated = ChatSkillInvocationPartSchema.safeParse({
        type: 'data-skill-invocation',
        data: invocation
      })
      if (!validated.success)
        throw new Error('Skill arguments exceed the 64 KiB limit. Shorten them before sending.')
      return validated.data.data
    },
    [draft, invocableSkills, status]
  )

  const selectIndex = React.useCallback(
    (index: number): void => {
      setSelection({ draft, index })
    },
    [draft]
  )

  const moveSelection = React.useCallback(
    (direction: number): void => {
      if (matches.length)
        setSelection({
          draft,
          index: (selectedIndex + direction + matches.length) % matches.length
        })
    },
    [draft, matches.length, selectedIndex]
  )

  const dismiss = React.useCallback((): void => {
    setDismissedDraft(draftRef.current)
  }, [])

  const resetDismissal = React.useCallback((): void => {
    setDismissedDraft(null)
  }, [])

  const retry = React.useCallback((): void => {
    setRevision((current) => current + 1)
  }, [])

  return {
    isOpen,
    hasPrompts: prompts.length > 0,
    // The composer styles each open menu by its query mode; the catalog-driven
    // fields below stay invisible to the slash menu, which offers commands
    // alone and never depends on the skill catalog.
    queryMode,
    status: queryMode === 'dollar' ? status : 'ready',
    error: queryMode === 'dollar' && status === 'error' ? state.error : undefined,
    diagnostics,
    matches,
    // Exact invocable names for draft highlighting; empty while loading or on
    // error so unresolved words simply stay plain text.
    knownSkillNames,
    selectedIndex,
    applyCompletion,
    selectIndex,
    moveSelection,
    dismiss,
    resetDismissal,
    retry,
    resolveInvocation
  }
}

export { type ComposerMenuItem, type ComposerQueryMode, useComposerSkills }

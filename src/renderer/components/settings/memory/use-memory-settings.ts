import type { MemoryTaskPhase } from '@mico/protocol'
import { desktopApi } from '@renderer/api'
import {
  MAX_MEMORY_VERIFY_TARGETS,
  type MemoryDriftResult,
  type MemoryItem,
  type MemorySettings as MemoryPreferences,
  type MemoryPreviewItem,
  type ParsedMemoryRequest
} from '@shared/ipc/schemas/memory'
import * as React from 'react'

import { cleanIpcMessage } from '../ipc-error'
import {
  type CategoryFilter,
  DEFAULT_MEMORY_ERROR,
  type MemoryEditorState,
  PAGE_SIZE,
  type ScopeFilter
} from './memory-constants'

interface PageOwner {
  reloadTick: number
  request: Extract<ParsedMemoryRequest, { action: 'list' }>
}

interface PageState {
  owner: PageOwner
  signal: AbortSignal
  nextOffset: number | null
}

interface MemoryCatalogState {
  settings: MemoryPreferences | undefined
  records: MemoryItem[]
  scopeCounts: { user: number; project: number }
  preview: MemoryPreviewItem[] | undefined
  query: string
  debouncedQuery: string
  prompt: string
  taskPhase: MemoryTaskPhase
  scope: ScopeFilter
  category: CategoryFilter
  pinnedOnly: boolean
  editor: MemoryEditorState | undefined
  saving: boolean
  loadingMore: boolean
  verifyingDrift: boolean
  error: string | undefined
  notice: string | undefined
  checkSummary: string | undefined
  reloadTick: number
  page: PageState | undefined
}

type MemoryCatalogAction =
  | { type: 'setQuery'; value: string }
  | { type: 'setDebouncedQuery'; value: string }
  | { type: 'setScope'; value: ScopeFilter }
  | { type: 'setCategory'; value: CategoryFilter }
  | { type: 'togglePinnedOnly' }
  | { type: 'setPrompt'; value: string }
  | { type: 'setTaskPhase'; value: MemoryTaskPhase }
  | { type: 'openEditor'; editor: MemoryEditorState }
  | { type: 'closeEditor' }
  | { type: 'refresh' }
  | {
      type: 'firstPageSuccess'
      settings: MemoryPreferences
      records: MemoryItem[]
      scopeCounts: { user: number; project: number }
      page: PageState
    }
  | { type: 'firstPageError'; error: string }
  | { type: 'firstPageSettled' }
  | { type: 'loadMoreStart' }
  | {
      type: 'loadMoreSuccess'
      settings: MemoryPreferences
      records: MemoryItem[]
      scopeCounts: { user: number; project: number }
      nextOffset: number | null
    }
  | { type: 'loadMoreError'; error: string }
  | { type: 'loadMoreSettled' }
  | { type: 'mutateStart' }
  | { type: 'mutateSettings'; settings: MemoryPreferences }
  | { type: 'mutatePreview'; settings: MemoryPreferences; preview: MemoryPreviewItem[] }
  | { type: 'mutateSaved'; settings: MemoryPreferences }
  | { type: 'mutateForgotten'; settings: MemoryPreferences; notice?: string }
  | { type: 'mutateError'; error: string }
  | { type: 'mutateSettled' }
  | { type: 'verifyStart' }
  | { type: 'verifySuccess'; records: MemoryItem[]; checkSummary: string }
  | { type: 'verifyError'; error: string }
  | { type: 'verifySettled' }
  | { type: 'rolledBack'; settings: MemoryPreferences }

const initialCatalogState: MemoryCatalogState = {
  settings: undefined,
  records: [],
  scopeCounts: { user: 0, project: 0 },
  preview: undefined,
  query: '',
  debouncedQuery: '',
  prompt: '',
  taskPhase: 'planning_or_qa',
  scope: 'all',
  category: 'all',
  pinnedOnly: false,
  editor: undefined,
  saving: false,
  loadingMore: false,
  verifyingDrift: false,
  error: undefined,
  notice: undefined,
  checkSummary: undefined,
  reloadTick: 0,
  page: undefined
}

function memoryCatalogReducer(
  state: MemoryCatalogState,
  action: MemoryCatalogAction
): MemoryCatalogState {
  switch (action.type) {
    case 'setQuery':
      return { ...state, query: action.value }
    case 'setDebouncedQuery':
      return { ...state, debouncedQuery: action.value }
    case 'setScope':
      return { ...state, scope: action.value }
    case 'setCategory':
      return { ...state, category: action.value }
    case 'togglePinnedOnly':
      return { ...state, pinnedOnly: !state.pinnedOnly }
    case 'setPrompt':
      return { ...state, prompt: action.value, preview: undefined }
    case 'setTaskPhase':
      return { ...state, taskPhase: action.value, preview: undefined }
    case 'openEditor':
      return { ...state, error: undefined, editor: action.editor }
    case 'closeEditor':
      return { ...state, error: undefined, editor: undefined }
    case 'refresh':
      return { ...state, reloadTick: state.reloadTick + 1 }
    case 'firstPageSuccess':
      return {
        ...state,
        settings: action.settings,
        records: action.records,
        scopeCounts: action.scopeCounts,
        page: action.page,
        checkSummary: undefined,
        error: undefined
      }
    case 'firstPageError':
      return { ...state, error: action.error }
    case 'firstPageSettled':
      return { ...state, loadingMore: false, verifyingDrift: false }
    case 'loadMoreStart':
      return { ...state, loadingMore: true, error: undefined }
    case 'loadMoreSuccess': {
      const seen = new Set(state.records.map((item) => `${item.scope}:${item.key}`))
      const appended = action.records.filter((item) => !seen.has(`${item.scope}:${item.key}`))
      return {
        ...state,
        settings: action.settings,
        scopeCounts: action.scopeCounts,
        page: state.page ? { ...state.page, nextOffset: action.nextOffset } : state.page,
        checkSummary: undefined,
        records: [...state.records, ...appended]
      }
    }
    case 'loadMoreError':
      return { ...state, error: action.error }
    case 'loadMoreSettled':
      return { ...state, loadingMore: false }
    case 'mutateStart':
      return { ...state, saving: true, error: undefined, notice: undefined }
    case 'mutateSettings':
      return { ...state, settings: action.settings, preview: undefined }
    case 'mutatePreview':
      return { ...state, settings: action.settings, preview: action.preview }
    case 'mutateSaved':
      return {
        ...state,
        settings: action.settings,
        preview: undefined,
        editor: undefined,
        reloadTick: state.reloadTick + 1
      }
    case 'mutateForgotten':
      return {
        ...state,
        settings: action.settings,
        preview: undefined,
        editor: undefined,
        notice: action.notice,
        reloadTick: state.reloadTick + 1
      }
    case 'mutateError':
      return { ...state, error: action.error }
    case 'mutateSettled':
      return { ...state, saving: false }
    case 'verifyStart':
      return {
        ...state,
        verifyingDrift: true,
        error: undefined,
        notice: undefined,
        checkSummary: undefined
      }
    case 'verifySuccess':
      return { ...state, records: action.records, checkSummary: action.checkSummary }
    case 'verifyError':
      return { ...state, error: action.error }
    case 'verifySettled':
      return { ...state, verifyingDrift: false }
    case 'rolledBack':
      return {
        ...state,
        settings: action.settings,
        preview: undefined,
        reloadTick: state.reloadTick + 1
      }
  }
}

function useMemorySettings(projectId?: string) {
  const [state, dispatch] = React.useReducer(memoryCatalogReducer, initialCatalogState)
  const busy = state.saving || state.loadingMore

  React.useEffect(() => {
    const trimmed = state.query.trim()
    if (!trimmed) return
    const timer = window.setTimeout(() => {
      dispatch({ type: 'setDebouncedQuery', value: trimmed })
    }, 200)
    return () => window.clearTimeout(timer)
  }, [state.query])

  const effectiveSearch = state.query.trim() ? state.debouncedQuery : ''

  const buildListRequest = React.useCallback(
    (offset: number): Extract<ParsedMemoryRequest, { action: 'list' }> => {
      const req: Extract<ParsedMemoryRequest, { action: 'list' }> = {
        action: 'list',
        projectId,
        limit: PAGE_SIZE,
        offset,
        verifyDrift: false
      }
      if (state.scope !== 'all') req.scope = state.scope
      if (state.category !== 'all') req.category = state.category
      if (state.pinnedOnly) req.pinnedOnly = true
      if (effectiveSearch) req.search = effectiveSearch
      return req
    },
    [state.category, effectiveSearch, state.pinnedOnly, projectId, state.scope]
  )

  const firstPage = React.useMemo<PageOwner>(
    () => ({ reloadTick: state.reloadTick, request: buildListRequest(0) }),
    [buildListRequest, state.reloadTick]
  )

  const pageCurrent = state.page?.owner === firstPage
  const hasMore = pageCurrent && state.page?.nextOffset != null

  React.useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void desktopApi.memory
      .manage(firstPage.request)
      .then(
        (result) => {
          if (signal.aborted) return
          if (result.kind === 'page') {
            dispatch({
              type: 'firstPageSuccess',
              settings: result.settings,
              records: result.records,
              scopeCounts: result.scopeCounts,
              page: {
                owner: firstPage,
                signal,
                nextOffset: result.hasMore ? result.offset + result.records.length : null
              }
            })
          }
        },
        (reason) => {
          if (!signal.aborted) {
            dispatch({
              type: 'firstPageError',
              error: cleanIpcMessage(reason, DEFAULT_MEMORY_ERROR)
            })
          }
        }
      )
      .finally(() => {
        if (!signal.aborted) dispatch({ type: 'firstPageSettled' })
      })
    return () => controller.abort()
  }, [firstPage])

  const loadMore = React.useCallback(async (): Promise<void> => {
    const activePage = state.page
    if (
      busy ||
      !pageCurrent ||
      !activePage ||
      activePage.nextOffset == null ||
      state.verifyingDrift
    ) {
      return
    }
    dispatch({ type: 'loadMoreStart' })
    try {
      const result = await desktopApi.memory.manage(buildListRequest(activePage.nextOffset))
      if (activePage.signal.aborted) return
      if (result.kind === 'page') {
        dispatch({
          type: 'loadMoreSuccess',
          settings: result.settings,
          records: result.records,
          scopeCounts: result.scopeCounts,
          nextOffset: result.hasMore ? result.offset + result.records.length : null
        })
      }
    } catch (reason) {
      if (!activePage.signal.aborted) {
        dispatch({ type: 'loadMoreError', error: cleanIpcMessage(reason, DEFAULT_MEMORY_ERROR) })
      }
    } finally {
      if (!activePage.signal.aborted) dispatch({ type: 'loadMoreSettled' })
    }
  }, [buildListRequest, busy, pageCurrent, state.page, state.verifyingDrift])

  const mutate = React.useCallback(
    async (request: ParsedMemoryRequest): Promise<void> => {
      dispatch({ type: 'mutateStart' })
      try {
        const result = await desktopApi.memory.manage({ ...request, projectId })
        if (result.kind === 'settings') {
          dispatch({ type: 'mutateSettings', settings: result.settings })
        } else if (result.kind === 'preview') {
          dispatch({ type: 'mutatePreview', settings: result.settings, preview: result.preview })
        } else if (result.kind === 'saved') {
          dispatch({ type: 'mutateSaved', settings: result.settings })
        } else if (result.kind === 'forgotten') {
          const notice = result.relatedActiveKeys?.length
            ? `Memory removed. Related memories are still active: ${result.relatedActiveKeys.join(', ')}.`
            : undefined
          dispatch({ type: 'mutateForgotten', settings: result.settings, notice })
        }
      } catch (reason) {
        dispatch({ type: 'mutateError', error: cleanIpcMessage(reason, DEFAULT_MEMORY_ERROR) })
      } finally {
        dispatch({ type: 'mutateSettled' })
      }
    },
    [projectId]
  )

  const linkedRecords = React.useMemo(
    () => state.records.filter((item) => Boolean(item.evidence?.length)),
    [state.records]
  )

  const verifyVisibleDrift = React.useCallback(async (): Promise<void> => {
    const activePage = state.page
    if (!pageCurrent || !activePage || !linkedRecords.length || state.verifyingDrift || busy) return
    dispatch({ type: 'verifyStart' })
    try {
      const byId = new Map<string, MemoryDriftResult>()
      for (let offset = 0; offset < linkedRecords.length; offset += MAX_MEMORY_VERIFY_TARGETS) {
        const batch = linkedRecords.slice(offset, offset + MAX_MEMORY_VERIFY_TARGETS)
        const result = await desktopApi.memory.manage({
          action: 'verify',
          projectId,
          targets: batch.map(({ scope, key }) => ({ scope, key }))
        })
        if (activePage.signal.aborted) return
        if (result.kind !== 'verified') {
          throw new Error('Could not verify linked files. Refresh and retry.')
        }
        for (const entry of result.results) byId.set(`${entry.scope}:${entry.key}`, entry)
      }
      let unverified = 0
      let flagged = 0
      let stale = 0
      const checked = state.records.map((item) => {
        if (!item.evidence?.length) return item
        const match = byId.get(`${item.scope}:${item.key}`)
        if (!match || (match.revision !== undefined && match.revision !== item.revision)) {
          stale++
          return {
            ...item,
            driftState: 'unverified' as const,
            driftDetail: 'Memory changed. Refresh and check again.',
            resolvedFilePath: undefined,
            resolvedSymbol: undefined
          }
        }
        if (match.driftState === 'unverified') unverified++
        else if (match.driftState !== 'fresh') flagged++
        return {
          ...item,
          driftState: match.driftState,
          driftDetail: match.driftDetail,
          resolvedFilePath: match.resolvedFilePath,
          resolvedSymbol: match.resolvedSymbol
        }
      })
      const checkedCount = linkedRecords.length - stale
      const summary = [
        `Checked ${checkedCount} linked ${checkedCount === 1 ? 'memory' : 'memories'}.`,
        `${checkedCount - flagged - unverified} up to date, ${flagged} flagged for review, ${unverified} unverified.`,
        stale ? `${stale} changed or removed. Refresh and check again.` : '',
        hasMore ? 'Only loaded pages were checked. Load more to include other memories.' : ''
      ]
      dispatch({
        type: 'verifySuccess',
        records: checked,
        checkSummary: summary.filter(Boolean).join(' ')
      })
    } catch (reason) {
      if (!activePage.signal.aborted) {
        dispatch({ type: 'verifyError', error: cleanIpcMessage(reason, DEFAULT_MEMORY_ERROR) })
      }
    } finally {
      if (!activePage.signal.aborted) dispatch({ type: 'verifySettled' })
    }
  }, [
    busy,
    hasMore,
    linkedRecords,
    pageCurrent,
    projectId,
    state.page,
    state.records,
    state.verifyingDrift
  ])

  const configure = React.useCallback(
    (patch: Partial<MemoryPreferences>): void => {
      if (!state.settings) return
      void mutate({ action: 'configure', settings: { ...state.settings, ...patch } })
    },
    [mutate, state.settings]
  )

  return {
    state,
    busy,
    pageCurrent,
    hasMore,
    linkedRecordsCount: linkedRecords.length,
    totalMemories: state.scopeCounts.user + state.scopeCounts.project,
    setQuery: (value: string) => dispatch({ type: 'setQuery', value }),
    setScope: (value: ScopeFilter) => dispatch({ type: 'setScope', value }),
    setCategory: (value: CategoryFilter) => dispatch({ type: 'setCategory', value }),
    togglePinnedOnly: () => dispatch({ type: 'togglePinnedOnly' }),
    setPrompt: (value: string) => dispatch({ type: 'setPrompt', value }),
    setTaskPhase: (value: MemoryTaskPhase) => dispatch({ type: 'setTaskPhase', value }),
    openEditor: (editor: MemoryEditorState) => dispatch({ type: 'openEditor', editor }),
    closeEditor: () => dispatch({ type: 'closeEditor' }),
    refresh: () => dispatch({ type: 'refresh' }),
    onRolledBack: (settings: MemoryPreferences) => dispatch({ type: 'rolledBack', settings }),
    loadMore,
    mutate,
    verifyVisibleDrift,
    configure
  }
}

export { useMemorySettings }

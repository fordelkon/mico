import { Button, IconTooltipButton, Input, Skeleton } from '@mico/ui'
import { cn } from '@mico/ui/lib/utils'
import type {
  WorkspaceFileEntry,
  WorkspaceFilePreview,
  WorkspaceFileTree
} from '@shared/ipc/schemas/workspace-inspector'
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  FileCode2Icon,
  FileJson2Icon,
  FileTextIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderTreeIcon,
  ImageIcon,
  RefreshCwIcon,
  SearchIcon,
  TerminalIcon,
  WrapTextIcon,
  XIcon
} from 'lucide-react'
import * as React from 'react'

import { getToolCodeLanguage } from '../conversation/tools/tool-code-preview'
import {
  type ChatFileTouchKind,
  formatByteSize,
  normalizeWorkspaceRelativePath,
  splitDisplayPath
} from './chat-file-activity'
import { WorkspaceCodeViewer } from './workspace-code-viewer'

type FilesFilterMode = 'all' | 'touched'

type FilesTabProps = {
  projectId: string | null
  projectRootPath?: string | null
  touchedPaths: ReadonlyMap<string, ChatFileTouchKind>
  selectedFilePath: string | null
  onSelectFilePath: (path: string | null) => void
  isResponding?: boolean
  onOpenExternalFile?: (relativePath: string) => void
  externalEditorLabel?: string
  dockWidth?: number
}

type TouchKindGlyphMeta = {
  readonly glyph: 'A' | 'M' | 'R'
  readonly label: string
  readonly colorClass: string
}

type CopyFeedback = {
  readonly key: string
  readonly active: boolean
}

type TreeState =
  | { readonly projectId: string | null; readonly status: 'idle' }
  | { readonly projectId: string; readonly status: 'loading' }
  | {
      readonly projectId: string
      readonly status: 'ready'
      readonly data: WorkspaceFileTree
      readonly isRefreshing: boolean
    }
  | { readonly projectId: string; readonly status: 'error'; readonly message: string }

type PreviewState =
  | { readonly key: null; readonly status: 'idle' }
  | { readonly key: string; readonly status: 'loading' }
  | {
      readonly key: string
      readonly status: 'ready'
      readonly data: WorkspaceFilePreview
      readonly isRefreshing: boolean
    }
  | { readonly key: string; readonly status: 'error'; readonly message: string }

type InFlightTreeRequest = {
  readonly key: string
  readonly promise: Promise<WorkspaceFileTree>
}

type InFlightPreviewRequest = {
  readonly key: string
  readonly promise: Promise<WorkspaceFilePreview>
}

type ScopedDirOverrides = {
  readonly projectId: string | null
  readonly map: ReadonlyMap<string, boolean>
}

const SPLIT_VIEW_WIDTH_THRESHOLD = 600
const EMPTY_FILE_ENTRIES: readonly WorkspaceFileEntry[] = []
const EMPTY_DIR_OVERRIDES: ReadonlyMap<string, boolean> = new Map()
const IDLE_TREE_STATE: TreeState = { projectId: null, status: 'idle' }
const IDLE_PREVIEW_STATE: PreviewState = { key: null, status: 'idle' }
const IDLE_COPY_FEEDBACK: CopyFeedback = { key: '', active: false }

const TOUCH_KIND_META = {
  created: { glyph: 'A', label: 'Created in chat', colorClass: 'text-success' },
  edited: { glyph: 'M', label: 'Edited in chat', colorClass: 'text-warning' },
  read: { glyph: 'R', label: 'Read in chat', colorClass: 'text-text-tertiary' }
} as const satisfies Record<ChatFileTouchKind, TouchKindGlyphMeta>

const CODE_EXTENSIONS = new Set([
  'c',
  'cc',
  'cfg',
  'cjs',
  'cpp',
  'cs',
  'css',
  'cts',
  'cxx',
  'ex',
  'exs',
  'go',
  'gql',
  'graphql',
  'h',
  'hpp',
  'htm',
  'html',
  'java',
  'js',
  'jsx',
  'kt',
  'kts',
  'less',
  'lua',
  'mjs',
  'mts',
  'php',
  'prisma',
  'py',
  'rb',
  'rs',
  'sass',
  'scss',
  'sql',
  'svelte',
  'swift',
  'tla',
  'ts',
  'tsx',
  'vue',
  'zig'
])

const DATA_EXTENSIONS = new Set([
  'env',
  'ini',
  'json',
  'json5',
  'jsonc',
  'lock',
  'toml',
  'xml',
  'yaml',
  'yml'
])

const SHELL_EXTENSIONS = new Set(['bash', 'bat', 'cmd', 'fish', 'ps1', 'sh', 'zsh'])

const IMAGE_EXTENSIONS = new Set([
  'avif',
  'bmp',
  'gif',
  'heic',
  'ico',
  'jpeg',
  'jpg',
  'png',
  'svg',
  'webp'
])

function FileTypeIcon({
  fileName,
  className = 'size-3.5 shrink-0 text-text-tertiary'
}: {
  readonly fileName: string
  readonly className?: string
}): React.JSX.Element {
  const lower = fileName.toLowerCase()
  if (lower === '.env' || lower.startsWith('.env.')) {
    return <FileJson2Icon aria-hidden="true" className={className} />
  }
  if (lower === 'makefile' || lower === 'dockerfile' || lower === '.bashrc' || lower === '.zshrc') {
    return <TerminalIcon aria-hidden="true" className={className} />
  }
  const dotIndex = lower.lastIndexOf('.')
  const extension = dotIndex > 0 ? lower.slice(dotIndex + 1) : ''

  if (CODE_EXTENSIONS.has(extension)) {
    return <FileCode2Icon aria-hidden="true" className={className} />
  }
  if (DATA_EXTENSIONS.has(extension)) {
    return <FileJson2Icon aria-hidden="true" className={className} />
  }
  if (SHELL_EXTENSIONS.has(extension)) {
    return <TerminalIcon aria-hidden="true" className={className} />
  }
  if (IMAGE_EXTENSIONS.has(extension)) {
    return <ImageIcon aria-hidden="true" className={className} />
  }
  return <FileTextIcon aria-hidden="true" className={className} />
}

function normalizeTouchedPathsMap(
  touchedPaths: ReadonlyMap<string, ChatFileTouchKind>,
  projectRootPath?: string | null
): ReadonlyMap<string, ChatFileTouchKind> {
  const normalized = new Map<string, ChatFileTouchKind>()
  for (const [rawPath, kind] of touchedPaths.entries()) {
    const key = normalizeWorkspaceRelativePath(rawPath, projectRootPath)
    if (!key) continue
    const existing = normalized.get(key)
    if (!existing || (existing === 'read' && kind !== 'read')) {
      normalized.set(key, kind)
    }
  }
  return normalized
}

function getAncestorDirectories(relativePath: string): readonly string[] {
  const segments = relativePath.split('/')
  if (segments.length <= 1) return []
  const ancestors: string[] = []
  let prefix = ''
  for (let index = 0; index < segments.length - 1; index += 1) {
    prefix = prefix ? `${prefix}/${segments[index]}` : segments[index]
    ancestors.push(prefix)
  }
  return ancestors
}

function renderIndentGuides(depth: number): React.JSX.Element[] | null {
  if (depth <= 0) return null
  const guides: React.JSX.Element[] = []
  for (let level = 0; level < depth; level += 1) {
    guides.push(
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 w-px bg-border-hairline"
        key={level}
        style={{ left: `${level * 12 + 12}px` }}
      />
    )
  }
  return guides
}

function TreeLoadingSkeleton(): React.JSX.Element {
  return (
    <div className="space-y-1.5 p-2" role="status">
      <span className="sr-only">Loading workspace files…</span>
      <Skeleton className="h-6 w-3/4 rounded-md motion-reduce:animate-none" />
      <Skeleton className="h-6 w-5/6 rounded-md motion-reduce:animate-none" />
      <Skeleton className="h-6 w-2/3 rounded-md motion-reduce:animate-none" />
      <Skeleton className="h-6 w-4/5 rounded-md motion-reduce:animate-none" />
    </div>
  )
}

function PreviewLoadingSkeleton(): React.JSX.Element {
  return (
    <div className="space-y-2 p-3" role="status">
      <span className="sr-only">Loading file preview…</span>
      <Skeleton className="h-3.5 w-2/3 motion-reduce:animate-none" />
      <Skeleton className="h-3.5 w-full motion-reduce:animate-none" />
      <Skeleton className="h-3.5 w-5/6 motion-reduce:animate-none" />
      <Skeleton className="h-3.5 w-4/5 motion-reduce:animate-none" />
    </div>
  )
}

function FilesTab({
  projectId,
  projectRootPath,
  touchedPaths,
  selectedFilePath,
  onSelectFilePath,
  isResponding = false,
  onOpenExternalFile,
  externalEditorLabel,
  dockWidth
}: FilesTabProps): React.JSX.Element {
  const [searchQuery, setSearchQuery] = React.useState('')
  const [filterMode, setFilterMode] = React.useState<FilesFilterMode>('all')
  const [wrapLines, setWrapLines] = React.useState(false)
  const [findState, setFindState] = React.useState<{
    readonly path: string | null
    readonly open: boolean
  }>({
    path: null,
    open: false
  })
  const [observedWidth, setObservedWidth] = React.useState<number | null>(null)
  const [focusedTreePath, setFocusedTreePath] = React.useState<string | null>(null)
  const [refreshNonce, setRefreshNonce] = React.useState(0)
  const [previewRetryNonce, setPreviewRetryNonce] = React.useState(0)
  const [pathCopyFeedback, setPathCopyFeedback] = React.useState<CopyFeedback>(IDLE_COPY_FEEDBACK)
  const [contentCopyFeedback, setContentCopyFeedback] =
    React.useState<CopyFeedback>(IDLE_COPY_FEEDBACK)
  const [treeState, setTreeState] = React.useState<TreeState>(IDLE_TREE_STATE)
  const [searchResult, setSearchResult] = React.useState<{
    key: string
    data?: WorkspaceFileTree
    error?: string
  } | null>(null)
  const [previewState, setPreviewState] = React.useState<PreviewState>(IDLE_PREVIEW_STATE)
  const [scopedDirOverrides, setScopedDirOverrides] = React.useState<ScopedDirOverrides>({
    projectId: null,
    map: new Map()
  })

  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const treeListRef = React.useRef<HTMLUListElement | null>(null)
  const treeRequestIdRef = React.useRef(0)
  const previewRequestIdRef = React.useRef(0)
  const inFlightTreeRef = React.useRef<InFlightTreeRequest | null>(null)
  const inFlightPreviewRef = React.useRef<InFlightPreviewRequest | null>(null)
  const prevRespondingRef = React.useRef(isResponding)
  const isMountedRef = React.useRef(true)
  const pathCopyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const contentCopyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  const normalizedSelectedPath = React.useMemo((): string | null => {
    if (!selectedFilePath) return null
    const normalized = normalizeWorkspaceRelativePath(selectedFilePath, projectRootPath)
    return normalized || null
  }, [projectRootPath, selectedFilePath])

  const findOpen = findState.path === normalizedSelectedPath && findState.open
  const handleFindOpenChange = React.useCallback(
    (nextOpen: boolean): void => {
      setFindState({ path: normalizedSelectedPath, open: nextOpen })
    },
    [normalizedSelectedPath]
  )

  React.useEffect(() => {
    const node = rootRef.current
    if (!node) return
    const updateWidth = (nextWidth: number): void => {
      const rounded = Math.round(nextWidth)
      if (rounded > 0) {
        setObservedWidth((prev) => (prev === rounded ? prev : rounded))
      }
    }
    if (node.clientWidth > 0) {
      updateWidth(node.clientWidth)
    }
    const ResizeObserverCtor = window.ResizeObserver
    if (!ResizeObserverCtor) return
    const observer = new ResizeObserverCtor((entriesList) => {
      const first = entriesList[0]
      if (first) {
        updateWidth(first.contentRect.width)
      }
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [projectId])

  const effectiveContainerWidth =
    observedWidth !== null && observedWidth > 0 ? observedWidth : (dockWidth ?? 0)
  const isSplitLayout = effectiveContainerWidth >= SPLIT_VIEW_WIDTH_THRESHOLD

  const normalizedTouchedMap = React.useMemo(
    () => normalizeTouchedPathsMap(touchedPaths, projectRootPath),
    [projectRootPath, touchedPaths]
  )

  const baseTree = React.useMemo(
    (): TreeState => (projectId && treeState.projectId === projectId ? treeState : IDLE_TREE_STATE),
    [projectId, treeState]
  )

  const trimmedQuery = searchQuery.trim().toLowerCase()
  const isFlatListMode = trimmedQuery.length > 0 || filterMode === 'touched'
  const searchKey =
    projectId && baseTree.status === 'ready' && baseTree.data.truncated && isFlatListMode
      ? JSON.stringify([
          projectId,
          refreshNonce,
          trimmedQuery,
          filterMode,
          filterMode === 'touched' ? [...normalizedTouchedMap.keys()] : []
        ])
      : null
  React.useEffect(() => {
    if (!projectId || !searchKey) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      void window.api.workspaces
        .listFiles({
          projectId,
          query: trimmedQuery,
          paths: filterMode === 'touched' ? [...normalizedTouchedMap.keys()] : undefined
        })
        .then(
          (data) => {
            if (!cancelled) setSearchResult({ key: searchKey, data })
          },
          () => {
            if (!cancelled)
              setSearchResult({
                key: searchKey,
                error: 'Search failed. Refresh files and try again.'
              })
          }
        )
    }, 180)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [filterMode, normalizedTouchedMap, projectId, searchKey, trimmedQuery])
  const activeTreeState: TreeState =
    !searchKey || !projectId
      ? baseTree
      : searchResult?.key !== searchKey
        ? { projectId, status: 'loading' }
        : searchResult.data
          ? { projectId, status: 'ready', isRefreshing: false, data: searchResult.data }
          : { projectId, status: 'error', message: searchResult.error ?? 'Search failed.' }

  const activePreviewKey =
    projectId && normalizedSelectedPath ? `${projectId}:${normalizedSelectedPath}` : null

  const activePreviewState: PreviewState =
    activePreviewKey && previewState.key === activePreviewKey ? previewState : IDLE_PREVIEW_STATE

  const dirOverrides = React.useMemo(
    (): ReadonlyMap<string, boolean> =>
      projectId && scopedDirOverrides.projectId === projectId
        ? scopedDirOverrides.map
        : EMPTY_DIR_OVERRIDES,
    [projectId, scopedDirOverrides]
  )

  React.useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      if (pathCopyTimerRef.current) clearTimeout(pathCopyTimerRef.current)
      if (contentCopyTimerRef.current) clearTimeout(contentCopyTimerRef.current)
    }
  }, [])

  React.useEffect(() => {
    const wasResponding = prevRespondingRef.current
    prevRespondingRef.current = isResponding
    if (wasResponding && !isResponding && projectId) {
      queueMicrotask(() => {
        setRefreshNonce((prev) => prev + 1)
      })
    }
  }, [isResponding, projectId])

  React.useEffect(() => {
    if (!projectId) return

    const listFilesApi = window.api?.workspaces?.listFiles
    if (!listFilesApi) {
      queueMicrotask(() => {
        if (!isMountedRef.current) return
        setTreeState({
          projectId,
          status: 'error',
          message: 'Workspace file browser is unavailable.'
        })
      })
      return
    }

    let cancelled = false
    const requestId = ++treeRequestIdRef.current
    const dedupKey = `${projectId}:${refreshNonce}`

    let requestPromise: Promise<WorkspaceFileTree>
    if (inFlightTreeRef.current?.key === dedupKey) {
      requestPromise = inFlightTreeRef.current.promise
    } else {
      requestPromise = listFilesApi({ projectId })
      inFlightTreeRef.current = { key: dedupKey, promise: requestPromise }
      const clearInFlight = (): void => {
        if (inFlightTreeRef.current?.promise === requestPromise) {
          inFlightTreeRef.current = null
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    queueMicrotask(() => {
      if (cancelled || requestId !== treeRequestIdRef.current) return
      setTreeState((prev) => {
        if (prev.status === 'ready' && prev.projectId === projectId) {
          return { ...prev, isRefreshing: true }
        }
        return { projectId, status: 'loading' }
      })
    })

    const run = async (): Promise<void> => {
      try {
        const result = await requestPromise
        if (cancelled || requestId !== treeRequestIdRef.current) return
        setTreeState({
          projectId,
          status: 'ready',
          data: result,
          isRefreshing: false
        })
      } catch (error) {
        if (cancelled || requestId !== treeRequestIdRef.current) return
        const message =
          error instanceof Error && error.message.trim()
            ? error.message
            : 'Could not list workspace files.'
        setTreeState({ projectId, status: 'error', message })
      }
    }

    void run()

    return () => {
      cancelled = true
    }
  }, [projectId, refreshNonce])

  React.useEffect(() => {
    if (!projectId || !normalizedSelectedPath || !activePreviewKey) return

    const readFilePreviewApi = window.api?.workspaces?.readFilePreview
    if (!readFilePreviewApi) {
      queueMicrotask(() => {
        if (!isMountedRef.current) return
        setPreviewState({
          key: activePreviewKey,
          status: 'error',
          message: 'Workspace file preview is unavailable.'
        })
      })
      return
    }

    let cancelled = false
    const requestId = ++previewRequestIdRef.current
    const dedupKey = `${activePreviewKey}:${refreshNonce}:${previewRetryNonce}`

    let requestPromise: Promise<WorkspaceFilePreview>
    if (inFlightPreviewRef.current?.key === dedupKey) {
      requestPromise = inFlightPreviewRef.current.promise
    } else {
      requestPromise = readFilePreviewApi({
        projectId,
        relativePath: normalizedSelectedPath
      })
      inFlightPreviewRef.current = { key: dedupKey, promise: requestPromise }
      const clearInFlight = (): void => {
        if (inFlightPreviewRef.current?.promise === requestPromise) {
          inFlightPreviewRef.current = null
        }
      }
      void requestPromise.then(clearInFlight, clearInFlight)
    }

    queueMicrotask(() => {
      if (cancelled || requestId !== previewRequestIdRef.current) return
      setPreviewState((prev) => {
        if (prev.status === 'ready' && prev.key === activePreviewKey) {
          return { ...prev, isRefreshing: true }
        }
        return { key: activePreviewKey, status: 'loading' }
      })
    })

    const run = async (): Promise<void> => {
      try {
        const preview = await requestPromise
        if (cancelled || requestId !== previewRequestIdRef.current) return
        setPreviewState({
          key: activePreviewKey,
          status: 'ready',
          data: preview,
          isRefreshing: false
        })
      } catch (error) {
        if (cancelled || requestId !== previewRequestIdRef.current) return
        const message =
          error instanceof Error && error.message.trim()
            ? error.message
            : 'Could not read file preview.'
        setPreviewState({ key: activePreviewKey, status: 'error', message })
      }
    }

    void run()

    return () => {
      cancelled = true
    }
  }, [activePreviewKey, normalizedSelectedPath, previewRetryNonce, projectId, refreshNonce])

  const entries =
    activeTreeState.status === 'ready' ? activeTreeState.data.entries : EMPTY_FILE_ENTRIES

  const touchedMatchCount = React.useMemo((): number => {
    let count = 0
    for (const entry of entries) {
      if (entry.kind === 'file' && normalizedTouchedMap.has(entry.path)) {
        count += 1
      }
    }
    return count
  }, [entries, normalizedTouchedMap])

  const dirEntryByPath = React.useMemo((): ReadonlyMap<string, WorkspaceFileEntry> => {
    const map = new Map<string, WorkspaceFileEntry>()
    for (const entry of entries) {
      if (entry.kind === 'directory') {
        map.set(entry.path, entry)
      }
    }
    return map
  }, [entries])

  const selectedAncestors = React.useMemo((): ReadonlySet<string> => {
    if (!normalizedSelectedPath) return new Set<string>()
    return new Set(getAncestorDirectories(normalizedSelectedPath))
  }, [normalizedSelectedPath])

  const isDirectoryExpanded = React.useCallback(
    (entry: WorkspaceFileEntry): boolean => {
      const override = dirOverrides.get(entry.path)
      if (override !== undefined) return override
      return entry.depth === 0 || selectedAncestors.has(entry.path)
    },
    [dirOverrides, selectedAncestors]
  )

  const visibleEntries = React.useMemo((): readonly WorkspaceFileEntry[] => {
    if (isFlatListMode) {
      return entries.filter((entry) => {
        if (entry.kind !== 'file') return false
        if (filterMode === 'touched' && !normalizedTouchedMap.has(entry.path)) return false
        if (trimmedQuery && !entry.path.toLowerCase().includes(trimmedQuery)) return false
        return true
      })
    }

    return entries.filter((entry) => {
      const ancestors = getAncestorDirectories(entry.path)
      for (const ancestorPath of ancestors) {
        const ancestorDir = dirEntryByPath.get(ancestorPath)
        if (ancestorDir && !isDirectoryExpanded(ancestorDir)) {
          return false
        }
      }
      return true
    })
  }, [
    dirEntryByPath,
    entries,
    filterMode,
    isDirectoryExpanded,
    isFlatListMode,
    normalizedTouchedMap,
    trimmedQuery
  ])

  const setDirectoryExpanded = React.useCallback(
    (entry: WorkspaceFileEntry, nextExpanded: boolean): void => {
      if (!projectId) return
      setScopedDirOverrides((prev) => {
        const base = prev.projectId === projectId ? prev.map : new Map<string, boolean>()
        const next = new Map(base)
        next.set(entry.path, nextExpanded)
        return { projectId, map: next }
      })
    },
    [projectId]
  )

  const handleToggleDirectory = React.useCallback(
    (entry: WorkspaceFileEntry): void => {
      if (!projectId) return
      setScopedDirOverrides((prev) => {
        const base = prev.projectId === projectId ? prev.map : new Map<string, boolean>()
        const next = new Map(base)
        const currentExpanded =
          next.get(entry.path) ?? (entry.depth === 0 || selectedAncestors.has(entry.path))
        next.set(entry.path, !currentExpanded)
        return { projectId, map: next }
      })
    },
    [projectId, selectedAncestors]
  )

  const focusTreeEntry = React.useCallback((path: string): void => {
    setFocusedTreePath(path)
    const buttons =
      treeListRef.current?.querySelectorAll<HTMLButtonElement>('button[data-tree-path]')
    if (!buttons) return
    for (const button of buttons) {
      if (button.dataset.treePath === path) {
        button.focus()
        return
      }
    }
  }, [])

  const handleTreeKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLUListElement>): void => {
      if (visibleEntries.length === 0) return
      const activeButton =
        event.target instanceof HTMLElement
          ? event.target.closest<HTMLButtonElement>('button[data-tree-path]')
          : null
      const activePath =
        activeButton?.dataset.treePath ?? focusedTreePath ?? visibleEntries[0]?.path
      const currentIndex = visibleEntries.findIndex((entry) => entry.path === activePath)
      if (currentIndex < 0) return

      const currentEntry = visibleEntries[currentIndex]

      if (event.key === 'ArrowDown') {
        event.preventDefault()
        const nextEntry = visibleEntries[Math.min(visibleEntries.length - 1, currentIndex + 1)]
        if (nextEntry) focusTreeEntry(nextEntry.path)
        return
      }

      if (event.key === 'ArrowUp') {
        event.preventDefault()
        const prevEntry = visibleEntries[Math.max(0, currentIndex - 1)]
        if (prevEntry) focusTreeEntry(prevEntry.path)
        return
      }

      if (event.key === 'Home') {
        event.preventDefault()
        const first = visibleEntries[0]
        if (first) focusTreeEntry(first.path)
        return
      }

      if (event.key === 'End') {
        event.preventDefault()
        const last = visibleEntries[visibleEntries.length - 1]
        if (last) focusTreeEntry(last.path)
        return
      }

      if (event.key === 'ArrowRight') {
        if (currentEntry.kind !== 'directory') return
        event.preventDefault()
        if (!isDirectoryExpanded(currentEntry)) {
          setDirectoryExpanded(currentEntry, true)
          return
        }
        const nextEntry = visibleEntries[currentIndex + 1]
        if (nextEntry && nextEntry.depth > currentEntry.depth) {
          focusTreeEntry(nextEntry.path)
        }
        return
      }

      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        if (currentEntry.kind === 'directory' && isDirectoryExpanded(currentEntry)) {
          setDirectoryExpanded(currentEntry, false)
          return
        }
        if (!isFlatListMode) {
          const ancestors = getAncestorDirectories(currentEntry.path)
          const parentPath = ancestors[ancestors.length - 1]
          if (parentPath && visibleEntries.some((item) => item.path === parentPath)) {
            focusTreeEntry(parentPath)
          }
        }
        return
      }

      if (event.key === 'Enter') {
        event.preventDefault()
        if (currentEntry.kind === 'directory') {
          handleToggleDirectory(currentEntry)
        } else {
          onSelectFilePath(currentEntry.path)
        }
      }
    },
    [
      focusTreeEntry,
      focusedTreePath,
      handleToggleDirectory,
      isDirectoryExpanded,
      isFlatListMode,
      onSelectFilePath,
      setDirectoryExpanded,
      visibleEntries
    ]
  )

  const handleRefresh = React.useCallback((): void => {
    if (!projectId) return
    inFlightTreeRef.current = null
    inFlightPreviewRef.current = null
    setRefreshNonce((prev) => prev + 1)
  }, [projectId])

  const handleRetryPreview = React.useCallback((): void => {
    inFlightPreviewRef.current = null
    setPreviewRetryNonce((prev) => prev + 1)
  }, [])

  const handleClosePreview = React.useCallback((): void => {
    onSelectFilePath(null)
  }, [onSelectFilePath])

  const handleCopyPath = React.useCallback((): void => {
    if (!normalizedSelectedPath) return
    const clipboard = navigator.clipboard
    if (!clipboard?.writeText) return
    const copiedPathKey = normalizedSelectedPath
    void clipboard.writeText(copiedPathKey).then(
      () => {
        if (!isMountedRef.current) return
        setPathCopyFeedback({ key: copiedPathKey, active: true })
        if (pathCopyTimerRef.current) clearTimeout(pathCopyTimerRef.current)
        pathCopyTimerRef.current = setTimeout(() => {
          if (isMountedRef.current) setPathCopyFeedback(IDLE_COPY_FEEDBACK)
        }, 1_600)
      },
      () => {
        if (isMountedRef.current) setPathCopyFeedback(IDLE_COPY_FEEDBACK)
      }
    )
  }, [normalizedSelectedPath])

  const handleCopyContent = React.useCallback((): void => {
    if (
      !activePreviewKey ||
      activePreviewState.status !== 'ready' ||
      activePreviewState.data.isBinary
    ) {
      return
    }
    const clipboard = navigator.clipboard
    if (!clipboard?.writeText) return
    const copiedContentKey = activePreviewKey
    void clipboard.writeText(activePreviewState.data.text).then(
      () => {
        if (!isMountedRef.current) return
        setContentCopyFeedback({ key: copiedContentKey, active: true })
        if (contentCopyTimerRef.current) clearTimeout(contentCopyTimerRef.current)
        contentCopyTimerRef.current = setTimeout(() => {
          if (isMountedRef.current) setContentCopyFeedback(IDLE_COPY_FEEDBACK)
        }, 1_600)
      },
      () => {
        if (isMountedRef.current) setContentCopyFeedback(IDLE_COPY_FEEDBACK)
      }
    )
  }, [activePreviewKey, activePreviewState])

  if (!projectId) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-10 text-center">
        <FolderTreeIcon aria-hidden="true" className="mb-2.5 size-5 text-text-tertiary/55" />
        <p className="text-[13px] font-medium text-text-primary">No workspace bound</p>
        <p className="mt-1 max-w-xs text-xs text-text-tertiary">
          Bind a workspace to browse project files.
        </p>
      </div>
    )
  }

  const isTreeBusy =
    activeTreeState.status === 'loading' ||
    (activeTreeState.status === 'ready' && activeTreeState.isRefreshing)
  const isMac = window.api?.windowControls?.platform === 'darwin'
  const findShortcutHint = isMac ? '⌘F' : 'Ctrl+F'

  const renderPreviewPane = (showBackButton: boolean): React.JSX.Element => {
    if (normalizedSelectedPath === null) {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center bg-code-body px-6 py-10 text-center">
          <FileCode2Icon aria-hidden="true" className="mb-2.5 size-5 text-text-tertiary/55" />
          <p className="text-[13px] font-medium text-text-primary">Select a file to inspect</p>
          <p className="mt-1 max-w-xs text-xs text-text-tertiary">
            Choose a file from the tree or press Enter to view its contents.
          </p>
        </div>
      )
    }

    const selectedSplit = splitDisplayPath(normalizedSelectedPath)
    const isPathCopied = pathCopyFeedback.active && pathCopyFeedback.key === normalizedSelectedPath
    const isContentCopied =
      contentCopyFeedback.active && contentCopyFeedback.key === activePreviewKey
    const isBinaryPreview =
      activePreviewState.status === 'ready' && activePreviewState.data.isBinary
    const canCopyContent = activePreviewState.status === 'ready' && !isBinaryPreview
    const openExternalLabel = externalEditorLabel
      ? `Open in ${externalEditorLabel}`
      : 'Open in editor'
    const readyPreview = activePreviewState.status === 'ready' ? activePreviewState.data : null
    const hasStatusNotice =
      readyPreview !== null && (readyPreview.redactedSecretsCount > 0 || readyPreview.truncated)

    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface-primary">
        <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border-hairline px-2">
          {showBackButton ? (
            <IconTooltipButton
              className="size-6 shrink-0 rounded-md text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none"
              icon={<ChevronLeftIcon aria-hidden="true" className="size-3" />}
              ink={false}
              label="Back to files"
              onClick={handleClosePreview}
              size="icon-xs"
              tooltip="Back to files"
              type="button"
            />
          ) : null}

          <button
            aria-label={
              isPathCopied
                ? `Copied path: ${normalizedSelectedPath}`
                : `Copy path: ${normalizedSelectedPath}`
            }
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 overflow-hidden rounded-md px-1 py-0.5 text-left transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none"
            onClick={handleCopyPath}
            title={isPathCopied ? 'Copied path' : normalizedSelectedPath}
            type="button"
          >
            <FileTypeIcon fileName={selectedSplit.fileName} />
            <span className="max-w-full shrink-0 truncate text-xs font-medium text-text-primary">
              {selectedSplit.fileName}
            </span>
            {isPathCopied ? (
              <span className="shrink-0 text-[11px] font-medium text-success">Copied</span>
            ) : selectedSplit.directory ? (
              <span className="min-w-0 flex-1 truncate text-[11px] text-text-tertiary">
                {selectedSplit.directory}
              </span>
            ) : null}
          </button>

          <div className="flex shrink-0 items-center gap-0.5">
            {readyPreview ? (
              <span className="mr-1 text-[11px] text-text-tertiary tabular-nums">
                {formatByteSize(readyPreview.rawBytes)}
              </span>
            ) : null}

            <IconTooltipButton
              aria-pressed={findOpen}
              className="size-6 rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary aria-pressed:bg-surface-active aria-pressed:text-text-primary motion-reduce:transition-none"
              disabled={!canCopyContent}
              icon={<SearchIcon aria-hidden="true" className="size-3" />}
              ink={false}
              label={findOpen ? 'Close find in file' : 'Find in file'}
              onClick={() => handleFindOpenChange(!findOpen)}
              size="icon-xs"
              tooltip={`Find in file (${findShortcutHint})`}
              type="button"
            />

            <IconTooltipButton
              aria-pressed={wrapLines}
              className="size-6 rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary aria-pressed:bg-surface-active aria-pressed:text-text-primary motion-reduce:transition-none"
              disabled={isBinaryPreview}
              icon={<WrapTextIcon aria-hidden="true" className="size-3" />}
              ink={false}
              label={wrapLines ? 'Disable word wrap' : 'Toggle word wrap'}
              onClick={() => setWrapLines((prev) => !prev)}
              size="icon-xs"
              tooltip={wrapLines ? 'Disable word wrap' : 'Toggle word wrap'}
              type="button"
            />

            <IconTooltipButton
              className="size-6 rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none"
              disabled={!canCopyContent}
              icon={
                isContentCopied ? (
                  <CheckIcon aria-hidden="true" className="size-3 text-success" />
                ) : (
                  <CopyIcon aria-hidden="true" className="size-3" />
                )
              }
              ink={false}
              label={isContentCopied ? 'Copied file content' : 'Copy file content'}
              onClick={handleCopyContent}
              size="icon-xs"
              tooltip={isContentCopied ? 'Copied' : 'Copy file content'}
              type="button"
            />

            {onOpenExternalFile ? (
              <IconTooltipButton
                className="size-6 rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none"
                icon={<ExternalLinkIcon aria-hidden="true" className="size-3" />}
                ink={false}
                label={openExternalLabel}
                onClick={() => onOpenExternalFile(normalizedSelectedPath)}
                size="icon-xs"
                tooltip={openExternalLabel}
                type="button"
              />
            ) : null}
          </div>
        </div>

        {hasStatusNotice && readyPreview ? (
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border-hairline bg-surface-well/50 px-3 py-1.5 text-[11px] text-text-secondary">
            {readyPreview.redactedSecretsCount > 0 ? (
              <span className="inline-flex items-center gap-1.5 text-warning">
                <AlertTriangleIcon aria-hidden="true" className="size-3 shrink-0" />
                <span>
                  Redacted {readyPreview.redactedSecretsCount} potential{' '}
                  {readyPreview.redactedSecretsCount === 1 ? 'secret' : 'secrets'}.
                </span>
              </span>
            ) : null}
            {readyPreview.truncated ? (
              <span className="inline-flex items-center gap-1.5">
                {readyPreview.redactedSecretsCount === 0 ? (
                  <AlertTriangleIcon aria-hidden="true" className="size-3 shrink-0 text-warning" />
                ) : null}
                <span>Preview truncated to 64 KiB.</span>
              </span>
            ) : null}
          </div>
        ) : null}

        {activePreviewState.status === 'idle' || activePreviewState.status === 'loading' ? (
          <div className="min-h-0 flex-1 overflow-auto bg-code-body">
            <PreviewLoadingSkeleton />
          </div>
        ) : activePreviewState.status === 'error' ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 py-10 text-center">
            <AlertTriangleIcon aria-hidden="true" className="size-5 text-warning" />
            <p className="text-[13px] font-medium text-text-primary">Could not open file</p>
            <p className="max-w-xs text-xs text-text-tertiary">{activePreviewState.message}</p>
            <Button
              ink={false}
              onClick={handleRetryPreview}
              size="xs"
              type="button"
              variant="outline"
            >
              Retry
            </Button>
          </div>
        ) : activePreviewState.data.isBinary ? (
          <div
            aria-label={`File preview for ${activePreviewState.data.path}`}
            className="flex min-h-0 flex-1 flex-col items-center justify-center bg-code-body px-6 py-10 text-center focus-visible:outline-2 focus-visible:outline-ring"
            role="region"
            tabIndex={0}
          >
            <FileTypeIcon
              className="mb-2.5 size-5 text-text-tertiary/55"
              fileName={selectedSplit.fileName}
            />
            <p className="text-[13px] font-medium text-text-primary">
              Binary file preview is not available.
            </p>
            <p className="mt-1 text-xs text-text-tertiary tabular-nums">
              {formatByteSize(activePreviewState.data.rawBytes)}
            </p>
          </div>
        ) : (
          <WorkspaceCodeViewer
            ariaLabel={`File preview for ${activePreviewState.data.path}`}
            code={activePreviewState.data.text}
            findOpen={findOpen}
            language={
              activePreviewState.data.language ?? getToolCodeLanguage(activePreviewState.data.path)
            }
            onFindOpenChange={handleFindOpenChange}
            wrapLines={wrapLines}
          />
        )}
      </div>
    )
  }

  const renderTreePane = (className?: string): React.JSX.Element => (
    <div className={cn('flex min-h-0 flex-col bg-surface-primary', className)}>
      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-border-hairline px-2.5">
        <div className="relative min-w-0 flex-1">
          <SearchIcon
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-text-tertiary"
          />
          <Input
            aria-label="Search workspace files"
            maxLength={1024}
            className="h-7 border-transparent bg-surface-well/70 pr-6 pl-7 text-xs shadow-none placeholder:text-text-tertiary hover:bg-surface-well focus-visible:border-border-default focus-visible:bg-surface-primary"
            ink={false}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="Filter files..."
            type="text"
            value={searchQuery}
          />
          {searchQuery.length > 0 ? (
            <button
              aria-label="Clear file search"
              className="absolute top-1/2 right-1 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none"
              onClick={() => setSearchQuery('')}
              type="button"
            >
              <XIcon aria-hidden="true" className="size-3" />
            </button>
          ) : null}
        </div>

        <button
          aria-pressed={filterMode === 'touched'}
          className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 aria-pressed:bg-surface-active aria-pressed:text-text-primary motion-reduce:transition-none"
          onClick={() => setFilterMode((prev) => (prev === 'touched' ? 'all' : 'touched'))}
          type="button"
        >
          <span>Touched</span>
          {touchedMatchCount > 0 ? (
            <span className="text-[11px] tabular-nums text-text-tertiary">{touchedMatchCount}</span>
          ) : null}
        </button>

        <IconTooltipButton
          className="size-6 shrink-0 rounded-md text-text-tertiary transition-colors hover:bg-surface-hover hover:text-text-primary motion-reduce:transition-none"
          disabled={isTreeBusy}
          icon={
            <RefreshCwIcon
              aria-hidden="true"
              className={cn('size-3', isTreeBusy && 'animate-spin motion-reduce:animate-none')}
            />
          }
          ink={false}
          label="Refresh files"
          onClick={handleRefresh}
          size="icon-xs"
          tooltip="Refresh files"
          type="button"
        />
      </div>

      {activeTreeState.status === 'ready' && activeTreeState.data.truncated ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-border-hairline bg-surface-well/50 px-3 py-1.5 text-[11px] text-text-secondary">
          <AlertTriangleIcon aria-hidden="true" className="size-3 shrink-0 text-warning" />
          <span>
            {isFlatListMode
              ? `Showing the first ${entries.length} matches. Refine your search.`
              : 'Partial tree. Search to include deeper folders and files outside this list.'}
          </span>
        </div>
      ) : null}

      <div
        aria-label="Workspace file tree"
        className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5 focus-visible:outline-2 focus-visible:outline-ring"
        role="region"
        tabIndex={0}
      >
        {activeTreeState.status === 'idle' || activeTreeState.status === 'loading' ? (
          <TreeLoadingSkeleton />
        ) : activeTreeState.status === 'error' ? (
          <div className="flex min-h-full flex-col items-center justify-center gap-2 px-6 py-10 text-center">
            <AlertTriangleIcon aria-hidden="true" className="size-5 text-warning" />
            <p className="text-[13px] font-medium text-text-primary">Could not load files</p>
            <p className="max-w-xs text-xs text-text-tertiary">{activeTreeState.message}</p>
            <Button ink={false} onClick={handleRefresh} size="xs" type="button" variant="outline">
              Retry
            </Button>
          </div>
        ) : visibleEntries.length === 0 ? (
          <div className="flex min-h-full flex-col items-center justify-center px-6 py-10 text-center">
            {trimmedQuery ? (
              <SearchIcon aria-hidden="true" className="mb-2.5 size-5 text-text-tertiary/55" />
            ) : (
              <FolderTreeIcon aria-hidden="true" className="mb-2.5 size-5 text-text-tertiary/55" />
            )}
            <p className="text-[13px] font-medium text-text-primary">
              {trimmedQuery
                ? 'No matching files'
                : filterMode === 'touched'
                  ? 'No touched files yet'
                  : 'Empty workspace'}
            </p>
            <p className="mt-1 max-w-xs text-xs text-text-tertiary">
              {trimmedQuery
                ? 'Try a different filename or clear the search filter.'
                : filterMode === 'touched'
                  ? 'Files created, edited, or read in this chat appear here.'
                  : 'This workspace has no files to display.'}
            </p>
          </div>
        ) : (
          <ul
            ref={treeListRef}
            aria-label="Workspace files"
            role="tree"
            onKeyDown={handleTreeKeyDown}
          >
            {visibleEntries.map((entry) => {
              if (entry.kind === 'directory') {
                const expanded = isDirectoryExpanded(entry)
                return (
                  <li
                    aria-expanded={expanded}
                    aria-level={isFlatListMode ? 1 : entry.depth + 1}
                    key={entry.path}
                    role="treeitem"
                  >
                    <button
                      aria-expanded={expanded}
                      className="relative flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-xs text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none"
                      data-tree-path={entry.path}
                      onClick={() => handleToggleDirectory(entry)}
                      onFocus={() => setFocusedTreePath(entry.path)}
                      style={{ paddingLeft: `${entry.depth * 12 + 6}px` }}
                      type="button"
                    >
                      {renderIndentGuides(entry.depth)}
                      <ChevronRightIcon
                        aria-hidden="true"
                        className={cn(
                          'size-3 shrink-0 text-text-tertiary transition-transform duration-150 motion-reduce:transition-none',
                          expanded && 'rotate-90'
                        )}
                      />
                      {expanded ? (
                        <FolderOpenIcon
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-text-tertiary"
                        />
                      ) : (
                        <FolderIcon
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-text-tertiary"
                        />
                      )}
                      <span className="min-w-0 flex-1 truncate font-medium">{entry.name}</span>
                    </button>
                  </li>
                )
              }

              const touchKind = normalizedTouchedMap.get(entry.path)
              const touchMeta = touchKind ? TOUCH_KIND_META[touchKind] : null
              const split = isFlatListMode ? splitDisplayPath(entry.path) : null
              const isSelectedFile = entry.path === normalizedSelectedPath

              return (
                <li
                  aria-level={isFlatListMode ? 1 : entry.depth + 1}
                  aria-selected={isSelectedFile}
                  key={entry.path}
                  role="treeitem"
                >
                  <button
                    aria-current={isSelectedFile ? 'true' : undefined}
                    className={cn(
                      'relative flex h-7 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 motion-reduce:transition-none',
                      isSelectedFile
                        ? 'bg-surface-active text-text-primary'
                        : 'text-text-secondary hover:bg-surface-hover hover:text-text-primary'
                    )}
                    data-tree-path={entry.path}
                    onClick={() => onSelectFilePath(entry.path)}
                    onFocus={() => setFocusedTreePath(entry.path)}
                    style={{
                      paddingLeft: isFlatListMode ? '8px' : `${entry.depth * 12 + 24}px`
                    }}
                    type="button"
                  >
                    {isFlatListMode ? null : renderIndentGuides(entry.depth)}
                    <FileTypeIcon fileName={split ? split.fileName : entry.name} />
                    {split && split.directory ? (
                      <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
                        <span
                          className="max-w-[65%] shrink-0 truncate font-medium text-text-primary"
                          title={entry.path}
                        >
                          {split.fileName}
                        </span>
                        <span
                          className="min-w-0 flex-1 truncate text-[11px] text-text-tertiary"
                          title={split.directory}
                        >
                          {split.directory}
                        </span>
                      </span>
                    ) : (
                      <span
                        className="min-w-0 flex-1 truncate font-medium text-text-primary"
                        title={entry.path}
                      >
                        {split ? split.fileName : entry.name}
                      </span>
                    )}
                    {touchMeta ? (
                      <span
                        aria-label={touchMeta.label}
                        className={cn(
                          'shrink-0 px-1 font-mono text-[11px] font-medium tabular-nums',
                          touchMeta.colorClass
                        )}
                        title={touchMeta.label}
                      >
                        {touchMeta.glyph}
                      </span>
                    ) : null}
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )

  // Adaptive Split View (>= 600px): persistent 210px file tree + right code viewer.
  if (isSplitLayout) {
    return (
      <div
        ref={rootRef}
        className="flex min-h-0 flex-1 overflow-hidden bg-surface-primary"
        data-layout="split"
      >
        {renderTreePane('w-[210px] shrink-0 border-r border-border-hairline')}
        {renderPreviewPane(false)}
      </div>
    )
  }

  // Push Mode (< 600px): full-height Read Mode or Browse Mode.
  return (
    <div
      ref={rootRef}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface-primary"
      data-layout="push"
    >
      {normalizedSelectedPath !== null ? renderPreviewPane(true) : renderTreePane('flex-1')}
    </div>
  )
}

export { FilesTab, type FilesTabProps, SPLIT_VIEW_WIDTH_THRESHOLD }

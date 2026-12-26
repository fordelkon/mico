import type { WorkspaceFileEntry } from '@shared/ipc/schemas/workspace-inspector'
import * as React from 'react'
import { type ChatFileTouchKind, normalizeWorkspaceRelativePath } from './chat-file-activity'
import {
  type FilesFilterMode,
  type PreviewState,
  type TreeState,
  useFilesData
} from './use-files-data'

type CopyFeedback = {
  readonly key: string
  readonly active: boolean
}

type ScopedDirOverrides = {
  readonly projectId: string | null
  readonly map: ReadonlyMap<string, boolean>
}

const SPLIT_VIEW_WIDTH_THRESHOLD = 600
const EMPTY_FILE_ENTRIES: readonly WorkspaceFileEntry[] = []
const EMPTY_DIR_OVERRIDES: ReadonlyMap<string, boolean> = new Map()
const IDLE_COPY_FEEDBACK: CopyFeedback = { key: '', active: false }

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

type UseFilesTabOptions = {
  readonly projectId: string | null
  readonly projectRootPath?: string | null
  readonly touchedPaths: ReadonlyMap<string, ChatFileTouchKind>
  readonly selectedFilePath: string | null
  readonly onSelectFilePath: (path: string | null) => void
  readonly isResponding?: boolean
  readonly dockWidth?: number
  readonly rootRef: React.RefObject<HTMLDivElement | null>
  readonly treeListRef: React.RefObject<HTMLUListElement | null>
}

function useFilesTab({
  projectId,
  projectRootPath,
  touchedPaths,
  selectedFilePath,
  onSelectFilePath,
  isResponding = false,
  dockWidth,
  rootRef,
  treeListRef
}: UseFilesTabOptions) {
  const [searchQuery, setSearchQuery] = React.useState('')
  const [filterMode, setFilterMode] = React.useState<FilesFilterMode>('all')
  const [wrapLines, setWrapLines] = React.useState(false)
  const [findState, setFindState] = React.useState<{
    readonly path: string | null
    readonly open: boolean
  }>({ path: null, open: false })
  const [observedWidth, setObservedWidth] = React.useState<number | null>(null)
  const [focusedTreePath, setFocusedTreePath] = React.useState<string | null>(null)
  const [pathCopyFeedback, setPathCopyFeedback] = React.useState<CopyFeedback>(IDLE_COPY_FEEDBACK)
  const [contentCopyFeedback, setContentCopyFeedback] =
    React.useState<CopyFeedback>(IDLE_COPY_FEEDBACK)
  const [scopedDirOverrides, setScopedDirOverrides] = React.useState<ScopedDirOverrides>({
    projectId: null,
    map: new Map()
  })

  const isMountedRef = React.useRef(true)
  const pathCopyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const contentCopyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(() => {
    isMountedRef.current = true
    return () => {
      isMountedRef.current = false
      if (pathCopyTimerRef.current) clearTimeout(pathCopyTimerRef.current)
      if (contentCopyTimerRef.current) clearTimeout(contentCopyTimerRef.current)
    }
  }, [])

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
      if (first) updateWidth(first.contentRect.width)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [projectId, rootRef])

  const effectiveContainerWidth =
    observedWidth !== null && observedWidth > 0 ? observedWidth : (dockWidth ?? 0)
  const isSplitLayout = effectiveContainerWidth >= SPLIT_VIEW_WIDTH_THRESHOLD

  const normalizedTouchedMap = React.useMemo(
    () => normalizeTouchedPathsMap(touchedPaths, projectRootPath),
    [projectRootPath, touchedPaths]
  )

  const trimmedQuery = searchQuery.trim().toLowerCase()
  const isFlatListMode = trimmedQuery.length > 0 || filterMode === 'touched'

  const {
    activeTreeState,
    activePreviewKey,
    activePreviewState,
    handleRefresh,
    handleRetryPreview
  } = useFilesData({
    projectId,
    normalizedSelectedPath,
    normalizedTouchedMap,
    trimmedQuery,
    filterMode,
    isFlatListMode,
    isResponding
  })

  const dirOverrides = React.useMemo(
    (): ReadonlyMap<string, boolean> =>
      projectId && scopedDirOverrides.projectId === projectId
        ? scopedDirOverrides.map
        : EMPTY_DIR_OVERRIDES,
    [projectId, scopedDirOverrides]
  )

  const entries =
    activeTreeState.status === 'ready' ? activeTreeState.data.entries : EMPTY_FILE_ENTRIES

  const touchedMatchCount = React.useMemo((): number => {
    let count = 0
    for (const entry of entries) {
      if (entry.kind === 'file' && normalizedTouchedMap.has(entry.path)) count += 1
    }
    return count
  }, [entries, normalizedTouchedMap])

  const dirEntryByPath = React.useMemo((): ReadonlyMap<string, WorkspaceFileEntry> => {
    const map = new Map<string, WorkspaceFileEntry>()
    for (const entry of entries) {
      if (entry.kind === 'directory') map.set(entry.path, entry)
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
      for (const ancestorPath of getAncestorDirectories(entry.path)) {
        const ancestorDir = dirEntryByPath.get(ancestorPath)
        if (ancestorDir && !isDirectoryExpanded(ancestorDir)) return false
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

  const focusTreeEntry = React.useCallback(
    (path: string): void => {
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
    },
    [treeListRef]
  )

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
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        const prevEntry = visibleEntries[Math.max(0, currentIndex - 1)]
        if (prevEntry) focusTreeEntry(prevEntry.path)
      } else if (event.key === 'Home') {
        event.preventDefault()
        if (visibleEntries[0]) focusTreeEntry(visibleEntries[0].path)
      } else if (event.key === 'End') {
        event.preventDefault()
        const last = visibleEntries[visibleEntries.length - 1]
        if (last) focusTreeEntry(last.path)
      } else if (event.key === 'ArrowRight' && currentEntry.kind === 'directory') {
        event.preventDefault()
        if (!isDirectoryExpanded(currentEntry)) {
          setDirectoryExpanded(currentEntry, true)
        } else {
          const nextEntry = visibleEntries[currentIndex + 1]
          if (nextEntry && nextEntry.depth > currentEntry.depth) focusTreeEntry(nextEntry.path)
        }
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault()
        if (currentEntry.kind === 'directory' && isDirectoryExpanded(currentEntry)) {
          setDirectoryExpanded(currentEntry, false)
        } else if (!isFlatListMode) {
          const ancestors = getAncestorDirectories(currentEntry.path)
          const parentPath = ancestors[ancestors.length - 1]
          if (parentPath && visibleEntries.some((item) => item.path === parentPath)) {
            focusTreeEntry(parentPath)
          }
        }
      } else if (event.key === 'Enter') {
        event.preventDefault()
        if (currentEntry.kind === 'directory') handleToggleDirectory(currentEntry)
        else onSelectFilePath(currentEntry.path)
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

  const handleClosePreview = React.useCallback((): void => {
    onSelectFilePath(null)
  }, [onSelectFilePath])

  const handleCopyPath = React.useCallback((): void => {
    if (!normalizedSelectedPath || !navigator.clipboard?.writeText) return
    const copiedPathKey = normalizedSelectedPath
    void navigator.clipboard.writeText(copiedPathKey).then(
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
      activePreviewState.data.isBinary ||
      !navigator.clipboard?.writeText
    ) {
      return
    }
    const copiedContentKey = activePreviewKey
    void navigator.clipboard.writeText(activePreviewState.data.text).then(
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

  return {
    searchQuery,
    setSearchQuery,
    trimmedQuery,
    filterMode,
    setFilterMode,
    wrapLines,
    setWrapLines,
    findOpen,
    handleFindOpenChange,
    isSplitLayout,
    normalizedSelectedPath,
    normalizedTouchedMap,
    activeTreeState,
    activePreviewKey,
    activePreviewState,
    entries,
    visibleEntries,
    touchedMatchCount,
    isFlatListMode,
    isDirectoryExpanded,
    setFocusedTreePath,
    handleToggleDirectory,
    handleTreeKeyDown,
    handleRefresh,
    handleRetryPreview,
    handleClosePreview,
    handleCopyPath,
    handleCopyContent,
    pathCopyFeedback,
    contentCopyFeedback
  }
}

export {
  type CopyFeedback,
  type FilesFilterMode,
  type PreviewState,
  SPLIT_VIEW_WIDTH_THRESHOLD,
  type TreeState,
  useFilesTab
}

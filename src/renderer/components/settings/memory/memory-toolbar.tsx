import {
  Button,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  RadioSelect,
  Spinner
} from '@mico/ui'
import { Pin, Plus, Search, ShieldCheck, X } from 'lucide-react'
import type * as React from 'react'

import {
  type CategoryFilter,
  categoryFilterOptions,
  type ScopeFilter,
  scopeFilterOptions
} from './memory-constants'

interface MemoryToolbarProps {
  totalMemories: number
  query: string
  scope: ScopeFilter
  category: CategoryFilter
  pinnedOnly: boolean
  linkedRecordsCount: number
  busy: boolean
  verifyingDrift: boolean
  pageCurrent: boolean
  hasMore: boolean
  refreshButton: React.ReactNode
  onQueryChange: (value: string) => void
  onScopeChange: (value: ScopeFilter) => void
  onCategoryChange: (value: CategoryFilter) => void
  onTogglePinnedOnly: () => void
  onVerifyDrift: () => void
  onAddMemory: () => void
}

function MemoryToolbar({
  totalMemories,
  query,
  scope,
  category,
  pinnedOnly,
  linkedRecordsCount,
  busy,
  verifyingDrift,
  pageCurrent,
  hasMore,
  refreshButton,
  onQueryChange,
  onScopeChange,
  onCategoryChange,
  onTogglePinnedOnly,
  onVerifyDrift,
  onAddMemory
}: MemoryToolbarProps): React.JSX.Element {
  const showFilters =
    totalMemories > 0 || query || scope !== 'all' || category !== 'all' || pinnedOnly

  return (
    <div className="flex flex-wrap items-center justify-between gap-2.5">
      {showFilters ? (
        <div
          aria-label="Filter memories"
          className="flex min-w-0 flex-1 flex-wrap items-center gap-2"
          role="search"
        >
          <InputGroup
            className="h-8 min-w-0 flex-1 basis-44 border-border-subtle bg-surface-primary shadow-none"
            ink={false}
          >
            <InputGroupAddon>
              <Search aria-hidden="true" className="size-3.5 text-text-tertiary" />
            </InputGroupAddon>
            <InputGroupInput
              aria-label="Search memories"
              onChange={(event) => onQueryChange(event.target.value)}
              placeholder="Search memories…"
              value={query}
            />
            {query ? (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  aria-label="Clear search"
                  onClick={() => onQueryChange('')}
                  size="icon-xs"
                >
                  <X aria-hidden="true" className="size-3" />
                </InputGroupButton>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
          <RadioSelect<ScopeFilter>
            aria-label="Filter by scope"
            ink={false}
            onValueChange={onScopeChange}
            options={scopeFilterOptions}
            value={scope}
          />
          <RadioSelect<CategoryFilter>
            aria-label="Filter by category"
            ink={false}
            onValueChange={onCategoryChange}
            options={categoryFilterOptions}
            value={category}
          />
          <Button
            aria-pressed={pinnedOnly}
            className={
              pinnedOnly
                ? 'border-brand-border bg-brand-surface text-brand hover:bg-brand-surface'
                : 'bg-surface-primary'
            }
            ink={false}
            onClick={onTogglePinnedOnly}
            size="sm"
            type="button"
            variant="outline"
          >
            <Pin aria-hidden="true" className="size-3.5" />
            Pinned
          </Button>
        </div>
      ) : (
        <div />
      )}
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {linkedRecordsCount > 0 ? (
          <Button
            disabled={busy || verifyingDrift || !pageCurrent}
            ink={false}
            onClick={onVerifyDrift}
            size="sm"
            title={hasMore ? 'Checks linked files across currently loaded pages only.' : undefined}
            type="button"
            variant="outline"
          >
            {verifyingDrift ? <Spinner /> : <ShieldCheck aria-hidden="true" className="size-3.5" />}
            Check linked files
          </Button>
        ) : null}
        {refreshButton}
        {totalMemories > 0 || scope !== 'all' || !pageCurrent ? (
          <Button disabled={busy} ink={true} onClick={onAddMemory} size="sm" type="button">
            <Plus aria-hidden="true" />
            Add memory
          </Button>
        ) : null}
      </div>
    </div>
  )
}

export { MemoryToolbar }

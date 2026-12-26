import type { PermissionResponse } from '@mico/protocol'
import { Button, Kbd } from '@mico/ui'
import { PencilIcon } from 'lucide-react'
import type * as React from 'react'

type ToolPermissionActionsProps = {
  approvalId: string
  editing: boolean
  submitting: boolean
  isDangerous: boolean
  canEditInput: boolean
  persistentAllowLabel?: string
  showShortcuts?: boolean
  showScopeShortcut: boolean
  modSymbol: string
  onDeny: () => void
  onBeginEdit: () => void
  onCancelEdit: () => void
  onSubmitModified: () => void
  onSubmitPersistentAllow?: () => void
  onSubmitResponse: (response: PermissionResponse) => Promise<void>
}

function ToolPermissionActions({
  approvalId,
  editing,
  submitting,
  isDangerous,
  canEditInput,
  persistentAllowLabel,
  showShortcuts = true,
  showScopeShortcut,
  modSymbol,
  onDeny,
  onBeginEdit,
  onCancelEdit,
  onSubmitModified,
  onSubmitPersistentAllow,
  onSubmitResponse
}: ToolPermissionActionsProps): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-hairline pt-3">
      {editing ? (
        <>
          <Button
            aria-keyshortcuts={showShortcuts ? 'Escape' : undefined}
            className="gap-1.5 rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            disabled={submitting}
            ink={false}
            onClick={onCancelEdit}
            size="sm"
            type="button"
            variant="ghost"
          >
            <span>Cancel edit</span>
            {showShortcuts && (
              <Kbd
                aria-hidden="true"
                className="h-4 min-w-4 bg-surface-well px-1 text-[10px] font-normal text-text-tertiary"
                ink={false}
              >
                Esc
              </Kbd>
            )}
          </Button>
          <Button
            aria-keyshortcuts={showShortcuts ? 'Control+Enter Meta+Enter' : undefined}
            className="ml-auto gap-1.5 rounded-lg shadow-xs"
            disabled={submitting}
            ink={false}
            onClick={onSubmitModified}
            size="sm"
            type="button"
            variant={isDangerous ? 'destructive' : 'default'}
          >
            <span>Apply & allow</span>
            {showShortcuts && (
              <Kbd
                aria-hidden="true"
                className={
                  isDangerous
                    ? 'h-4 min-w-4 bg-danger/15 px-1 text-[10px] font-normal text-danger'
                    : 'h-4 min-w-4 bg-primary-foreground/15 px-1 text-[10px] font-normal text-primary-foreground/85'
                }
                ink={false}
              >
                {modSymbol}↵
              </Kbd>
            )}
          </Button>
        </>
      ) : (
        <>
          <Button
            aria-keyshortcuts={showShortcuts ? 'Escape' : undefined}
            className="gap-1.5 rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            disabled={submitting}
            ink={false}
            onClick={onDeny}
            size="sm"
            type="button"
            variant="ghost"
          >
            <span>Deny</span>
            {showShortcuts && (
              <Kbd
                aria-hidden="true"
                className="h-4 min-w-4 bg-surface-well px-1 text-[10px] font-normal text-text-tertiary"
                ink={false}
              >
                Esc
              </Kbd>
            )}
          </Button>
          <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            {canEditInput && (
              <Button
                aria-keyshortcuts={showShortcuts ? 'e' : undefined}
                className="gap-1.5 rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                disabled={submitting}
                ink={false}
                onClick={onBeginEdit}
                size="sm"
                type="button"
                variant="outline"
              >
                <PencilIcon aria-hidden="true" className="size-3" />
                <span>Edit</span>
                {showShortcuts && (
                  <Kbd
                    aria-hidden="true"
                    className="h-4 min-w-4 bg-surface-well px-1 text-[10px] font-normal text-text-tertiary"
                    ink={false}
                  >
                    E
                  </Kbd>
                )}
              </Button>
            )}
            {persistentAllowLabel && onSubmitPersistentAllow && (
              <Button
                aria-keyshortcuts={showScopeShortcut ? 'a' : undefined}
                className="gap-1.5 rounded-lg"
                disabled={submitting}
                ink={false}
                onClick={onSubmitPersistentAllow}
                size="sm"
                type="button"
                variant="outline"
              >
                <span>{persistentAllowLabel}</span>
                {showScopeShortcut && (
                  <Kbd
                    aria-hidden="true"
                    className="h-4 min-w-4 bg-surface-well px-1 text-[10px] font-normal text-text-tertiary"
                    ink={false}
                  >
                    A
                  </Kbd>
                )}
              </Button>
            )}
            <Button
              aria-keyshortcuts={
                showShortcuts ? (isDangerous ? 'Control+Enter Meta+Enter' : 'Enter') : undefined
              }
              className="gap-1.5 rounded-lg shadow-xs"
              disabled={submitting}
              ink={false}
              onClick={() => void onSubmitResponse({ approvalId, decision: 'allow' })}
              size="sm"
              type="button"
              variant={isDangerous ? 'destructive' : 'default'}
            >
              <span>Allow once</span>
              {showShortcuts && (
                <Kbd
                  aria-hidden="true"
                  className={
                    isDangerous
                      ? 'h-4 min-w-4 bg-danger/15 px-1 text-[10px] font-normal text-danger'
                      : 'h-4 min-w-4 bg-primary-foreground/15 px-1 text-[10px] font-normal text-primary-foreground/85'
                  }
                  ink={false}
                >
                  {isDangerous ? `${modSymbol}↵` : '↵'}
                </Kbd>
              )}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

export { ToolPermissionActions }

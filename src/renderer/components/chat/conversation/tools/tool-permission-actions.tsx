import type { PermissionResponse, ToolPermissionData } from '@mico/protocol'
import { Button, Kbd } from '@mico/ui'
import { PencilIcon } from 'lucide-react'
import type * as React from 'react'

type ToolPermissionActionsProps = {
  approvalId: string
  editing: boolean
  submitting: boolean
  isDangerous: boolean
  canEditInput: boolean
  suggestedRule: ToolPermissionData['suggestedSessionRule']
  modSymbol: string
  onDeny: () => void
  onBeginEdit: () => void
  onCancelEdit: () => void
  onSubmitModified: () => void
  onSubmitResponse: (response: PermissionResponse) => Promise<void>
}

function ToolPermissionActions({
  approvalId,
  editing,
  submitting,
  isDangerous,
  canEditInput,
  suggestedRule,
  modSymbol,
  onDeny,
  onBeginEdit,
  onCancelEdit,
  onSubmitModified,
  onSubmitResponse
}: ToolPermissionActionsProps): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-hairline pt-3">
      {editing ? (
        <>
          <Button
            aria-keyshortcuts="Escape"
            className="gap-1.5 rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            disabled={submitting}
            ink={false}
            onClick={onCancelEdit}
            size="sm"
            type="button"
            variant="ghost"
          >
            <span>Cancel edit</span>
            <Kbd
              aria-hidden="true"
              className="h-4 min-w-4 bg-surface-well px-1 text-[10px] font-normal text-text-tertiary"
              ink={false}
            >
              Esc
            </Kbd>
          </Button>
          <Button
            aria-keyshortcuts="Control+Enter Meta+Enter"
            className="ml-auto gap-1.5 rounded-lg shadow-xs"
            disabled={submitting}
            ink={false}
            onClick={onSubmitModified}
            size="sm"
            type="button"
            variant={isDangerous ? 'destructive' : 'default'}
          >
            <span>Apply & allow</span>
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
          </Button>
        </>
      ) : (
        <>
          <Button
            aria-keyshortcuts="Escape"
            className="gap-1.5 rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
            disabled={submitting}
            ink={false}
            onClick={onDeny}
            size="sm"
            type="button"
            variant="ghost"
          >
            <span>Deny</span>
            <Kbd
              aria-hidden="true"
              className="h-4 min-w-4 bg-surface-well px-1 text-[10px] font-normal text-text-tertiary"
              ink={false}
            >
              Esc
            </Kbd>
          </Button>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {canEditInput && (
              <Button
                aria-keyshortcuts="e"
                className="gap-1.5 rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                disabled={submitting}
                ink={false}
                onClick={onBeginEdit}
                size="sm"
                type="button"
                variant="outline"
              >
                <PencilIcon aria-hidden="true" className="size-3" />
                <span>Edit & allow</span>
                <Kbd
                  aria-hidden="true"
                  className="h-4 min-w-4 bg-surface-well px-1 text-[10px] font-normal text-text-tertiary"
                  ink={false}
                >
                  E
                </Kbd>
              </Button>
            )}
            {suggestedRule && (
              <Button
                aria-keyshortcuts="a"
                className="gap-1.5 rounded-lg"
                disabled={submitting}
                ink={false}
                onClick={() =>
                  void onSubmitResponse({
                    approvalId,
                    decision: 'allow_session_rule',
                    sessionRule: {
                      scope: suggestedRule.scope,
                      value: suggestedRule.value
                    }
                  })
                }
                size="sm"
                type="button"
                variant="outline"
              >
                <span>Allow in session</span>
                <Kbd
                  aria-hidden="true"
                  className="h-4 min-w-4 bg-surface-well px-1 text-[10px] font-normal text-text-tertiary"
                  ink={false}
                >
                  A
                </Kbd>
              </Button>
            )}
            <Button
              aria-keyshortcuts={isDangerous ? 'Control+Enter Meta+Enter' : 'Enter'}
              className="gap-1.5 rounded-lg shadow-xs"
              disabled={submitting}
              ink={false}
              onClick={() => void onSubmitResponse({ approvalId, decision: 'allow' })}
              size="sm"
              type="button"
              variant={isDangerous ? 'destructive' : 'default'}
            >
              <span>Allow once</span>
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
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

export { ToolPermissionActions }

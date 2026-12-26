import type { ApprovalGrant, ApprovalGrantMatcherKind, ApprovalGrantScope } from '@mico/protocol'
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
  Button
} from '@mico/ui'
import {
  loadApprovalGrants,
  revokeAllApprovalGrants,
  revokeApprovalGrant,
  useApprovalGrants
} from '@renderer/stores'
import { Trash2Icon } from 'lucide-react'
import * as React from 'react'

import { settingsEntityListClass } from '../settings-controls'
import { SettingsAlert, SettingsSectionCard } from '../settings-shell'

type ScopeBadgeSpec = {
  readonly label: string
  readonly variant: 'secondary' | 'outline' | 'warning'
}

function formatScopeBadge(scope: ApprovalGrantScope): ScopeBadgeSpec {
  switch (scope) {
    case 'turn':
      return { label: 'Turn', variant: 'secondary' }
    case 'session':
      return { label: 'Session', variant: 'secondary' }
    case 'workspace':
      return { label: 'Workspace', variant: 'outline' }
    case 'global':
      return { label: 'Global', variant: 'warning' }
  }
}

function formatMatcherKind(kind: ApprovalGrantMatcherKind): string {
  switch (kind) {
    case 'bash_prefix':
      return 'Shell prefix'
    case 'file_dir':
      return 'Directory'
    case 'mcp_tool':
      return 'MCP tool'
    case 'network_domain':
      return 'Network domain'
    case 'code_mode_edit_plan':
      return 'Code edit plan'
  }
}

function formatTimestamp(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    })
  } catch {
    return ''
  }
}

function GrantRow({
  grant,
  revoking,
  onRevoke
}: {
  grant: ApprovalGrant
  revoking: boolean
  onRevoke: (grantId: string) => void
}): React.JSX.Element {
  const scopeBadge = formatScopeBadge(grant.scope)
  const createdLabel = formatTimestamp(grant.createdAt)
  const expiresLabel = grant.expiresAt ? formatTimestamp(grant.expiresAt) : ''

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge ink={false} size="sm" variant={scopeBadge.variant}>
            {scopeBadge.label}
          </Badge>
          <span className="text-xs font-medium text-text-secondary">
            {formatMatcherKind(grant.matcherKind)}
          </span>
          <code className="max-w-full rounded bg-surface-well/75 px-1.5 py-0.5 font-mono text-xs wrap-anywhere text-text-primary">
            {grant.matcherValue}
          </code>
        </div>
        {(createdLabel || expiresLabel) && (
          <p className="text-[11px] text-text-tertiary">
            {createdLabel ? `Granted ${createdLabel}` : null}
            {createdLabel && expiresLabel ? ' · ' : null}
            {expiresLabel ? `Expires ${expiresLabel}` : null}
          </p>
        )}
      </div>
      <Button
        aria-label={`Revoke grant for ${grant.matcherValue}`}
        disabled={revoking}
        ink={false}
        onClick={() => onRevoke(grant.id)}
        size="xs"
        type="button"
        variant="outline"
      >
        Revoke
      </Button>
    </div>
  )
}

function PermissionsGrantsSection(): React.JSX.Element {
  const { grants, loading, loaded, error } = useApprovalGrants()
  const [revokingIds, setRevokingIds] = React.useState<ReadonlySet<string>>(() => new Set())
  const [revokingAll, setRevokingAll] = React.useState(false)
  const [confirmOpen, setConfirmOpen] = React.useState(false)

  React.useEffect(() => {
    void loadApprovalGrants()
  }, [])

  const handleRevoke = React.useCallback(async (grantId: string): Promise<void> => {
    setRevokingIds((current) => new Set(current).add(grantId))
    try {
      const revoked = await revokeApprovalGrant(grantId, 'Revoked in Settings')
      if (!revoked) await loadApprovalGrants()
    } catch {
      // Store surfaces the user-facing error message in snapshot.error.
    } finally {
      setRevokingIds((current) => {
        if (!current.has(grantId)) return current
        const next = new Set(current)
        next.delete(grantId)
        return next
      })
    }
  }, [])

  const handleRevokeAll = React.useCallback(async (): Promise<void> => {
    setRevokingAll(true)
    try {
      await revokeAllApprovalGrants({ reason: 'Revoked all in Settings' })
      setConfirmOpen(false)
    } catch {
      setConfirmOpen(false)
    } finally {
      setRevokingAll(false)
    }
  }, [])

  return (
    <>
      <SettingsSectionCard
        action={
          grants.length > 0 ? (
            <Button
              disabled={revokingAll || loading}
              ink={false}
              onClick={() => setConfirmOpen(true)}
              size="xs"
              type="button"
              variant="outline"
            >
              <Trash2Icon aria-hidden="true" className="size-3" />
              Revoke all
            </Button>
          ) : undefined
        }
        anchorId="settings-permissions-grants"
        contentClassName={grants.length > 0 ? settingsEntityListClass : 'px-4 py-4'}
        description={
          grants.length ? 'Revoke an approval to apply the current rules again.' : undefined
        }
        padded={false}
        title="Saved approvals"
      >
        {error ? (
          <div className={grants.length > 0 ? 'p-4' : 'pb-3'}>
            <SettingsAlert
              action={
                <Button
                  ink={false}
                  onClick={() => void loadApprovalGrants()}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  Reload approvals
                </Button>
              }
            >
              {error}
            </SettingsAlert>
          </div>
        ) : null}

        {grants.length > 0 ? (
          grants.map((grant) => (
            <GrantRow
              grant={grant}
              key={grant.id}
              onRevoke={(id) => void handleRevoke(id)}
              revoking={revokingAll || revokingIds.has(grant.id)}
            />
          ))
        ) : error ? null : loading || !loaded ? (
          <p className="text-xs text-text-tertiary">Loading approvals…</p>
        ) : (
          <p className="text-xs text-text-tertiary">No active approval grants.</p>
        )}
      </SettingsSectionCard>

      <AlertDialog onOpenChange={setConfirmOpen} open={confirmOpen}>
        <AlertDialogContent seed="revoke-all-approval-grants">
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke all saved approvals?</AlertDialogTitle>
            <AlertDialogDescription>
              Remove {grants.length} saved {grants.length === 1 ? 'approval' : 'approvals'}. Future
              requests will follow the current rules.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revokingAll} ink={false}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={revokingAll}
              ink={false}
              onClick={(event) => {
                event.preventDefault()
                void handleRevokeAll()
              }}
              variant="destructive"
            >
              Revoke all grants
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

export { PermissionsGrantsSection }

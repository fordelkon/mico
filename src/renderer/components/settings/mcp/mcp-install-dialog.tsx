import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Spinner
} from '@mico/ui'
import type {
  McpAvailableRuntimes,
  McpDiscovery,
  McpMarketplaceServer,
  McpSavedServer,
  McpServer
} from '@shared/ipc/schemas/mcp'
import {
  ArrowLeftIcon,
  CheckCircle2Icon,
  DownloadIcon,
  ExternalLinkIcon,
  SearchIcon,
  ServerIcon,
  SlidersHorizontalIcon
} from 'lucide-react'
import * as React from 'react'

import { SettingsAlert } from '../settings-shell'
import { InlineSecretCreator } from './inline-secret-creator'
import { buildMcpServerDraftFromMethod } from './mcp-install-draft'
import { McpInstallConfigureStep, McpInstallReviewStep } from './mcp-install-steps'
import { ToolAnnotationBadges, ToolInputSummaryDisclosure } from './mcp-tool-badges'
import { isSafeExternalUrl } from './mcp-validation'
import { useMcpInstallForm } from './use-mcp-install-form'

function McpInstallDialogBody({
  server,
  availableRuntimes,
  otherServersToolCount,
  onBusyChange,
  onClose,
  onInstalled,
  onCustomize
}: {
  server: McpMarketplaceServer
  availableRuntimes: McpAvailableRuntimes
  otherServersToolCount: number
  onBusyChange: (busy: boolean) => void
  onClose: () => void
  onInstalled: (servers: McpSavedServer[]) => void
  onCustomize: (draft: McpServer, discovery?: McpDiscovery) => void
}): React.JSX.Element {
  const form = useMcpInstallForm({
    server,
    availableRuntimes,
    otherServersToolCount,
    onBusyChange,
    onClose,
    onInstalled,
    onCustomize
  })

  return (
    <>
      <DialogHeader className="-mx-(--dialog-p) -mt-(--dialog-p) rounded-t-2xl border-b border-border-hairline bg-surface-well/70 px-(--dialog-p) pt-5 pb-4">
        <div className="flex items-start gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-border-subtle bg-surface-primary text-text-primary">
            <ServerIcon aria-hidden="true" className="size-5" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle className="font-serif text-lg font-semibold tracking-heading text-text-primary">
                {server.name}
              </DialogTitle>
              {server.verified ? (
                <Badge ink={false} size="sm" variant="secondary">
                  <CheckCircle2Icon aria-hidden="true" className="size-3" />
                  Verified
                </Badge>
              ) : null}
            </div>
            <DialogDescription className="text-xs leading-relaxed text-text-secondary">
              <span>by {server.author}</span>
              {server.description ? ` — ${server.description}` : ''}
            </DialogDescription>
            <div className="flex flex-wrap items-center gap-3 pt-1 text-[11px]">
              <span
                className={
                  form.step === 'configure'
                    ? 'font-semibold text-text-primary'
                    : 'text-text-tertiary'
                }
              >
                1. Configure
              </span>
              <span aria-hidden="true" className="text-text-tertiary">
                →
              </span>
              <span
                className={
                  form.step === 'review' ? 'font-semibold text-text-primary' : 'text-text-tertiary'
                }
              >
                2. Review &amp; Enable
              </span>
              {isSafeExternalUrl(server.url) && server.url ? (
                <a
                  className="ml-auto inline-flex items-center gap-1 font-medium text-brand hover:underline"
                  href={server.url}
                  rel="noreferrer"
                  target="_blank"
                >
                  View documentation
                  <ExternalLinkIcon aria-hidden="true" className="size-3" />
                </a>
              ) : null}
            </div>
          </div>
        </div>
      </DialogHeader>

      <DialogBody className="-mx-(--dialog-p) space-y-4 px-(--dialog-p) py-4">
        {form.step === 'configure' && form.activeMethod ? (
          <McpInstallConfigureStep
            activeMethod={form.activeMethod}
            availableRuntimes={availableRuntimes}
            busy={form.busy !== null}
            methodOptions={form.methodOptions}
            missingRuntimePrereqs={form.missingRuntimePrereqs}
            onParamChange={form.setParamValue}
            onSecretChange={form.setSecretId}
            onSecretCreated={form.handleSecretCreated}
            onSwitchMethod={form.switchMethod}
            optionalParams={form.optionalParams}
            paramValues={form.paramValues}
            requiredParams={form.requiredParams}
            secretIds={form.secretIds}
            secrets={form.secrets}
            server={server}
          />
        ) : null}

        {form.step === 'review' && form.discovery ? (
          <McpInstallReviewStep
            busy={form.busy !== null}
            canSelectMore={form.canSelectMore}
            discovery={form.discovery}
            filteredTools={form.filteredTools}
            hasReadOnlyTools={form.hasReadOnlyTools}
            onClearSelected={form.clearSelectedTools}
            onSelectAllFiltered={form.selectAllFiltered}
            onToggleReadOnly={form.toggleReadOnlyOnly}
            onToggleTool={form.toggleToolSelection}
            onToolQueryChange={form.setToolQuery}
            readOnlyOnly={form.readOnlyOnly}
            remainingQuota={form.remainingQuota}
            selectedTools={form.selectedTools}
            toolQuery={form.toolQuery}
          />
        ) : null}

        {form.error ? <SettingsAlert variant="destructive">{form.error}</SettingsAlert> : null}
      </DialogBody>

      <DialogFooter className="mt-0 items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {form.step === 'review' ? (
            <Button
              disabled={form.busy !== null}
              ink={false}
              onClick={() => {
                form.setStep('configure')
                form.clearError()
              }}
              size="sm"
              type="button"
              variant="outline"
            >
              <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
              Back
            </Button>
          ) : null}
          <Button
            disabled={form.busy !== null}
            ink={false}
            onClick={form.handleCustomize}
            size="sm"
            type="button"
            variant="ghost"
          >
            <SlidersHorizontalIcon aria-hidden="true" className="size-3.5" />
            Customize in full editor
          </Button>
        </div>
        <div className="flex items-center gap-2">
          <Button
            disabled={form.busy === 'save'}
            ink={false}
            onClick={form.busy === 'discover' ? form.cancelDiscovery : onClose}
            size="sm"
            type="button"
            variant="ghost"
          >
            {form.busy === 'discover' ? 'Cancel discovery' : 'Cancel'}
          </Button>
          {form.step === 'configure' ? (
            <Button
              disabled={form.busy !== null || !form.requiredFilled}
              ink={true}
              onClick={() => void form.handleDiscover()}
              size="sm"
              type="button"
            >
              {form.busy === 'discover' ? <Spinner /> : <SearchIcon aria-hidden="true" />}
              {form.busy === 'discover' ? 'Discovering…' : 'Discover & review tools'}
            </Button>
          ) : (
            <Button
              disabled={form.busy !== null}
              ink={true}
              onClick={() => void form.handleInstall()}
              size="sm"
              type="button"
            >
              {form.busy === 'save' ? <Spinner /> : <DownloadIcon aria-hidden="true" />}
              {form.busy === 'save' ? 'Installing…' : 'Install server'}
            </Button>
          )}
        </div>
      </DialogFooter>
    </>
  )
}

function McpInstallDialog({
  server,
  open,
  availableRuntimes,
  otherServersToolCount,
  onOpenChange,
  onInstalled,
  onCustomize
}: {
  server: McpMarketplaceServer | null
  open: boolean
  availableRuntimes: McpAvailableRuntimes
  otherServersToolCount: number
  onOpenChange: (open: boolean) => void
  onInstalled: (servers: McpSavedServer[]) => void
  onCustomize: (draft: McpServer, discovery?: McpDiscovery) => void
}): React.JSX.Element {
  const [dialogBusy, setDialogBusy] = React.useState(false)

  return (
    <Dialog
      onOpenChange={(nextOpen) => {
        if (dialogBusy) return
        onOpenChange(nextOpen)
      }}
      open={open}
    >
      <DialogContent className="flex max-h-[calc(100dvh-3rem)] min-h-0 flex-col gap-0 [--dialog-p:1.5rem] sm:max-w-xl">
        {open && server ? (
          <McpInstallDialogBody
            availableRuntimes={availableRuntimes}
            key={server.id}
            onBusyChange={setDialogBusy}
            onClose={() => onOpenChange(false)}
            onCustomize={onCustomize}
            onInstalled={onInstalled}
            otherServersToolCount={otherServersToolCount}
            server={server}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

export {
  InlineSecretCreator,
  McpInstallDialog,
  ToolAnnotationBadges,
  ToolInputSummaryDisclosure,
  buildMcpServerDraftFromMethod
}

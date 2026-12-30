import { Button, Field, FieldLabel, IconTooltipButton, Input, Spinner, Textarea } from '@mico/ui'
import type { McpSavedServer } from '@shared/ipc/schemas/mcp'
import { ArrowLeftIcon, CheckIcon, RefreshCwIcon } from 'lucide-react'
import * as React from 'react'

import { SettingsNumberInput, SettingsSegmentedControl } from '../settings-controls'
import { useSettingsNavigation } from '../settings-navigation'
import { SettingsRow } from '../settings-row'
import {
  SettingsAdvancedDisclosure,
  SettingsAlert,
  SettingsHelpTip,
  SettingsSectionCard
} from '../settings-shell'
import { McpBindingsSection } from './mcp-env-headers-editor'
import { CatalogChanges, McpEditorToolsCard } from './mcp-tool-list'
import { DEFAULT_MCP_TIMEOUT_MS, MAX_MCP_TIMEOUT_MS, MIN_MCP_TIMEOUT_MS } from './mcp-validation'
import { useMcpServerEditor } from './use-mcp-server-editor'

const transportOptions = [
  { value: 'http', label: 'HTTP' },
  { value: 'stdio', label: 'Local command' }
] as const

type ImportQueueBanner = {
  readonly current: number
  readonly total: number
  readonly hasNext: boolean
  readonly onSkip: () => void
  readonly onStop: () => void
}

function ServerEditor({
  initial,
  onClose,
  otherServersToolCount,
  importQueueBanner
}: {
  initial: McpSavedServer
  onClose: (servers?: McpSavedServer[]) => void
  otherServersToolCount: number
  importQueueBanner?: ImportQueueBanner
}): React.JSX.Element {
  const navigate = useSettingsNavigation()
  const editorRootRef = React.useRef<HTMLDivElement>(null)
  const editor = useMcpServerEditor({ initial, onClose, otherServersToolCount })
  const timeoutInputId = React.useId()
  const saveHintId = React.useId()
  const { draft, catalog, busy } = editor

  React.useLayoutEffect(() => {
    const scrollContainer = editorRootRef.current?.closest('.overflow-y-auto')
    if (scrollContainer instanceof HTMLElement) {
      scrollContainer.scrollTop = 0
    }
  }, [])

  return (
    <div className="space-y-5" ref={editorRootRef}>
      <div className="flex items-center gap-2">
        <IconTooltipButton
          className="rounded-lg text-text-secondary hover:bg-surface-hover hover:text-text-primary"
          disabled={busy !== undefined}
          icon={<ArrowLeftIcon aria-hidden="true" />}
          ink={false}
          label="Back to servers"
          onClick={() => onClose()}
          size="icon-sm"
          type="button"
        />
        <h2 className="font-serif text-lg font-semibold tracking-heading text-text-primary">
          {initial.discovery ? 'Edit server' : 'Add server'}
        </h2>
      </div>

      {importQueueBanner ? (
        <SettingsAlert
          action={
            <div className="flex items-center gap-1.5">
              {importQueueBanner.hasNext ? (
                <Button
                  disabled={busy !== undefined}
                  ink={false}
                  onClick={importQueueBanner.onSkip}
                  size="xs"
                  type="button"
                  variant="outline"
                >
                  Skip to next
                </Button>
              ) : null}
              <Button
                disabled={busy !== undefined}
                ink={false}
                onClick={importQueueBanner.onStop}
                size="xs"
                type="button"
                variant="ghost"
              >
                Stop importing
              </Button>
            </div>
          }
          role="status"
          variant="info"
        >
          Reviewing imported server {importQueueBanner.current} of {importQueueBanner.total}. Save
          to continue to the next server.
        </SettingsAlert>
      ) : null}

      <fieldset className="min-w-0 space-y-5 text-sm" disabled={busy !== undefined}>
        <SettingsSectionCard contentClassName="overflow-hidden" padded={false}>
          <div className="space-y-5 p-5">
            <div className="flex flex-wrap items-end gap-4">
              <Field className="min-w-48 flex-1">
                <FieldLabel htmlFor="mcp-name">Server name</FieldLabel>
                <Input
                  id="mcp-name"
                  ink={false}
                  maxLength={64}
                  onChange={(event) => editor.setDraft({ ...draft, name: event.target.value })}
                  placeholder="Build service"
                  value={draft.name}
                />
              </Field>
              <SettingsSegmentedControl
                aria-label="Transport"
                disabled={busy !== undefined}
                onValueChange={editor.switchTransport}
                options={transportOptions}
                value={draft.transport}
              />
            </div>

            <Field>
              <FieldLabel htmlFor="mcp-description">Description</FieldLabel>
              <Input
                id="mcp-description"
                ink={false}
                maxLength={256}
                onChange={(event) =>
                  editor.setDraft({ ...draft, description: event.target.value || undefined })
                }
                placeholder="Optional summary of what this server provides"
                value={draft.description ?? ''}
              />
            </Field>

            {draft.transport === 'http' ? (
              <Field>
                <div className="flex items-center gap-1.5">
                  <FieldLabel htmlFor="mcp-url">Server URL</FieldLabel>
                  <SettingsHelpTip
                    content="Use HTTPS or local HTTP. Keep credentials and query parameters out of the URL."
                    label="About server URL"
                  />
                </div>
                <Input
                  className="font-mono"
                  id="mcp-url"
                  ink={false}
                  onChange={(event) => editor.changeTarget({ ...draft, url: event.target.value })}
                  placeholder="https://example.com/mcp"
                  spellCheck={false}
                  value={draft.url}
                />
              </Field>
            ) : (
              <>
                <Field>
                  <FieldLabel htmlFor="mcp-command">Executable</FieldLabel>
                  <Input
                    className="font-mono"
                    id="mcp-command"
                    ink={false}
                    onChange={(event) =>
                      editor.changeTarget({ ...draft, command: event.target.value })
                    }
                    placeholder="Absolute path or executable name"
                    spellCheck={false}
                    value={draft.command}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="mcp-args">Arguments, one per line</FieldLabel>
                  <Textarea
                    className="font-mono text-xs"
                    id="mcp-args"
                    ink={false}
                    onChange={(event) =>
                      editor.changeTarget({
                        ...draft,
                        args: event.target.value ? event.target.value.split('\n') : []
                      })
                    }
                    rows={3}
                    value={draft.args.join('\n')}
                  />
                </Field>
                <SettingsAlert role="note" title="Runs locally outside a sandbox" variant="warning">
                  Discovery runs this program outside a sandbox after you confirm. Keep secrets out
                  of arguments and bind them under Advanced instead.
                </SettingsAlert>
              </>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <Button
                ink={false}
                onClick={() => void editor.submit('discover')}
                size="sm"
                type="button"
                variant="outline"
              >
                {busy === 'discover' ? <Spinner /> : <RefreshCwIcon aria-hidden="true" />}
                {busy === 'discover' ? 'Discovering…' : 'Discover tools'}
              </Button>
              {catalog ? (
                <p
                  className="min-w-0 text-xs text-text-secondary wrap-anywhere tabular-nums"
                  role="status"
                >
                  {catalog.name} ({catalog.version}), {catalog.tools.length}{' '}
                  {catalog.tools.length === 1 ? 'tool' : 'tools'}
                  {catalog.excluded ? `, ${catalog.excluded} excluded` : ''}
                </p>
              ) : null}
            </div>
          </div>

          <div className="border-t border-border-hairline">
            <SettingsAdvancedDisclosure
              customizedCount={editor.editorAdvancedCount}
              onReset={editor.resetAdvanced}
              placement="card-footer"
              resetLabel="Reset advanced"
              title="Advanced"
            >
              <SettingsRow
                help="Leave empty to use the global MCP default timeout (5–120 sec)."
                htmlFor={timeoutInputId}
                title="Request timeout"
              >
                <SettingsNumberInput
                  aria-label="Request timeout override in seconds"
                  clearLabel="Reset request timeout override to default"
                  coarseStep={15}
                  emptyStartValue={DEFAULT_MCP_TIMEOUT_MS / 1_000}
                  id={timeoutInputId}
                  max={MAX_MCP_TIMEOUT_MS / 1_000}
                  min={MIN_MCP_TIMEOUT_MS / 1_000}
                  nullable
                  onCommit={(next) =>
                    editor.setDraft({
                      ...draft,
                      timeoutMs: next !== null ? next * 1_000 : undefined
                    })
                  }
                  placeholder="Default"
                  step={5}
                  unit="sec"
                  value={draft.timeoutMs !== undefined ? Math.round(draft.timeoutMs / 1_000) : null}
                />
              </SettingsRow>

              <McpBindingsSection
                busy={busy !== undefined}
                draft={draft}
                onAddPlainBinding={editor.addPlainBinding}
                onAddSecretBinding={editor.addSecretBinding}
                onManageSecrets={navigate ? () => navigate('secrets') : undefined}
                onPlainFieldKeyChange={editor.setPlainFieldKey}
                onPlainFieldValueChange={editor.setPlainFieldValue}
                onRemovePlainBinding={editor.removePlainBinding}
                onRemoveSecretEnv={editor.removeSecretEnv}
                onRemoveSecretHeader={editor.removeSecretHeader}
                onSecretCreated={editor.handleSecretCreated}
                onSecretFieldKeyChange={editor.setSecretFieldKey}
                onSecretPrefixChange={editor.setSecretPrefix}
                onSelectedSecretIdChange={editor.setSelectedSecretId}
                plainBindingError={editor.plainBindingError}
                plainBindingsEntries={editor.plainBindingsEntries}
                plainFieldKey={editor.plainFieldKey}
                plainFieldValue={editor.plainFieldValue}
                secretBindingError={editor.secretBindingError}
                secretById={editor.secretById}
                secretFieldKey={editor.secretFieldKey}
                secretOptions={editor.secretOptions}
                secretPrefix={editor.secretPrefix}
                secrets={editor.secrets}
                selectedSecretId={editor.selectedSecretId}
              />
            </SettingsAdvancedDisclosure>
          </div>
        </SettingsSectionCard>

        {catalog && initial.discovery && catalog.catalogId !== initial.discovery.catalogId ? (
          <CatalogChanges
            current={catalog}
            preserved={draft.allowedTools}
            previous={initial.discovery}
            selected={initial.allowedTools}
          />
        ) : null}

        {catalog ? (
          <McpEditorToolsCard
            allowedTools={draft.allowedTools}
            canSelectMore={editor.canSelectMore}
            catalog={catalog}
            enabled={draft.enabled}
            filteredTools={editor.filteredTools}
            hasReadOnlyAnnotations={editor.hasReadOnlyAnnotations}
            onClearAllTools={editor.clearAllTools}
            onQueryChange={editor.setQuery}
            onSelectAllFiltered={editor.selectAllFiltered}
            onToggleReadOnlyFilter={editor.toggleReadOnlyFilter}
            onToggleServerEnabled={(enabled) => editor.setDraft({ ...draft, enabled })}
            onToggleTool={editor.toggleTool}
            query={editor.query}
            readOnlyFilter={editor.readOnlyFilter}
            totalSelectedTools={editor.totalSelectedTools}
          />
        ) : null}
      </fieldset>

      {editor.error ? <SettingsAlert variant="destructive">{editor.error}</SettingsAlert> : null}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {!catalog ? (
          <span className="mr-auto text-xs text-text-tertiary" id={saveHintId}>
            Discover tools first to save
          </span>
        ) : null}
        <Button
          className="rounded-lg"
          disabled={busy === 'save'}
          ink={false}
          onClick={busy === 'discover' ? editor.cancelDiscovery : () => onClose()}
          size="sm"
          type="button"
          variant="ghost"
        >
          {busy === 'discover' ? 'Cancel discovery' : 'Cancel'}
        </Button>
        <Button
          aria-describedby={!catalog ? saveHintId : undefined}
          className="shrink-0 whitespace-nowrap"
          disabled={!catalog || busy !== undefined}
          ink={true}
          onClick={() => void editor.submit('save')}
          size="sm"
          type="button"
          variant="default"
        >
          {busy === 'save' ? <Spinner /> : <CheckIcon aria-hidden="true" />}
          Save server
        </Button>
      </div>
    </div>
  )
}

export { type ImportQueueBanner, ServerEditor }

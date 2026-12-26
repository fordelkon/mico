import { Badge, Button, Field, FieldLabel, Input, RadioSelect } from '@mico/ui'
import type { WorkspaceProject } from '@shared/data/schemas/workspace'
import { type HookRule, matchesHook } from '@shared/ipc/schemas/agent-settings'
import * as React from 'react'

import { SettingsSectionCard } from '../settings-shell'
import { projectOptions } from '../workspaces/project-options'

const TEST_TOOL_PRESETS = ['Bash', 'Edit', 'Write', 'Read', 'Grep', 'Glob', 'CallMcpTool'] as const

function HookTester({
  disabled,
  onEdit,
  rules,
  projects
}: {
  disabled: boolean
  onEdit: (rule: HookRule) => void
  rules: readonly HookRule[]
  projects: readonly WorkspaceProject[]
}): React.JSX.Element {
  const [tool, setTool] = React.useState('Bash')
  const [projectId, setProjectId] = React.useState('')
  const [command, setCommand] = React.useState('')
  const [filePath, setFilePath] = React.useState('')

  const toolInputId = React.useId()
  const commandInputId = React.useId()
  const filePathInputId = React.useId()

  const options = projectOptions(projects)
  const resolvedProjectId =
    projectId && projects.some((project) => project.id === projectId) ? projectId : ''

  const trimmedTool = tool.trim()
  const sampleInput: Record<string, string> = {}
  if (command) sampleInput.command = command
  if (filePath) {
    if (trimmedTool === 'Grep' || trimmedTool === 'Glob') {
      sampleInput.path = filePath
    } else {
      sampleInput.file_path = filePath
    }
  }

  const matchedRules = trimmedTool
    ? rules.filter(
        (rule) =>
          rule.enabled && matchesHook(rule, trimmedTool, sampleInput, resolvedProjectId || null)
      )
    : []

  const blockingRules = matchedRules.filter((rule) => rule.action === 'block')
  const askingRules = matchedRules.filter((rule) => rule.action === 'ask')

  const verdict: 'idle' | 'blocked' | 'ask' | 'allowed' = !trimmedTool
    ? 'idle'
    : blockingRules.length > 0
      ? 'blocked'
      : askingRules.length > 0
        ? 'ask'
        : 'allowed'

  return (
    <SettingsSectionCard
      contentClassName="space-y-4"
      description="Check locally which enabled rules match a sample tool call without running anything."
      title="Test a tool call"
    >
      <div className="grid gap-3.5 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={toolInputId}>Tool name</FieldLabel>
          <Input
            className="font-mono text-xs"
            id={toolInputId}
            ink={false}
            onChange={(event) => setTool(event.target.value)}
            placeholder="Bash"
            value={tool}
          />
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {TEST_TOOL_PRESETS.map((preset) => (
              <Button
                className="font-mono text-[11px]"
                ink={false}
                key={preset}
                onClick={() => setTool(preset)}
                size="xs"
                type="button"
                variant={trimmedTool === preset ? 'secondary' : 'outline'}
              >
                {preset}
              </Button>
            ))}
          </div>
        </Field>

        <Field>
          <FieldLabel>Workspace</FieldLabel>
          <RadioSelect
            aria-label="Test workspace scope"
            className="w-full max-w-full justify-between [&_span]:truncate"
            ink={false}
            onValueChange={setProjectId}
            options={options}
            value={resolvedProjectId}
          />
        </Field>

        <Field>
          <FieldLabel htmlFor={commandInputId}>Command (optional)</FieldLabel>
          <Input
            className="font-mono text-xs"
            id={commandInputId}
            ink={false}
            onChange={(event) => setCommand(event.target.value)}
            placeholder="rm -rf dist/"
            value={command}
          />
        </Field>

        <Field>
          <FieldLabel htmlFor={filePathInputId}>File path (optional)</FieldLabel>
          <Input
            className="font-mono text-xs"
            id={filePathInputId}
            ink={false}
            onChange={(event) => setFilePath(event.target.value)}
            placeholder=".env.local"
            value={filePath}
          />
        </Field>
      </div>

      <div aria-live="polite" className="border-t border-border-hairline pt-3.5" role="status">
        {verdict === 'idle' ? (
          <p className="text-xs text-text-tertiary">
            Enter a tool name above to test matching rules.
          </p>
        ) : (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              {verdict === 'blocked' ? (
                <Badge ink={false} size="sm" variant="destructive">
                  Blocked
                </Badge>
              ) : verdict === 'ask' ? (
                <Badge ink={false} size="sm" variant="warning">
                  Requires approval
                </Badge>
              ) : null}
              <span className="text-xs text-text-secondary">
                {matchedRules.length === 0
                  ? 'No enabled hook rules match. Standard permission settings still apply.'
                  : `${matchedRules.length} ${matchedRules.length === 1 ? 'rule' : 'rules'} matched.`}
              </span>
            </div>

            {matchedRules.length > 0 ? (
              <ul className="space-y-1.5 border-t border-border-hairline pt-2.5">
                {matchedRules.map((rule) => (
                  <li className="flex flex-wrap items-center gap-2 text-xs" key={rule.id}>
                    <Badge
                      ink={false}
                      size="sm"
                      variant={rule.action === 'block' ? 'destructive' : 'warning'}
                    >
                      {rule.action === 'block' ? 'Block' : 'Ask'}
                    </Badge>
                    <button
                      aria-label={`Edit matching rule ${rule.name}`}
                      className="cursor-pointer rounded-sm font-medium text-text-primary underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60"
                      disabled={disabled}
                      onClick={() => onEdit(rule)}
                      type="button"
                    >
                      {rule.name}
                    </button>
                    {rule.reason ? (
                      <span className="text-text-tertiary">— {rule.reason}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        )}
      </div>
    </SettingsSectionCard>
  )
}

export { HookTester }

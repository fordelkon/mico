import { Input, TabsContent, Textarea, Toggle } from '@mico/ui'
import type * as React from 'react'

import type { SkillFormDraft } from './skill-presentation'

interface SkillEditorFormTabProps {
  draft: SkillFormDraft
  effectiveName: string
  nameValid: boolean
  saving: boolean
  onUpdateField: <K extends keyof SkillFormDraft>(key: K, nextValue: SkillFormDraft[K]) => void
}

function SkillEditorFormTab({
  draft,
  effectiveName,
  nameValid,
  saving,
  onUpdateField
}: SkillEditorFormTabProps): React.JSX.Element {
  return (
    <TabsContent className="space-y-4 outline-none" value="form">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label
            className="block text-xs font-medium text-text-primary"
            htmlFor="skill-editor-name"
          >
            Name
          </label>
          <Input
            aria-invalid={effectiveName.length > 0 && !nameValid}
            disabled={saving}
            id="skill-editor-name"
            ink={false}
            onChange={(event) => onUpdateField('name', event.target.value)}
            placeholder="e.g. sql-migration-review"
            value={draft.name}
          />
          <p className="text-[11px] text-text-tertiary">
            Lowercase letters, digits, dots, underscores, or hyphens (1–64 chars).
          </p>
        </div>

        <div className="space-y-1.5">
          <label
            className="block text-xs font-medium text-text-primary"
            htmlFor="skill-editor-domain"
          >
            Domain <span className="font-normal text-text-tertiary">(optional)</span>
          </label>
          <Input
            disabled={saving}
            id="skill-editor-domain"
            ink={false}
            onChange={(event) => onUpdateField('domain', event.target.value)}
            placeholder="e.g. database, frontend, security"
            value={draft.domain}
          />
        </div>
      </div>

      <div className="space-y-1.5">
        <label
          className="block text-xs font-medium text-text-primary"
          htmlFor="skill-editor-description"
        >
          Description
        </label>
        <Textarea
          className="min-h-16 text-sm"
          disabled={saving}
          id="skill-editor-description"
          ink={false}
          onChange={(event) => onUpdateField('description', event.target.value)}
          placeholder="Use when reviewing SQL schema migrations. Do not use for CSS or frontend UI changes."
          rows={2}
          value={draft.description}
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label
            className="block text-xs font-medium text-text-primary"
            htmlFor="skill-editor-tags"
          >
            Tags <span className="font-normal text-text-tertiary">(comma-separated)</span>
          </label>
          <Input
            disabled={saving}
            id="skill-editor-tags"
            ink={false}
            onChange={(event) => onUpdateField('tags', event.target.value)}
            placeholder="sql, migrations, postgres"
            value={draft.tags}
          />
        </div>

        <div className="space-y-1.5">
          <label
            className="block text-xs font-medium text-text-primary"
            htmlFor="skill-editor-excludes"
          >
            Excludes <span className="font-normal text-text-tertiary">(comma-separated)</span>
          </label>
          <Input
            disabled={saving}
            id="skill-editor-excludes"
            ink={false}
            onChange={(event) => onUpdateField('excludes', event.target.value)}
            placeholder="frontend styling, unit test mocking"
            value={draft.excludes}
          />
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label
            className="block text-xs font-medium text-text-primary"
            htmlFor="skill-editor-when-to-use"
          >
            When to use <span className="font-normal text-text-tertiary">(optional)</span>
          </label>
          <Input
            disabled={saving}
            id="skill-editor-when-to-use"
            ink={false}
            onChange={(event) => onUpdateField('whenToUse', event.target.value)}
            placeholder="When editing migration files or schema SQL"
            value={draft.whenToUse}
          />
        </div>

        <div className="space-y-1.5">
          <label
            className="block text-xs font-medium text-text-primary"
            htmlFor="skill-editor-when-not-to-use"
          >
            When not to use <span className="font-normal text-text-tertiary">(optional)</span>
          </label>
          <Input
            disabled={saving}
            id="skill-editor-when-not-to-use"
            ink={false}
            onChange={(event) => onUpdateField('whenNotToUse', event.target.value)}
            placeholder="Do not use for runtime ORM queries"
            value={draft.whenNotToUse}
          />
        </div>
      </div>

      <div className="grid gap-2.5 rounded-xl border border-border-hairline bg-surface-well/55 p-3 sm:grid-cols-2">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <label
              className="cursor-pointer text-xs font-medium text-text-primary"
              htmlFor="skill-editor-user-invocable"
            >
              User invocable ($skill)
            </label>
            <p className="text-[11px] text-text-tertiary">Show in the composer $ skill picker.</p>
          </div>
          <Toggle
            aria-label="User invocable ($skill)"
            checked={draft.userInvocable}
            disabled={saving}
            id="skill-editor-user-invocable"
            ink={false}
            onCheckedChange={(checked) => onUpdateField('userInvocable', checked)}
          />
        </div>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <label
              className="cursor-pointer text-xs font-medium text-text-primary"
              htmlFor="skill-editor-manual-only"
            >
              Manual only
            </label>
            <p className="text-[11px] text-text-tertiary">Disable automatic model invocation.</p>
          </div>
          <Toggle
            aria-label="Manual only (disable model auto-invocation)"
            checked={draft.disableModelInvocation}
            disabled={saving}
            id="skill-editor-manual-only"
            ink={false}
            onCheckedChange={(checked) => onUpdateField('disableModelInvocation', checked)}
          />
        </div>
      </div>

      <div className="space-y-1.5">
        <label className="block text-xs font-medium text-text-primary" htmlFor="skill-editor-body">
          Instructions (Markdown)
        </label>
        <Textarea
          className="min-h-40 font-mono text-xs leading-relaxed"
          disabled={saving}
          id="skill-editor-body"
          ink={false}
          onChange={(event) => onUpdateField('body', event.target.value)}
          placeholder={'# Steps\n\n1. Inspect changed files.\n2. Verify rollback safety.'}
          rows={8}
          value={draft.body}
        />
      </div>
    </TabsContent>
  )
}

interface SkillEditorRawTabProps {
  name: string
  effectiveName: string
  nameValid: boolean
  rawContent: string
  saving: boolean
  onNameChange: (nextName: string) => void
  onRawChange: (nextRaw: string) => void
}

function SkillEditorRawTab({
  name,
  effectiveName,
  nameValid,
  rawContent,
  saving,
  onNameChange,
  onRawChange
}: SkillEditorRawTabProps): React.JSX.Element {
  return (
    <TabsContent className="space-y-3 outline-none" value="raw">
      <div className="space-y-1.5">
        <label
          className="block text-xs font-medium text-text-primary"
          htmlFor="skill-editor-raw-name"
        >
          Folder &amp; skill name
        </label>
        <Input
          aria-invalid={effectiveName.length > 0 && !nameValid}
          disabled={saving}
          id="skill-editor-raw-name"
          ink={false}
          onChange={(event) => onNameChange(event.target.value)}
          placeholder="e.g. sql-migration-review"
          value={name}
        />
      </div>
      <div className="space-y-1.5">
        <label
          className="block text-xs font-medium text-text-primary"
          htmlFor="skill-editor-raw-content"
        >
          Raw SKILL.md
        </label>
        <Textarea
          aria-label="Raw SKILL.md"
          className="min-h-72 font-mono text-xs leading-6"
          disabled={saving}
          id="skill-editor-raw-content"
          ink={false}
          onChange={(event) => onRawChange(event.target.value)}
          placeholder={
            '---\nname: my-skill\ndescription: Use when ... Do not use for ...\n---\n# Instructions\n'
          }
          rows={14}
          spellCheck={false}
          value={rawContent}
        />
      </div>
    </TabsContent>
  )
}

export { SkillEditorFormTab, SkillEditorRawTab }

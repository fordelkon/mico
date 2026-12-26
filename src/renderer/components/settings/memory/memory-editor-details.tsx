import type { MemoryEnforcement, MemoryKnowledgeClass } from '@mico/protocol'
import { Field, FieldError, FieldLabel, Input, RadioSelect, Textarea } from '@mico/ui'
import * as React from 'react'

import { SettingsAdvancedDisclosure } from '../settings-shell'

const memoryTypeOptions: readonly { value: '' | MemoryKnowledgeClass; label: string }[] = [
  { value: '', label: 'Auto' },
  { value: 'constraint', label: 'Rule' },
  { value: 'procedural', label: 'Workflow' },
  { value: 'belief', label: 'Fact' },
  { value: 'preference', label: 'Preference' },
  { value: 'episodic', label: 'Event' }
]

const ruleStrengthOptions: readonly { value: '' | MemoryEnforcement; label: string }[] = [
  { value: '', label: 'Auto' },
  { value: 'hard_guardrail', label: 'Strict rule' },
  { value: 'default_policy', label: 'Default rule' },
  { value: 'soft_style', label: 'Gentle preference' }
]

interface MemoryEditorDetailsProps {
  busy: boolean
  knowledgeClass: '' | MemoryKnowledgeClass
  enforcement: '' | MemoryEnforcement
  conditionsText: string
  exceptionsText: string
  sourceQuote: string
  conditionsError: string | undefined
  exceptionsError: string | undefined
  customizedCount: number
  onKnowledgeClassChange: (value: '' | MemoryKnowledgeClass) => void
  onEnforcementChange: (value: '' | MemoryEnforcement) => void
  onConditionsChange: (value: string) => void
  onExceptionsChange: (value: string) => void
  onSourceQuoteChange: (value: string) => void
  onReset: () => void
}

function MemoryEditorDetails({
  busy,
  knowledgeClass,
  enforcement,
  conditionsText,
  exceptionsText,
  sourceQuote,
  conditionsError,
  exceptionsError,
  customizedCount,
  onKnowledgeClassChange,
  onEnforcementChange,
  onConditionsChange,
  onExceptionsChange,
  onSourceQuoteChange,
  onReset
}: MemoryEditorDetailsProps): React.JSX.Element {
  const conditionsId = React.useId()
  const exceptionsId = React.useId()
  const quoteId = React.useId()

  return (
    <SettingsAdvancedDisclosure
      customizedCount={customizedCount}
      onReset={onReset}
      placement="dialog"
      resetDisabled={busy}
      resetLabel="Reset details"
      title={
        conditionsError || exceptionsError ? 'Details & rules · Check entries' : 'Details & rules'
      }
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field disabled={busy}>
          <FieldLabel>Memory type</FieldLabel>
          <RadioSelect
            aria-label="Memory type"
            className="w-full max-w-full justify-between [&_span]:truncate"
            disabled={busy}
            ink={false}
            onValueChange={onKnowledgeClassChange}
            options={memoryTypeOptions}
            value={knowledgeClass}
          />
        </Field>
        <Field disabled={busy}>
          <FieldLabel>Rule strength</FieldLabel>
          <RadioSelect
            aria-label="Rule strength"
            className="w-full max-w-full justify-between [&_span]:truncate"
            disabled={busy}
            ink={false}
            onValueChange={onEnforcementChange}
            options={ruleStrengthOptions}
            value={enforcement}
          />
        </Field>
      </div>

      <Field invalid={Boolean(conditionsError)}>
        <FieldLabel htmlFor={conditionsId}>Conditions (one per line, up to 8)</FieldLabel>
        <Textarea
          aria-describedby={conditionsError ? `${conditionsId}-error` : undefined}
          aria-invalid={Boolean(conditionsError)}
          className="min-h-16 text-[13px]"
          disabled={busy}
          id={conditionsId}
          ink={false}
          onChange={(event) => onConditionsChange(event.target.value)}
          placeholder="Only when modifying database migrations"
          value={conditionsText}
        />
        <FieldError id={`${conditionsId}-error`} ink={false}>
          {conditionsError}
        </FieldError>
      </Field>

      <Field invalid={Boolean(exceptionsError)}>
        <FieldLabel htmlFor={exceptionsId}>Exceptions (one per line, up to 8)</FieldLabel>
        <Textarea
          aria-describedby={exceptionsError ? `${exceptionsId}-error` : undefined}
          aria-invalid={Boolean(exceptionsError)}
          className="min-h-16 text-[13px]"
          disabled={busy}
          id={exceptionsId}
          ink={false}
          onChange={(event) => onExceptionsChange(event.target.value)}
          placeholder="Except throwaway prototype scripts"
          value={exceptionsText}
        />
        <FieldError id={`${exceptionsId}-error`} ink={false}>
          {exceptionsError}
        </FieldError>
      </Field>

      <Field>
        <FieldLabel htmlFor={quoteId}>Source quote (optional)</FieldLabel>
        <Input
          disabled={busy}
          id={quoteId}
          ink={false}
          maxLength={320}
          onChange={(event) => onSourceQuoteChange(event.target.value)}
          placeholder="Exact instruction or policy quote"
          value={sourceQuote}
        />
      </Field>
    </SettingsAdvancedDisclosure>
  )
}

export { MemoryEditorDetails }

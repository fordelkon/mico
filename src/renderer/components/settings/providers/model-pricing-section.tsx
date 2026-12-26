import { Field, FieldLabel, Input, TabsContent, Textarea, Toggle } from '@mico/ui'
import type * as React from 'react'

interface ModelPricingSectionProps {
  priceInput: string
  priceOutput: string
  priceCacheRead: string
  priceCacheWrite: string
  supportsMaxCompletionTokens: boolean
  useMaxCompletionTokens: boolean
  customHeadersText: string
  headersError?: string
  extraBodyText: string
  extraBodyError?: string
  onPriceInputChange: (value: string) => void
  onPriceOutputChange: (value: string) => void
  onPriceCacheReadChange: (value: string) => void
  onPriceCacheWriteChange: (value: string) => void
  onUseMaxCompletionTokensChange: (checked: boolean) => void
  onCustomHeadersChange: (value: string) => void
  onExtraBodyChange: (value: string) => void
}

function ModelPricingSection({
  priceInput,
  priceOutput,
  priceCacheRead,
  priceCacheWrite,
  supportsMaxCompletionTokens,
  useMaxCompletionTokens,
  customHeadersText,
  headersError,
  extraBodyText,
  extraBodyError,
  onPriceInputChange,
  onPriceOutputChange,
  onPriceCacheReadChange,
  onPriceCacheWriteChange,
  onUseMaxCompletionTokensChange,
  onCustomHeadersChange,
  onExtraBodyChange
}: ModelPricingSectionProps): React.JSX.Element {
  return (
    <TabsContent className="space-y-4" value="advanced">
      <div className="space-y-2">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-xs font-medium text-text-primary">Pricing</span>
          <span className="text-[11px] text-text-tertiary">USD / 1M tokens</span>
        </div>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <Field>
            <FieldLabel className="text-xs text-text-secondary" htmlFor="price-input">
              Input
            </FieldLabel>
            <Input
              className="settings-number-bare h-8 font-mono text-xs tabular-nums"
              id="price-input"
              ink={false}
              min={0}
              onChange={(event) => onPriceInputChange(event.target.value)}
              placeholder="Auto"
              step="any"
              type="number"
              value={priceInput}
            />
          </Field>
          <Field>
            <FieldLabel className="text-xs text-text-secondary" htmlFor="price-output">
              Output
            </FieldLabel>
            <Input
              className="settings-number-bare h-8 font-mono text-xs tabular-nums"
              id="price-output"
              ink={false}
              min={0}
              onChange={(event) => onPriceOutputChange(event.target.value)}
              placeholder="Auto"
              step="any"
              type="number"
              value={priceOutput}
            />
          </Field>
          <Field>
            <FieldLabel className="text-xs text-text-secondary" htmlFor="price-cache-read">
              Cache read
            </FieldLabel>
            <Input
              className="settings-number-bare h-8 font-mono text-xs tabular-nums"
              id="price-cache-read"
              ink={false}
              min={0}
              onChange={(event) => onPriceCacheReadChange(event.target.value)}
              placeholder="Auto"
              step="any"
              type="number"
              value={priceCacheRead}
            />
          </Field>
          <Field>
            <FieldLabel className="text-xs text-text-secondary" htmlFor="price-cache-write">
              Cache write
            </FieldLabel>
            <Input
              className="settings-number-bare h-8 font-mono text-xs tabular-nums"
              id="price-cache-write"
              ink={false}
              min={0}
              onChange={(event) => onPriceCacheWriteChange(event.target.value)}
              placeholder="Auto"
              step="any"
              type="number"
              value={priceCacheWrite}
            />
          </Field>
        </div>
      </div>

      {supportsMaxCompletionTokens ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border-hairline bg-surface-well px-3 py-2.5">
          <div className="min-w-0 space-y-0.5">
            <label
              className="text-xs font-medium text-text-primary"
              htmlFor="model-use-max-completion-tokens"
            >
              Use{' '}
              <code className="rounded bg-inline-code px-1 py-0.5 font-mono text-[11px]">
                max_completion_tokens
              </code>
            </label>
            <p className="text-[11px] text-text-tertiary">
              Send <code className="font-mono">max_completion_tokens</code> instead of{' '}
              <code className="font-mono">max_tokens</code> (required by o-series and GPT-5 models).
            </p>
          </div>
          <Toggle
            aria-label="Use max_completion_tokens"
            checked={useMaxCompletionTokens}
            id="model-use-max-completion-tokens"
            ink={false}
            onCheckedChange={onUseMaxCompletionTokensChange}
          />
        </div>
      ) : null}

      <Field invalid={Boolean(headersError)}>
        <FieldLabel htmlFor="model-custom-headers">Per-model custom headers (JSON)</FieldLabel>
        <Textarea
          aria-invalid={Boolean(headersError) || undefined}
          className="min-h-20 font-mono text-xs"
          id="model-custom-headers"
          ink={false}
          onChange={(event) => onCustomHeadersChange(event.target.value)}
          placeholder={'{\n  "X-Custom-Header": "value"\n}'}
          spellCheck={false}
          value={customHeadersText}
        />
        {headersError ? (
          <p className="text-xs text-danger" role="alert">
            {headersError}
          </p>
        ) : (
          <p className="text-[11px] text-text-tertiary">
            Merged over provider headers for requests to this model.
          </p>
        )}
      </Field>

      <Field invalid={Boolean(extraBodyError)}>
        <FieldLabel htmlFor="model-extra-body">Extra request body (JSON)</FieldLabel>
        <Textarea
          aria-invalid={Boolean(extraBodyError) || undefined}
          className="min-h-24 font-mono text-xs"
          id="model-extra-body"
          ink={false}
          onChange={(event) => onExtraBodyChange(event.target.value)}
          placeholder={'{\n  "chat_template_kwargs": {\n    "enable_thinking": false\n  }\n}'}
          spellCheck={false}
          value={extraBodyText}
        />
        {extraBodyError ? (
          <p className="text-xs text-danger" role="alert">
            {extraBodyError}
          </p>
        ) : (
          <p className="text-[11px] text-text-tertiary">
            Shallow-merged into every JSON request body (for example{' '}
            <code className="font-mono">
              {`{"chat_template_kwargs": {"enable_thinking": false}}`}
            </code>
            ). <code className="font-mono">model</code> and{' '}
            <code className="font-mono">stream</code> are always preserved.
          </p>
        )}
      </Field>
    </TabsContent>
  )
}

export { ModelPricingSection }

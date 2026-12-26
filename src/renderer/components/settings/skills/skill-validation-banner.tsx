import { Badge } from '@mico/ui'
import type { SkillValidationResult } from '@shared/ipc/schemas/skill-settings'
import { AlertCircle, AlertTriangle, CheckCircle2, Loader2, ShieldAlert } from 'lucide-react'
import type * as React from 'react'

import { EXCEPTION_TRUST_BADGE } from './skill-presentation'

interface SkillValidationBannerProps {
  validating: boolean
  validationError: string | null
  validation: SkillValidationResult | null
}

function SkillValidationBanner({
  validating,
  validationError,
  validation
}: SkillValidationBannerProps): React.JSX.Element {
  const trustMeta =
    validation && validation.trustGrade !== 'SAFE'
      ? EXCEPTION_TRUST_BADGE[validation.trustGrade]
      : undefined
  const blockingLintCount =
    validation?.lintWarnings.filter((warning) => warning.severity === 'error').length ?? 0

  return (
    <div
      aria-live="polite"
      className="rounded-xl border border-border-hairline bg-surface-well/55 p-3.5 text-xs"
      data-slot="skill-validation-banner"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-medium text-text-primary">
          {validating ? (
            <>
              <Loader2 aria-hidden="true" className="size-3.5 animate-spin text-text-tertiary" />
              <span>Validating SKILL.md…</span>
            </>
          ) : validationError ? (
            <>
              <AlertCircle aria-hidden="true" className="size-3.5 text-destructive" />
              <span className="text-destructive">{validationError}</span>
            </>
          ) : !validation ? (
            <span className="text-text-tertiary">
              Enter a name and SKILL.md content to run live trust, lint, and overlap checks.
            </span>
          ) : validation.valid ? (
            <>
              <CheckCircle2 aria-hidden="true" className="size-3.5 text-success" />
              <span>Ready to save</span>
            </>
          ) : (
            <>
              <ShieldAlert aria-hidden="true" className="size-3.5 text-destructive" />
              <span className="text-destructive">Save blocked by validation checks</span>
            </>
          )}
        </div>
        {validation ? (
          <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
            {trustMeta ? (
              <Badge ink={false} size="sm" variant={trustMeta.variant}>
                {trustMeta.label}
              </Badge>
            ) : (
              <Badge ink={false} size="sm" variant="success">
                Safe
              </Badge>
            )}
            <span className="text-text-tertiary">{validation.bodyLines} lines</span>
          </div>
        ) : null}
      </div>

      {validation ? (
        <div className="mt-2.5 space-y-2 text-text-secondary">
          {validation.parseError ? (
            <div className="flex items-start gap-1.5 text-destructive">
              <AlertCircle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              <span className="wrap-anywhere">{validation.parseError}</span>
            </div>
          ) : null}
          {validation.safetyError ? (
            <div className="flex items-start gap-1.5 text-destructive">
              <ShieldAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              <span className="wrap-anywhere">{validation.safetyError}</span>
            </div>
          ) : null}
          {validation.trustFindings.length > 0 ? (
            <ul className="space-y-1">
              {validation.trustFindings.map((finding, index) => (
                <li
                  className="flex flex-wrap items-baseline gap-1.5"
                  key={`${finding.rule}:${index}`}
                >
                  <Badge
                    ink={false}
                    size="sm"
                    variant={finding.severity === 'CAUTION' ? 'warning' : 'destructive'}
                  >
                    {finding.rule}
                  </Badge>
                  <span className="wrap-anywhere">{finding.message}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {validation.lintWarnings.length > 0 ? (
            <ul className="space-y-1">
              {validation.lintWarnings.map((warning, index) => (
                <li
                  className="flex flex-wrap items-baseline gap-1.5"
                  key={`${warning.rule}:${index}`}
                >
                  <Badge
                    ink={false}
                    size="sm"
                    variant={warning.severity === 'error' ? 'destructive' : 'warning'}
                  >
                    {warning.rule}
                  </Badge>
                  <span className="wrap-anywhere">{warning.message}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {validation.collisions.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 text-warning">
              <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" />
              <span>
                Similar to:{' '}
                {validation.collisions
                  .map((item) => `${item.otherSkillName} (${Math.round(item.similarity * 100)}%)`)
                  .join(', ')}
              </span>
            </div>
          ) : null}
          {!validation.valid &&
          !validation.parseError &&
          !validation.safetyError &&
          validation.trustGrade === 'REJECT' ? (
            <p className="text-destructive">
              Remove rejected patterns above before saving this skill.
            </p>
          ) : null}
          {blockingLintCount > 0 ? (
            <p className="text-destructive">
              Resolve {blockingLintCount} lint {blockingLintCount === 1 ? 'error' : 'errors'} above
              before saving.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export { SkillValidationBanner }

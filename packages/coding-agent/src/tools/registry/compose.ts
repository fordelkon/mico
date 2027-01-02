import {
  type AfterToolCallContext,
  type BeforeToolCallDecision,
  freezeInput,
  jsonValuesEqual,
  preserveHookSelector,
  type ToolInterceptors
} from './interceptors'

type BeforeToolCall = NonNullable<ToolInterceptors['beforeToolCall']>

function reviewReason(decision: BeforeToolCallDecision | void): string | undefined {
  if (decision?.action === 'ask') {
    return decision.reason?.trim() || 'A beforeToolCall hook requires your approval.'
  }
  return decision?.action === 'modify' ? decision.askReason : undefined
}

/** Only a block ends review. Later rewrites must still satisfy the earlier policy. */
function composeBeforeToolCall(first: BeforeToolCall, next: BeforeToolCall): BeforeToolCall {
  return async (context) => {
    const initial = await first(context)
    if (initial?.action === 'block') return initial
    let input = context.input
    if (initial?.action === 'modify') {
      input = freezeInput(initial.input)
      const violation = preserveHookSelector(context.input, input)
      if (violation) return { action: 'block', reason: violation }
    }

    const later = await next(input === context.input ? context : { ...context, input })
    if (later?.action === 'block') return later
    if ((!initial || initial.action === 'allow') && (!later || later.action === 'allow')) {
      return { action: 'allow' }
    }
    const reasons = [reviewReason(initial), reviewReason(later)]
    if (later?.action === 'modify') {
      const updated = freezeInput(later.input)
      const violation = preserveHookSelector(input, updated)
      if (violation) return { action: 'block', reason: violation }
      if (!jsonValuesEqual(input, updated)) {
        const recheck = await first({ ...context, input: updated })
        if (recheck?.action === 'block') return recheck
        if (recheck?.action === 'modify' && !jsonValuesEqual(recheck.input, updated)) {
          return {
            action: 'block',
            reason:
              'Tool call blocked: conflicting beforeToolCall input rewrites between interceptors.'
          }
        }
        reasons.push(reviewReason(recheck))
      }
      input = updated
    }

    const reviews = new Set(reasons.filter((reason) => reason !== undefined))
    const askReason = reviews.size > 0 ? [...reviews].join(' ') : undefined
    if (initial?.action === 'modify' || later?.action === 'modify') {
      return askReason === undefined
        ? { action: 'modify', input }
        : { action: 'modify', input, askReason }
    }
    return askReason === undefined ? { action: 'allow' } : { action: 'ask', reason: askReason }
  }
}

function composeToolInterceptors(
  first: ToolInterceptors | undefined,
  next: ToolInterceptors,
  onFirstOutput?: (output: string, context: AfterToolCallContext) => void
): ToolInterceptors {
  if (!first) return next
  const before = first.beforeToolCall
  const later = next.beforeToolCall
  const after = first.afterToolCall
  const finish = next.afterToolCall
  const combined: ToolInterceptors = {}
  if (before && later) combined.beforeToolCall = composeBeforeToolCall(before, later)
  else if (before || later) combined.beforeToolCall = before ?? later

  if (after && finish) {
    combined.afterToolCall = async (context) => {
      const firstPatch = await after(context)
      if (!firstPatch) return finish(context)
      if (firstPatch.output !== undefined) onFirstOutput?.(firstPatch.output, context)
      const current = {
        ...context,
        output: firstPatch.output ?? context.output,
        isError: firstPatch.isError ?? context.isError
      }
      if (firstPatch.details !== undefined) current.details = firstPatch.details
      if (!current.isError) delete current.errorKind
      const patch = await finish(current)
      if (!patch) return firstPatch
      const merged = { ...firstPatch }
      if (patch.output !== undefined) merged.output = patch.output
      if (patch.details !== undefined) merged.details = patch.details
      if (patch.isError !== undefined) merged.isError = patch.isError
      return merged
    }
  } else if (after || finish) combined.afterToolCall = after ?? finish
  return combined
}

export { composeBeforeToolCall, composeToolInterceptors }

import type { ChatProviderMessage, ChatProviderTextPart } from '@mico/ai-providers'
import { unsafeKnowledgeReason } from '@mico/protocol'

// Deliberately accept only complete, labelled assignments to short identifiers.
// A bare value or a reference in a request to perform work is not an assignment.
const ASSIGNMENT =
  /^(?:the\s+)?(?:(?:initial|original|previous|earlier|current|new)\s+)?([a-z][a-z -]{0,48} (?:id|identifier|ticket|code|number|version|reference))\s*(?:is(?: now)?\s+|was\s+|[:=]\s*)([a-z0-9_-]{1,64})[.!]?$/i
const REPLACEMENT =
  /^replace (?:the )?(?:(?:earlier|old|original|previous|initial) )?([a-z][a-z -]{0,48} (?:id|identifier|ticket|code|number|version|reference)) with ([a-z0-9_-]{1,64})[.!]?$/i
const CJK_ASSIGNMENT =
  /^(?:初始|原始|当前|之前的)?([\p{Script=Han}]{1,24}(?:编号|工单|标识|版本|代码|单号|ID))\s*(?:为|是|改为|[:：=])\s*([a-z0-9_-]{1,64})[。！]?$/iu
export const USER_CORRECTION_PREFIX_RE = /^(?:correction|更正|纠正|修正)\s*[:：]\s*/iu

/** Matches an explicit user correction prefix followed by a non-empty body. */
export function isUserCorrectionStatement(text: string): boolean {
  const match = USER_CORRECTION_PREFIX_RE.exec(text)
  return match !== null && match[0].length < text.length
}
const PRESERVE_EVIDENCE =
  /\b(?:not|never|must|except|pending|unknown|unresolved|unconfirmed|uncertain|timeout|timed out|failed|denied|awaiting)\b|(?:不要|不得|禁止|未决|未知|失败|待确认)/iu
const MAX_ACTIVE_FACTS = 16

interface Field {
  value: string
  superseded: Set<string>
}

interface ActiveFact {
  readonly label: string
  readonly value: string
}

interface Mention {
  readonly field: string
  readonly value: string
  readonly start: number
  covered: boolean
}

function assignment(text: string, correction: boolean) {
  if (text.length > 160 || PRESERVE_EVIDENCE.test(text)) return
  const plain = text
    .replace(/^[\s*•-]+/, '')
    .replace(/[*`]/g, '')
    .trim()
  const body = correction ? plain.replace(USER_CORRECTION_PREFIX_RE, '') : plain
  const match =
    (correction && REPLACEMENT.exec(body)) || ASSIGNMENT.exec(body) || CJK_ASSIGNMENT.exec(body)
  if (!match || !/\d/.test(match[2]) || unsafeKnowledgeReason([text])) return
  const label = match[1].replace(/\s+/g, ' ').trim()
  return { field: label.toLowerCase(), label, value: match[2] }
}

export function correctedIdentifier(text: string) {
  return USER_CORRECTION_PREFIX_RE.test(text) ? assignment(text, true) : undefined
}

/** Facts come from user clauses only. Summary prose is never a source of corrections. */
export class IdentifierCorrections {
  readonly #fields = new Map<string, Field>()
  readonly #active = new Map<string, ActiveFact>()
  readonly #mentions = new Map<ChatProviderTextPart, Mention[]>()
  readonly #pending = new Map<string, Mention[]>()

  observeFact(text: string, part: ChatProviderTextPart, offset: number): void {
    const fact = assignment(text, USER_CORRECTION_PREFIX_RE.test(text))
    if (!fact || !text.includes(fact.value)) return
    const mention = {
      field: fact.field,
      value: fact.value,
      start: offset + text.lastIndexOf(fact.value),
      covered: false
    }
    const mentions = this.#mentions.get(part) ?? []
    mentions.push(mention)
    this.#mentions.set(part, mentions)
    const pending = this.#pending.get(fact.field) ?? []
    pending.push(mention)
    this.#pending.set(fact.field, pending)
    // A later statement can refer to the previous value for a new reason.
    this.#fields.get(fact.field)?.superseded.delete(fact.value)
    this.#active.delete(fact.field)
    this.#active.set(fact.field, { label: fact.label, value: fact.value })
  }

  /** Seeds a verified prior checkpoint fact so it carries forward unless later superseded. */
  observePriorFact(text: string): void {
    const fact = assignment(text, USER_CORRECTION_PREFIX_RE.test(text))
    if (!fact) return
    const prior = this.#fields.get(fact.field)
    const superseded = prior?.superseded ?? new Set<string>()
    if (prior && prior.value !== fact.value) superseded.add(prior.value)
    superseded.delete(fact.value)
    this.#fields.set(fact.field, { value: fact.value, superseded })
    this.#active.delete(fact.field)
    this.#active.set(fact.field, { label: fact.label, value: fact.value })
  }

  /** Only the summarizer's copy changes. Protected spans never enter the mention index. */
  project(messages: readonly ChatProviderMessage[]): readonly ChatProviderMessage[] {
    if (!this.#fields.size) return messages
    return messages.map((message) => {
      if (message.role !== 'user') return message
      const parts = message.parts.map((part) => {
        if (part.type !== 'text') return part
        const mentions = this.#mentions.get(part)
        if (!mentions) return part
        let offset = 0
        let text = ''
        for (const { field, value, start, covered } of mentions) {
          if (!covered || this.#fields.get(field)?.value === value) continue
          text += part.text.slice(offset, start) + '[superseded]'
          offset = start + value.length
        }
        return offset ? { ...part, text: text + part.text.slice(offset) } : part
      })
      return { ...message, parts }
    })
  }

  /** A correction can supersede a prior pin only for the same complete field. */
  observeCorrection(text: string): string | undefined {
    const correction = correctedIdentifier(text)
    if (!correction) return
    const { field, label, value } = correction
    const prior = this.#fields.get(field)
    const superseded = prior?.superseded ?? new Set<string>()
    if (prior) superseded.add(prior.value)
    for (const item of this.#pending.get(field) ?? []) {
      item.covered = true
      superseded.add(item.value)
    }
    this.#pending.delete(field)
    superseded.delete(value)
    this.#fields.set(field, { value, superseded })
    this.#active.delete(field)
    this.#active.set(field, { label, value })
    return field
  }

  /**
   * Returns non-superseded, safe, user-originated factual assignments (newest-bounded),
   * such as `release ID: R-729` and `rollback ticket: K-463`, excluding superseded values.
   */
  activeFacts(): string[] {
    const facts: string[] = []
    for (const [field, { label, value }] of this.#active.entries()) {
      if (this.#fields.get(field)?.superseded.has(value)) continue
      const formatted = `${label}: ${value}`
      if (unsafeKnowledgeReason([formatted])) continue
      facts.push(formatted)
    }
    return facts.length > MAX_ACTIVE_FACTS ? facts.slice(-MAX_ACTIVE_FACTS) : facts
  }

  repair(prose: string): string {
    const active = new Set<string>()
    const replacements = new Map<string, string>()
    for (const { value, superseded } of this.#fields.values()) {
      active.add(value)
      for (const old of superseded) replacements.set(old, value)
    }
    for (const mentions of this.#pending.values()) {
      for (const mention of mentions) active.add(mention.value)
    }
    if (!replacements.size) return prose

    return prose
      .split(/(?<=[.!?。！？])(?=\s)|(?<=\n)/u)
      .map((sentence) => {
        if (PRESERVE_EVIDENCE.test(sentence)) return sentence
        const fact = assignment(sentence, false)
        if (fact) {
          const current = this.#fields.get(fact.field)
          return current?.superseded.has(fact.value)
            ? sentence.replace(fact.value, current.value)
            : sentence
        }

        // A historical aside may omit the field name. Require both values in
        // the same sentence and an explicit replacement cue beside the old one.
        const tokens = new Set(sentence.match(/\b[\w-]+\b/g))
        return sentence.replace(/\b[\w-]+\b/g, (token: string, offset: number) => {
          const current = replacements.get(token)
          if (!current || active.has(token) || !tokens.has(current)) return token
          const before = sentence.slice(Math.max(0, offset - 80), offset)
          const after = sentence.slice(offset + token.length, offset + token.length + 40)
          return /\b(?:superseding|replacing|formerly|previously)(?: the (?:earlier|old|previous) (?:id|identifier|value))?\s+[*`]*$/i.test(
            before
          ) || /^[*`]*\s+(?:is|was)\s+(?:obsolete|superseded)\b/i.test(after)
            ? '[superseded]'
            : token
        })
      })
      .join('')
  }
}

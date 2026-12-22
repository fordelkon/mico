import { Empty, EmptyHeader } from '@mico/ui'
import { FilePenLineIcon, FileSearchIcon, TerminalIcon } from 'lucide-react'
import type * as React from 'react'

const WORKSPACE_CUES = [
  { label: 'Inspect & trace code', Icon: FileSearchIcon },
  { label: 'Edit with live diffs', Icon: FilePenLineIcon },
  { label: 'Run & verify checks', Icon: TerminalIcon }
] as const

function StationeryVignette(): React.JSX.Element {
  return (
    <svg
      aria-hidden="true"
      className="mb-2.5 h-[4.25rem] w-[6.625rem] select-none overflow-visible"
      fill="none"
      focusable="false"
      viewBox="0 0 112 72"
    >
      {/* Grounded desk shadow derived from Looseleaf umber shade for light and dark themes */}
      <ellipse cx="48" cy="66.8" fill="var(--ll-umber)" fillOpacity="0.09" rx="34" ry="2.2" />
      {/* Back looseleaf sheet peeking behind for subtle notebook depth */}
      <path
        d="M15 15.5 C34 14 58 14.4 73.5 15.5 C74.8 32 74.4 51 73 64.5 C54 65.8 33 65.2 16 64 C14.6 48 14.5 30 15 15.5 Z"
        fill="var(--ll-paper-shade)"
        stroke="var(--ll-pencil-mark)"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.15"
      />
      {/* Front looseleaf sheet with soft graphite stroke balanced for light and dark themes */}
      <g transform="rotate(-1.5 48 37)">
        <path
          d="M21 11.5 C40 10.4 63 11 78.5 12 C79.8 29 79 49 77.8 62 C59 63.2 38 62.7 21.5 61.5 C20.3 46 20.4 26 21 11.5 Z"
          fill="var(--ll-slip)"
          stroke="var(--ll-pencil)"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.35"
        />
        {/* Margin rule */}
        <path
          d="M33.5 12.6 L33.1 60.8"
          stroke="var(--ll-rule-red)"
          strokeLinecap="round"
          strokeOpacity="0.85"
          strokeWidth="0.95"
        />
        {/* Binder punches */}
        <circle
          cx="26.8"
          cy="22.5"
          fill="var(--chat-canvas)"
          r="2.1"
          stroke="var(--ll-pencil-mark)"
          strokeWidth="1.1"
        />
        <circle
          cx="26.6"
          cy="36.8"
          fill="var(--chat-canvas)"
          r="2.1"
          stroke="var(--ll-pencil-mark)"
          strokeWidth="1.1"
        />
        <circle
          cx="26.4"
          cy="51"
          fill="var(--chat-canvas)"
          r="2.1"
          stroke="var(--ll-pencil-mark)"
          strokeWidth="1.1"
        />
        {/* Ruled writing lines with a single terracotta highlight */}
        <path
          d="M38 23.5 C48 23.2 60 23.6 72 23.4"
          stroke="var(--ll-pencil-mark)"
          strokeLinecap="round"
          strokeWidth="1.05"
        />
        <path
          d="M38 32 C46 31.6 54 32.3 64 31.8"
          stroke="var(--ll-marker)"
          strokeLinecap="round"
          strokeOpacity="0.88"
          strokeWidth="1.4"
        />
        <path
          d="M38 40.5 C49 40.2 59 40.7 70 40.4"
          stroke="var(--ll-pencil-mark)"
          strokeLinecap="round"
          strokeWidth="1.05"
        />
        <path
          d="M38 49 C45 48.8 53 49.2 61 48.9"
          stroke="var(--ll-pencil-mark)"
          strokeLinecap="round"
          strokeWidth="1.05"
        />
      </g>
      {/* Fountain pen nib resting along the right margin */}
      <path
        d="M67.5 49.5 L77.2 35.8 L86.4 30.8 L89.8 34.2 L84.8 43.4 L67.5 49.5 Z"
        fill="var(--ll-slip)"
        stroke="var(--ll-ink-soft)"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.3"
      />
      <path
        d="M84.6 31.8 L95.5 20.9 C97.1 19.3 99.6 21.8 98 23.4 L87.1 34.3"
        fill="var(--ll-paper-shade)"
        stroke="var(--ll-ink-soft)"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.3"
      />
      <path
        d="M68.2 48.8 L78.2 39.2"
        stroke="var(--ll-ink-soft)"
        strokeLinecap="round"
        strokeWidth="1.1"
      />
      <circle cx="79.2" cy="38.2" fill="var(--ll-marker)" r="1.45" />
      {/* Whisper-quiet terracotta glint near the pen cap */}
      <path
        d="M94.2 14.4 L95.4 10.6"
        stroke="var(--ll-marker)"
        strokeLinecap="round"
        strokeOpacity="0.45"
        strokeWidth="1.05"
      />
      <path
        d="M99.8 16.8 L103.4 15.2"
        stroke="var(--ll-marker)"
        strokeLinecap="round"
        strokeOpacity="0.45"
        strokeWidth="1.05"
      />
    </svg>
  )
}

function EmptyConversation(): React.JSX.Element {
  return (
    <Empty aria-label="Empty conversation" className="flex-none gap-0 p-0 pb-7 sm:pb-8" ink={false}>
      <EmptyHeader className="w-full max-w-[42rem] gap-3">
        <StationeryVignette />
        <h1 className="font-serif text-[1.875rem] leading-[1.14] font-normal tracking-[-0.025em] text-text-primary sm:text-[2.375rem]">
          How can I help you today?
        </h1>
        <p className="max-w-[34rem] font-sans text-sm leading-[1.6] text-text-tertiary dark:text-text-secondary/80">
          A quiet desk for inspecting code, drafting live diffs, and verifying checks together.
        </p>
        <ul
          aria-label="Workspace capabilities"
          className="mt-2 flex flex-wrap items-center justify-center gap-2 text-xs text-text-secondary/85 dark:text-text-secondary/90"
        >
          {WORKSPACE_CUES.map(({ label, Icon }) => (
            <li
              className="inline-flex items-center gap-1.5 rounded-full border border-border-subtle/75 bg-surface-secondary/60 px-3 py-1 shadow-2xs dark:border-border-subtle/85 dark:bg-surface-primary/55"
              key={label}
            >
              <Icon
                aria-hidden="true"
                className="size-3.5 shrink-0 text-brand/85 dark:text-brand"
              />
              <span className="tracking-[-0.005em]">{label}</span>
            </li>
          ))}
        </ul>
      </EmptyHeader>
    </Empty>
  )
}

export { EmptyConversation }

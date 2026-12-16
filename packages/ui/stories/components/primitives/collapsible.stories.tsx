import { Button } from '@mico/ui'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from '@mico/ui/components/primitives/collapsible'
import { InkProvider } from '@mico/ui/lib/ink/index'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { ChevronRightIcon } from 'lucide-react'

const meta = {
  title: 'Components/Primitives/Collapsible',
  component: Collapsible,
  parameters: {
    layout: 'centered'
  },
  tags: ['autodocs'],
  decorators: [
    (Story) => (
      <InkProvider density="comfortable">
        <div className="w-80">
          <Story />
        </div>
      </InkProvider>
    )
  ]
} satisfies Meta<typeof Collapsible>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <Collapsible defaultOpen>
      <CollapsibleTrigger asChild>
        <Button variant="ghost" size="sm" className="w-full justify-start gap-1.5">
          <ChevronRightIcon className="transition-transform group-data-[state=open]/collapsible-trigger:rotate-90" />
          Workspace Threads (3)
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent marginRule className="mt-2 space-y-1 text-sm text-muted-foreground">
        <div>Design token bridge</div>
        <div>Sidebar resize thresholds</div>
        <div>Release checklist</div>
      </CollapsibleContent>
    </Collapsible>
  )
}

export const MarginRules: Story = {
  render: () => (
    <div className="flex flex-col gap-4">
      <Collapsible defaultOpen>
        <CollapsibleTrigger asChild>
          <Button variant="outline" size="sm">
            Dashed Pencil Rule
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent marginRule="dashed" className="mt-2 text-sm text-muted-foreground">
          Grouped tool calls and step summaries.
        </CollapsibleContent>
      </Collapsible>
      <Collapsible defaultOpen>
        <CollapsibleTrigger asChild>
          <Button variant="outline" size="sm">
            Accent Notice Rule
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent marginRule="accent" className="mt-2 text-sm text-muted-foreground">
          Custom provider endpoints override default telemetry routing.
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}

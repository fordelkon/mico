import { Badge } from '@mico/ui/components/primitives/badge'
import { InkProvider } from '@mico/ui/lib/ink/index'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { CheckIcon, SparklesIcon } from 'lucide-react'

const meta = {
  title: 'Components/Primitives/Badge',
  component: Badge,
  parameters: {
    layout: 'centered'
  },
  tags: ['autodocs'],
  decorators: [
    (Story) => (
      <InkProvider density="comfortable">
        <Story />
      </InkProvider>
    )
  ],
  args: {
    children: 'Badge'
  }
} satisfies Meta<typeof Badge>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}

export const Variants: Story = {
  render: () => (
    <div className="flex flex-wrap items-center gap-2.5">
      <Badge>Default</Badge>
      <Badge variant="secondary">Secondary</Badge>
      <Badge variant="destructive">Destructive</Badge>
      <Badge variant="outline">Outline</Badge>
      <Badge variant="ghost">Ghost</Badge>
      <Badge variant="success">
        <CheckIcon />
        Success
      </Badge>
      <Badge variant="warning">Warning</Badge>
    </div>
  )
}

export const SizesAndCounts: Story = {
  render: () => (
    <div className="flex flex-wrap items-center gap-3">
      <Badge size="sm">Small</Badge>
      <Badge size="default">
        <SparklesIcon />
        Default
      </Badge>
      <Badge size="lg">Large</Badge>
      <Badge count={8} />
      <Badge count={128} max={99} variant="destructive" />
      <Badge count={7} tally variant="secondary" />
    </div>
  )
}

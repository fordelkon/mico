import { SegmentedControl } from '@mico/ui'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'

const options = [
  { value: 'short', label: 'Short' },
  { value: 'long', label: 'Long' },
  { value: 'none', label: 'Off' }
] as const

const meta = {
  title: 'Components/Composites/SegmentedControl',
  component: SegmentedControl,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
  args: {
    'aria-label': 'Cache retention',
    onValueChange: () => undefined,
    options,
    value: 'short'
  }
} satisfies Meta<typeof SegmentedControl>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: function InteractiveSegmented(args) {
    const [value, setValue] = useState<'short' | 'long' | 'none'>('short')
    return <SegmentedControl {...args} onValueChange={setValue} options={options} value={value} />
  }
}

export const Disabled: Story = {
  args: {
    disabled: true
  }
}

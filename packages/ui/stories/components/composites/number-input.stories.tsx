import { NumberInput } from '@mico/ui'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'

const meta = {
  title: 'Components/Composites/NumberInput',
  component: NumberInput,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
  args: {
    'aria-label': 'Shell timeout',
    max: 600,
    min: 5,
    onCommit: () => undefined,
    step: 5,
    unit: 'sec',
    value: 30
  }
} satisfies Meta<typeof NumberInput>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: function InteractiveNumberInput(args) {
    const [value, setValue] = useState<number | null>(args.value)
    return <NumberInput {...args} onCommit={setValue} value={value} />
  }
}

export const NullableAuto: Story = {
  render: function NullableExample() {
    const [value, setValue] = useState<number | null>(null)
    return (
      <NumberInput
        aria-label="Input budget cap"
        clearLabel="Reset to Auto"
        coarseStep={32_768}
        emptyStartValue={48_000}
        max={2_000_000}
        min={4_096}
        nullable
        onCommit={setValue}
        placeholder="Auto"
        step={4_096}
        unit="tok"
        value={value}
      />
    )
  }
}

export const Disabled: Story = {
  args: {
    disabled: true
  }
}

import { Field, FieldLabel } from '@mico/ui/components/primitives/field'
import {
  RadioCardItem,
  RadioGroup,
  RadioGroupItem
} from '@mico/ui/components/primitives/radio-group'
import { InkProvider } from '@mico/ui/lib/ink/index'
import type { Meta, StoryObj } from '@storybook/react-vite'

const meta = {
  title: 'Components/Primitives/RadioGroup',
  component: RadioGroup,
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
  ]
} satisfies Meta<typeof RadioGroup>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <RadioGroup defaultValue="system" aria-label="Color mode">
      <Field orientation="horizontal">
        <RadioGroupItem id="mode-light" value="light" />
        <FieldLabel htmlFor="mode-light">Light</FieldLabel>
      </Field>
      <Field orientation="horizontal">
        <RadioGroupItem id="mode-dark" value="dark" />
        <FieldLabel htmlFor="mode-dark">Dark</FieldLabel>
      </Field>
      <Field orientation="horizontal">
        <RadioGroupItem id="mode-system" value="system" />
        <FieldLabel htmlFor="mode-system">System</FieldLabel>
      </Field>
    </RadioGroup>
  )
}

export const ThemeCards: Story = {
  render: () => (
    <RadioGroup
      defaultValue="warm"
      aria-label="Paper theme"
      className="grid w-96 grid-cols-3 gap-3"
    >
      <RadioCardItem value="warm">
        <span className="text-sm font-semibold">Warm</span>
        <span className="text-xs text-muted-foreground">Terracotta &amp; cream</span>
      </RadioCardItem>
      <RadioCardItem value="slate">
        <span className="text-sm font-semibold">Slate</span>
        <span className="text-xs text-muted-foreground">Cool graphite</span>
      </RadioCardItem>
      <RadioCardItem value="forest">
        <span className="text-sm font-semibold">Forest</span>
        <span className="text-xs text-muted-foreground">Moss &amp; pine</span>
      </RadioCardItem>
    </RadioGroup>
  )
}

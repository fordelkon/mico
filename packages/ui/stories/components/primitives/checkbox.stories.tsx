import { Checkbox } from '@mico/ui/components/primitives/checkbox'
import { Field, FieldLabel } from '@mico/ui/components/primitives/field'
import { InkProvider } from '@mico/ui/lib/ink/index'
import type { Meta, StoryObj } from '@storybook/react-vite'

const meta = {
  title: 'Components/Primitives/Checkbox',
  component: Checkbox,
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
} satisfies Meta<typeof Checkbox>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <Field orientation="horizontal">
      <Checkbox id="story-checkbox-default" defaultChecked />
      <FieldLabel htmlFor="story-checkbox-default">Enable hand-drawn ink frames</FieldLabel>
    </Field>
  )
}

export const States: Story = {
  render: () => (
    <div className="flex flex-col gap-3">
      <Field orientation="horizontal">
        <Checkbox id="cb-unchecked" />
        <FieldLabel htmlFor="cb-unchecked">Unchecked</FieldLabel>
      </Field>
      <Field orientation="horizontal">
        <Checkbox id="cb-checked" defaultChecked />
        <FieldLabel htmlFor="cb-checked">Checked</FieldLabel>
      </Field>
      <Field orientation="horizontal">
        <Checkbox id="cb-mixed" checked="indeterminate" />
        <FieldLabel htmlFor="cb-mixed">Indeterminate</FieldLabel>
      </Field>
      <Field orientation="horizontal" invalid>
        <Checkbox id="cb-invalid" aria-invalid="true" />
        <FieldLabel htmlFor="cb-invalid">Invalid</FieldLabel>
      </Field>
      <Field orientation="horizontal" disabled>
        <Checkbox id="cb-disabled" disabled defaultChecked />
        <FieldLabel htmlFor="cb-disabled">Disabled</FieldLabel>
      </Field>
      <Field orientation="horizontal">
        <Checkbox id="cb-plain" ink={false} defaultChecked />
        <FieldLabel htmlFor="cb-plain">Plain fallback (ink=false)</FieldLabel>
      </Field>
    </div>
  )
}

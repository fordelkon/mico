import { Input } from '@mico/ui'
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel
} from '@mico/ui/components/primitives/field'
import { InkProvider } from '@mico/ui/lib/ink/index'
import type { Meta, StoryObj } from '@storybook/react-vite'

const meta = {
  title: 'Components/Primitives/Field',
  component: Field,
  parameters: {
    layout: 'centered'
  },
  tags: ['autodocs'],
  decorators: [
    (Story) => (
      <InkProvider density="comfortable">
        <div className="w-88">
          <Story />
        </div>
      </InkProvider>
    )
  ]
} satisfies Meta<typeof Field>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <Field>
      <FieldLabel htmlFor="story-field-url">Provider Base URL</FieldLabel>
      <Input id="story-field-url" placeholder="https://api.example.com/v1" />
      <FieldDescription>Leave blank to use the default vendor endpoint.</FieldDescription>
    </Field>
  )
}

export const Invalid: Story = {
  render: () => (
    <Field invalid>
      <FieldLabel htmlFor="story-field-key">API Key</FieldLabel>
      <Input id="story-field-key" aria-invalid="true" defaultValue="sk-invalid" />
      <FieldError>Key must be at least 32 characters long.</FieldError>
    </Field>
  )
}

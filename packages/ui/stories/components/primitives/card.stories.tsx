import { Button } from '@mico/ui'
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle
} from '@mico/ui/components/primitives/card'
import { InkProvider } from '@mico/ui/lib/ink/index'
import type { Meta, StoryObj } from '@storybook/react-vite'

const meta = {
  title: 'Components/Primitives/Card',
  component: Card,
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
} satisfies Meta<typeof Card>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <Card className="w-88">
      <CardHeader bordered>
        <CardTitle>Workspace Defaults</CardTitle>
        <CardDescription>Configure stationery density and approval prompts.</CardDescription>
        <CardAction>
          <Button variant="outline" size="sm">
            Reset
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="text-sm text-muted-foreground">
        Changes apply immediately across open chats and settings panels.
      </CardContent>
      <CardFooter bordered className="justify-end gap-2">
        <Button variant="ghost" size="sm">
          Cancel
        </Button>
        <Button size="sm">Save</Button>
      </CardFooter>
    </Card>
  )
}

export const RuleStyles: Story = {
  render: () => (
    <div className="flex flex-wrap gap-4">
      {(['pencil', 'dashed', 'wavy'] as const).map((rule) => (
        <Card key={rule} className="w-64">
          <CardHeader bordered rule={rule}>
            <CardTitle className="capitalize">{rule} rule</CardTitle>
            <CardDescription>Hand-drawn section divider</CardDescription>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            Card content separated with a {rule} pencil line.
          </CardContent>
        </Card>
      ))}
    </div>
  )
}

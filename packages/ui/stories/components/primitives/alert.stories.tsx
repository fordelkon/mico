import { Alert, AlertDescription, AlertTitle } from '@mico/ui/components/primitives/alert'
import { InkProvider } from '@mico/ui/lib/ink/index'
import type { Meta, StoryObj } from '@storybook/react-vite'
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  InfoIcon,
  OctagonAlertIcon,
  StickyNoteIcon
} from 'lucide-react'

const meta = {
  title: 'Components/Primitives/Alert',
  component: Alert,
  parameters: {
    layout: 'centered'
  },
  tags: ['autodocs'],
  decorators: [
    (Story) => (
      <InkProvider density="comfortable">
        <div className="w-[min(32rem,85vw)]">
          <Story />
        </div>
      </InkProvider>
    )
  ]
} satisfies Meta<typeof Alert>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <Alert>
      <InfoIcon />
      <AlertTitle>Local context indexed</AlertTitle>
      <AlertDescription>Workspace memory is ready for semantic recall.</AlertDescription>
    </Alert>
  )
}

export const Variants: Story = {
  render: () => (
    <div className="flex flex-col gap-3">
      <Alert variant="info" role="status">
        <InfoIcon />
        <AlertTitle>Info</AlertTitle>
        <AlertDescription>MCP server discovery runs automatically on startup.</AlertDescription>
      </Alert>
      <Alert variant="success" role="status">
        <CheckCircle2Icon />
        <AlertTitle>Success</AlertTitle>
        <AlertDescription>Provider credentials verified.</AlertDescription>
      </Alert>
      <Alert variant="warning">
        <AlertTriangleIcon />
        <AlertTitle>Warning</AlertTitle>
        <AlertDescription>Approaching context window limit; compaction advised.</AlertDescription>
      </Alert>
      <Alert variant="destructive">
        <OctagonAlertIcon />
        <AlertTitle>Connection failed</AlertTitle>
        <AlertDescription>The endpoint refused the request with HTTP 401.</AlertDescription>
      </Alert>
      <Alert variant="note" role="status">
        <StickyNoteIcon />
        <AlertTitle>Stationery note</AlertTitle>
        <AlertDescription>Use Command+K to jump between recent threads.</AlertDescription>
      </Alert>
    </div>
  )
}

import { Stamp } from '@mico/ui/components/primitives/stamp'
import { InkProvider } from '@mico/ui/lib/ink/index'
import type { Meta, StoryObj } from '@storybook/react-vite'

const meta = {
  title: 'Components/Primitives/Stamp',
  component: Stamp,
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
    text: 'APPROVAL REQUIRED',
    tone: 'red',
    contour: 'rect'
  }
} satisfies Meta<typeof Stamp>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}

export const StatusGallery: Story = {
  render: () => (
    <div className="flex max-w-xl flex-wrap items-center justify-center gap-5">
      <Stamp text="APPROVAL REQUIRED" tone="red" contour="rect" dashed ghost />
      <Stamp text="MCP CALL" tone="blue" contour="pill" />
      <Stamp text="STOPPED" tone="pencil" contour="rect" />
      <Stamp text="COMPACTED" tone="ink" contour="pill" dashed />
      <Stamp text="APPLIED" tone="green" contour="rect" />
      <Stamp text="DEFAULT" tone="marker" contour="pill" size="sm" />
      <Stamp text="READY" sub="SYNCED" tone="green" contour="circle" stars={2} />
      <Stamp text="BLOCKERS" tone="red" contour="circle" dashed size={80} />
    </div>
  )
}

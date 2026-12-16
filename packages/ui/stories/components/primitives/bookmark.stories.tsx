import { Bookmark, BookmarkRibbon } from '@mico/ui/components/primitives/bookmark'
import { Paper } from '@mico/ui/components/primitives/paper'
import { InkProvider } from '@mico/ui/lib/ink/index'
import type { Meta, StoryObj } from '@storybook/react-vite'

const meta = {
  title: 'Components/Primitives/Bookmark',
  component: Bookmark,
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
    tone: 'marker',
    defaultPressed: true,
    children: 'Pin workspace'
  }
} satisfies Meta<typeof Bookmark>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}

export const TonesAndRibbons: Story = {
  render: () => (
    <div className="flex flex-col items-center gap-6">
      <div className="flex items-start gap-4">
        {(['marker', 'red', 'green', 'blue', 'hi'] as const).map((tone) => (
          <Bookmark key={tone} tone={tone} defaultPressed>
            Pin {tone}
          </Bookmark>
        ))}
      </div>
      <Paper stock="card" className="relative w-72 p-5 pt-6">
        <BookmarkRibbon tone="red" className="absolute -top-1 right-4" />
        <div className="text-sm font-semibold">Pinned Workspace</div>
        <p className="mt-1 text-xs text-muted-foreground">
          Static ribbon accent mounted to a paper card edge.
        </p>
      </Paper>
    </div>
  )
}

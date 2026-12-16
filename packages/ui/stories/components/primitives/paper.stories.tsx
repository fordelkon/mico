import { Paper } from '@mico/ui/components/primitives/paper'
import { InkProvider } from '@mico/ui/lib/ink/index'
import type { Meta, StoryObj } from '@storybook/react-vite'

const meta = {
  title: 'Components/Primitives/Paper',
  component: Paper,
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
    children: 'Handcrafted stationery container',
    className: 'w-72 p-5'
  }
} satisfies Meta<typeof Paper>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}

export const Stocks: Story = {
  render: () => (
    <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
      {(['paper', 'card', 'slip', 'pad', 'note'] as const).map((stock) => (
        <Paper key={stock} stock={stock} className="w-44 p-4">
          <div className="text-sm font-semibold capitalize">{stock}</div>
          <p className="mt-1 text-xs text-muted-foreground">Stationery surface</p>
        </Paper>
      ))}
    </div>
  )
}

export const RulesAndShadows: Story = {
  render: () => (
    <div className="flex flex-wrap gap-5">
      <Paper stock="paper" rules="ruled" shadow="paper" className="h-32 w-52 p-4">
        <span className="text-sm font-medium">Ruled notebook</span>
      </Paper>
      <Paper stock="card" rules="dots" shadow="card" elevated className="h-32 w-52 p-4">
        <span className="text-sm font-medium">Dot-grid index card</span>
      </Paper>
      <Paper stock="slip" ink={false} shadow="hair" className="h-32 w-52 p-4">
        <span className="text-sm font-medium">Plain fallback (ink=false)</span>
      </Paper>
    </div>
  )
}

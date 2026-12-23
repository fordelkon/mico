import { Tabs, TabsContent, TabsList, TabsTrigger } from '@mico/ui/components/primitives/tabs'
import { InkProvider } from '@mico/ui/lib/ink'
import type { Meta, StoryObj } from '@storybook/react-vite'

const meta = {
  title: 'Components/Primitives/Tabs',
  component: Tabs,
  parameters: {
    layout: 'centered'
  },
  tags: ['autodocs'],
  decorators: [
    (Story) => (
      <InkProvider density="comfortable">
        <div className="w-[min(28rem,85vw)]">
          <Story />
        </div>
      </InkProvider>
    )
  ]
} satisfies Meta<typeof Tabs>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: () => (
    <Tabs defaultValue="general">
      <TabsList>
        <TabsTrigger value="general">General</TabsTrigger>
        <TabsTrigger value="models">Models</TabsTrigger>
        <TabsTrigger value="mcp">MCP</TabsTrigger>
      </TabsList>
      <TabsContent value="general" className="rounded-md border border-border-subtle p-4 text-sm">
        General preferences and keyboard shortcuts.
      </TabsContent>
      <TabsContent value="models" className="rounded-md border border-border-subtle p-4 text-sm">
        Configure default chat and tool-calling models.
      </TabsContent>
      <TabsContent value="mcp" className="rounded-md border border-border-subtle p-4 text-sm">
        Manage local and remote Model Context Protocol servers.
      </TabsContent>
    </Tabs>
  )
}

export const LineAndVertical: Story = {
  render: () => (
    <Tabs defaultValue="appearance" orientation="vertical">
      <TabsList variant="line">
        <TabsTrigger value="appearance">Appearance</TabsTrigger>
        <TabsTrigger value="providers">Providers</TabsTrigger>
        <TabsTrigger value="memory">Memory</TabsTrigger>
      </TabsList>
      <TabsContent
        value="appearance"
        className="rounded-md border border-border-subtle p-4 text-sm"
      >
        Switch light, dark, and preset paper themes.
      </TabsContent>
      <TabsContent value="providers" className="rounded-md border border-border-subtle p-4 text-sm">
        Provider base URLs and credentials.
      </TabsContent>
      <TabsContent value="memory" className="rounded-md border border-border-subtle p-4 text-sm">
        Scoped project memory settings.
      </TabsContent>
    </Tabs>
  )
}

export const Segmented: Story = {
  render: () => (
    <Tabs defaultValue="preview">
      <TabsList variant="segmented">
        <TabsTrigger value="preview">Preview</TabsTrigger>
        <TabsTrigger value="code">Code</TabsTrigger>
      </TabsList>
      <TabsContent value="preview" className="rounded-md border border-border-subtle p-4 text-sm">
        Rendered Markdown preview.
      </TabsContent>
      <TabsContent value="code" className="rounded-md border border-border-subtle p-4 text-sm">
        Raw SKILL.md source text.
      </TabsContent>
    </Tabs>
  )
}

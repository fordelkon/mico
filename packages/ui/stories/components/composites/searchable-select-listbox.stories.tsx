import { Button, SearchableSelectListbox } from '@mico/ui'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'

type ThemeOption = {
  id: string
  label: string
}

const themeOptions: readonly ThemeOption[] = [
  { id: 'github-light', label: 'GitHub Light' },
  { id: 'github-dark', label: 'GitHub Dark' },
  { id: 'nord', label: 'Nord' },
  { id: 'tokyo-night', label: 'Tokyo Night' }
]

const meta = {
  title: 'Components/Composites/SearchableSelectListbox',
  component: SearchableSelectListbox<ThemeOption>,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
  args: {
    contentClassName: 'w-64',
    emptyMessage: 'No themes found.',
    getItemKey: (item) => item.id,
    getItemText: (item) => item.label,
    items: themeOptions,
    listboxLabel: 'Themes',
    onSelect: () => undefined,
    searchLabel: 'Search themes',
    searchPlaceholder: 'Search themes',
    selectedKey: 'nord',
    trigger: (
      <Button ink={false} type="button" variant="outline">
        Nord
      </Button>
    )
  }
} satisfies Meta<typeof SearchableSelectListbox<ThemeOption>>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {
  render: function InteractiveListbox(args) {
    const [selected, setSelected] = useState<ThemeOption>(themeOptions[2])
    return (
      <SearchableSelectListbox
        {...args}
        onSelect={setSelected}
        selectedKey={selected.id}
        trigger={
          <Button ink={false} type="button" variant="outline">
            {selected.label}
          </Button>
        }
      />
    )
  }
}

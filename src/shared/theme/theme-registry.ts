const appearances = ['light', 'dark'] as const
const themePresetIds = [
  'mico-default',
  'nord',
  'one-nord-light',
  'tokyo-night',
  'catppuccin-mocha',
  'catppuccin-latte',
  'gruvbox-dark',
  'gruvbox-light',
  'material-palenight',
  'material-lighter',
  'rose-pine-moon',
  'rose-pine-dawn',
  'solarized-dark',
  'solarized-light',
  'vitesse-dark',
  'vitesse-light',
  'dracula',
  'monokai',
  'one-dark-pro'
] as const
const codeThemeIds = [
  'auto',
  'github-dark',
  'github-light',
  'nord',
  'tokyo-night',
  'catppuccin-mocha',
  'catppuccin-latte',
  'gruvbox-dark-medium',
  'gruvbox-light-medium',
  'material-theme-palenight',
  'material-theme-lighter',
  'rose-pine-moon',
  'rose-pine-dawn',
  'solarized-dark',
  'solarized-light',
  'vitesse-dark',
  'vitesse-light',
  'dracula',
  'monokai',
  'one-dark-pro'
] as const

type Appearance = (typeof appearances)[number]
type ThemePresetId = (typeof themePresetIds)[number]
type CodeThemeId = (typeof codeThemeIds)[number]

type ThemePreviewPalette = {
  canvas: string
  accent: string
  secondary: string
  ink: string
}

type ThemePreset = {
  id: ThemePresetId
  label: string
  previewPalette: Partial<Record<Appearance, ThemePreviewPalette>>
  shikiThemes: Partial<Record<Appearance, string>>
  supportedAppearances: readonly Appearance[]
  swatches: readonly string[]
  windowBackgroundColors: Partial<Record<Appearance, string>>
}

type CodeTheme = {
  id: Exclude<CodeThemeId, 'auto'>
  label: string
  appearance: Appearance
  shikiTheme: string
}

const defaultWindowBackgroundColors = {
  dark: '#262624',
  light: '#faf9f5'
} as const satisfies Record<Appearance, string>

const themePresets: readonly ThemePreset[] = [
  {
    id: 'mico-default',
    label: 'Mico Default',
    previewPalette: {
      dark: { canvas: '#262624', accent: '#d97757', secondary: '#9c9a92', ink: '#faf9f5' },
      light: { canvas: '#f5f4ed', accent: '#d97757', secondary: '#73726c', ink: '#141413' }
    },
    shikiThemes: { dark: 'github-dark', light: 'github-light' },
    supportedAppearances: appearances,
    swatches: ['#d97757', '#f5f4ed', '#141413', '#73726c'],
    windowBackgroundColors: defaultWindowBackgroundColors
  },
  {
    id: 'nord',
    label: 'Nord',
    previewPalette: {
      dark: { canvas: '#2e3440', accent: '#88c0d0', secondary: '#a3be8c', ink: '#eceff4' }
    },
    shikiThemes: { dark: 'nord' },
    supportedAppearances: ['dark'],
    swatches: ['#2e3440', '#88c0d0', '#a3be8c', '#bf616a'],
    windowBackgroundColors: { dark: '#2e3440' }
  },
  {
    id: 'one-nord-light',
    label: 'One Nord Light',
    previewPalette: {
      light: { canvas: '#eff2f7', accent: '#5e81ac', secondary: '#81a1c1', ink: '#2e3440' }
    },
    shikiThemes: { light: 'github-light' },
    supportedAppearances: ['light'],
    swatches: ['#eceff4', '#5e81ac', '#81a1c1', '#88c0d0'],
    windowBackgroundColors: { light: '#eff2f7' }
  },
  {
    id: 'tokyo-night',
    label: 'Tokyo Night',
    previewPalette: {
      dark: { canvas: '#1a1b26', accent: '#7aa2f7', secondary: '#bb9af7', ink: '#c0caf5' }
    },
    shikiThemes: { dark: 'tokyo-night' },
    supportedAppearances: ['dark'],
    swatches: ['#1a1b26', '#7aa2f7', '#bb9af7', '#f7768e'],
    windowBackgroundColors: { dark: '#1f2335' }
  },
  {
    id: 'catppuccin-mocha',
    label: 'Catppuccin Mocha',
    previewPalette: {
      dark: { canvas: '#1e1e2e', accent: '#cba6f7', secondary: '#a6e3a1', ink: '#cdd6f4' }
    },
    shikiThemes: { dark: 'catppuccin-mocha' },
    supportedAppearances: ['dark'],
    swatches: ['#1e1e2e', '#cba6f7', '#a6e3a1', '#f5e0dc'],
    windowBackgroundColors: { dark: '#181825' }
  },
  {
    id: 'catppuccin-latte',
    label: 'Catppuccin Latte',
    previewPalette: {
      light: { canvas: '#eff1f5', accent: '#8839ef', secondary: '#40a02b', ink: '#4c4f69' }
    },
    shikiThemes: { light: 'catppuccin-latte' },
    supportedAppearances: ['light'],
    swatches: ['#eff1f5', '#8839ef', '#40a02b', '#dc8a78'],
    windowBackgroundColors: { light: '#eff1f5' }
  },
  {
    id: 'gruvbox-dark',
    label: 'Gruvbox Dark',
    previewPalette: {
      dark: { canvas: '#282828', accent: '#d79921', secondary: '#b8bb26', ink: '#ebdbb2' }
    },
    shikiThemes: { dark: 'gruvbox-dark-medium' },
    supportedAppearances: ['dark'],
    swatches: ['#282828', '#d79921', '#b8bb26', '#fb4934'],
    windowBackgroundColors: { dark: '#282828' }
  },
  {
    id: 'gruvbox-light',
    label: 'Gruvbox Light',
    previewPalette: {
      light: { canvas: '#fbf1c7', accent: '#b57614', secondary: '#79740e', ink: '#3c3836' }
    },
    shikiThemes: { light: 'gruvbox-light-medium' },
    supportedAppearances: ['light'],
    swatches: ['#fbf1c7', '#b57614', '#79740e', '#cc241d'],
    windowBackgroundColors: { light: '#fbf1c7' }
  },
  {
    id: 'material-palenight',
    label: 'Material Palenight',
    previewPalette: {
      dark: { canvas: '#292d3e', accent: '#c792ea', secondary: '#82aaff', ink: '#a6accd' }
    },
    shikiThemes: { dark: 'material-theme-palenight' },
    supportedAppearances: ['dark'],
    swatches: ['#292d3e', '#c792ea', '#82aaff', '#a6accd'],
    windowBackgroundColors: { dark: '#1b1e2b' }
  },
  {
    id: 'material-lighter',
    label: 'Material Lighter',
    previewPalette: {
      light: { canvas: '#fafafa', accent: '#7c4dff', secondary: '#0288d1', ink: '#263238' }
    },
    shikiThemes: { light: 'material-theme-lighter' },
    supportedAppearances: ['light'],
    swatches: ['#fafafa', '#7c4dff', '#0288d1', '#263238'],
    windowBackgroundColors: { light: '#fafafa' }
  },
  {
    id: 'rose-pine-moon',
    label: 'Rose Pine Moon',
    previewPalette: {
      dark: { canvas: '#232136', accent: '#c4a7e7', secondary: '#9ccfd8', ink: '#e0def4' }
    },
    shikiThemes: { dark: 'rose-pine-moon' },
    supportedAppearances: ['dark'],
    swatches: ['#232136', '#c4a7e7', '#9ccfd8', '#e0def4'],
    windowBackgroundColors: { dark: '#232136' }
  },
  {
    id: 'rose-pine-dawn',
    label: 'Rose Pine Dawn',
    previewPalette: {
      light: { canvas: '#faf4ed', accent: '#907aa9', secondary: '#56949f', ink: '#575279' }
    },
    shikiThemes: { light: 'rose-pine-dawn' },
    supportedAppearances: ['light'],
    swatches: ['#faf4ed', '#907aa9', '#56949f', '#575279'],
    windowBackgroundColors: { light: '#faf4ed' }
  },
  {
    id: 'solarized-dark',
    label: 'Solarized Dark',
    previewPalette: {
      dark: { canvas: '#002b36', accent: '#268bd2', secondary: '#2aa198', ink: '#fdf6e3' }
    },
    shikiThemes: { dark: 'solarized-dark' },
    supportedAppearances: ['dark'],
    swatches: ['#002b36', '#268bd2', '#2aa198', '#fdf6e3'],
    windowBackgroundColors: { dark: '#002b36' }
  },
  {
    id: 'solarized-light',
    label: 'Solarized Light',
    previewPalette: {
      light: { canvas: '#fdf6e3', accent: '#268bd2', secondary: '#2aa198', ink: '#073642' }
    },
    shikiThemes: { light: 'solarized-light' },
    supportedAppearances: ['light'],
    swatches: ['#fdf6e3', '#268bd2', '#2aa198', '#073642'],
    windowBackgroundColors: { light: '#fdf6e3' }
  },
  {
    id: 'vitesse-dark',
    label: 'Vitesse Dark',
    previewPalette: {
      dark: { canvas: '#121212', accent: '#4d9375', secondary: '#80a665', ink: '#dbd7ca' }
    },
    shikiThemes: { dark: 'vitesse-dark' },
    supportedAppearances: ['dark'],
    swatches: ['#121212', '#4d9375', '#80a665', '#dbd7ca'],
    windowBackgroundColors: { dark: '#121212' }
  },
  {
    id: 'vitesse-light',
    label: 'Vitesse Light',
    previewPalette: {
      light: { canvas: '#fcfcfb', accent: '#1c6b48', secondary: '#758575', ink: '#393a34' }
    },
    shikiThemes: { light: 'vitesse-light' },
    supportedAppearances: ['light'],
    swatches: ['#ffffff', '#1c6b48', '#758575', '#393a34'],
    windowBackgroundColors: { light: '#fcfcfb' }
  },
  {
    id: 'dracula',
    label: 'Dracula',
    previewPalette: {
      dark: { canvas: '#282a36', accent: '#bd93f9', secondary: '#50fa7b', ink: '#f8f8f2' }
    },
    shikiThemes: { dark: 'dracula' },
    supportedAppearances: ['dark'],
    swatches: ['#282a36', '#bd93f9', '#50fa7b', '#f8f8f2'],
    windowBackgroundColors: { dark: '#21222c' }
  },
  {
    id: 'monokai',
    label: 'Monokai',
    previewPalette: {
      dark: { canvas: '#272822', accent: '#f92672', secondary: '#a6e22e', ink: '#f8f8f2' }
    },
    shikiThemes: { dark: 'monokai' },
    supportedAppearances: ['dark'],
    swatches: ['#272822', '#f92672', '#a6e22e', '#f8f8f2'],
    windowBackgroundColors: { dark: '#1e1f1c' }
  },
  {
    id: 'one-dark-pro',
    label: 'One Dark Pro',
    previewPalette: {
      dark: { canvas: '#282c34', accent: '#c678dd', secondary: '#98c379', ink: '#abb2bf' }
    },
    shikiThemes: { dark: 'one-dark-pro' },
    supportedAppearances: ['dark'],
    swatches: ['#282c34', '#c678dd', '#98c379', '#abb2bf'],
    windowBackgroundColors: { dark: '#21252b' }
  }
]

const codeThemes: readonly CodeTheme[] = [
  {
    id: 'github-dark',
    label: 'GitHub Dark',
    appearance: 'dark',
    shikiTheme: 'github-dark'
  },
  {
    id: 'github-light',
    label: 'GitHub Light',
    appearance: 'light',
    shikiTheme: 'github-light'
  },
  { id: 'nord', label: 'Nord', appearance: 'dark', shikiTheme: 'nord' },
  { id: 'tokyo-night', label: 'Tokyo Night', appearance: 'dark', shikiTheme: 'tokyo-night' },
  {
    id: 'catppuccin-mocha',
    label: 'Catppuccin Mocha',
    appearance: 'dark',
    shikiTheme: 'catppuccin-mocha'
  },
  {
    id: 'catppuccin-latte',
    label: 'Catppuccin Latte',
    appearance: 'light',
    shikiTheme: 'catppuccin-latte'
  },
  {
    id: 'gruvbox-dark-medium',
    label: 'Gruvbox Dark',
    appearance: 'dark',
    shikiTheme: 'gruvbox-dark-medium'
  },
  {
    id: 'gruvbox-light-medium',
    label: 'Gruvbox Light',
    appearance: 'light',
    shikiTheme: 'gruvbox-light-medium'
  },
  {
    id: 'material-theme-palenight',
    label: 'Material Palenight',
    appearance: 'dark',
    shikiTheme: 'material-theme-palenight'
  },
  {
    id: 'material-theme-lighter',
    label: 'Material Lighter',
    appearance: 'light',
    shikiTheme: 'material-theme-lighter'
  },
  {
    id: 'rose-pine-moon',
    label: 'Rose Pine Moon',
    appearance: 'dark',
    shikiTheme: 'rose-pine-moon'
  },
  {
    id: 'rose-pine-dawn',
    label: 'Rose Pine Dawn',
    appearance: 'light',
    shikiTheme: 'rose-pine-dawn'
  },
  {
    id: 'solarized-dark',
    label: 'Solarized Dark',
    appearance: 'dark',
    shikiTheme: 'solarized-dark'
  },
  {
    id: 'solarized-light',
    label: 'Solarized Light',
    appearance: 'light',
    shikiTheme: 'solarized-light'
  },
  { id: 'vitesse-dark', label: 'Vitesse Dark', appearance: 'dark', shikiTheme: 'vitesse-dark' },
  {
    id: 'vitesse-light',
    label: 'Vitesse Light',
    appearance: 'light',
    shikiTheme: 'vitesse-light'
  },
  { id: 'dracula', label: 'Dracula', appearance: 'dark', shikiTheme: 'dracula' },
  { id: 'monokai', label: 'Monokai', appearance: 'dark', shikiTheme: 'monokai' },
  { id: 'one-dark-pro', label: 'One Dark Pro', appearance: 'dark', shikiTheme: 'one-dark-pro' }
]

function getThemePresets(appearance: Appearance): readonly ThemePreset[] {
  return themePresets.filter(({ supportedAppearances }) =>
    supportedAppearances.includes(appearance)
  )
}

function getCodeThemes(appearance: Appearance): readonly CodeThemeId[] {
  return [
    'auto',
    ...codeThemes.filter((theme) => theme.appearance === appearance).map(({ id }) => id)
  ]
}

function getCodeThemeLabel(codeThemeId: CodeThemeId): string {
  if (codeThemeId === 'auto') return 'Follow preset'
  return codeThemes.find(({ id }) => id === codeThemeId)?.label ?? codeThemeId
}

function resolveCodeTheme(
  appearance: Appearance,
  codeThemeId: CodeThemeId,
  presetId: ThemePresetId = 'mico-default'
): string {
  if (codeThemeId !== 'auto') {
    const codeTheme = codeThemes.find(({ id }) => id === codeThemeId)
    if (codeTheme?.appearance === appearance) return codeTheme.shikiTheme
  }

  return (
    themePresets.find(({ id }) => id === presetId)?.shikiThemes[appearance] ??
    (appearance === 'light' ? 'github-light' : 'github-dark')
  )
}

const fallbackPreviewPalette: ThemePreviewPalette = {
  canvas: 'var(--surface-primary)',
  accent: 'var(--brand)',
  secondary: 'var(--text-secondary)',
  ink: 'var(--text-primary)'
}

function resolvePresetPreviewPalette(
  preset: ThemePreset,
  appearance: Appearance
): ThemePreviewPalette {
  return preset.previewPalette[appearance] ?? fallbackPreviewPalette
}

function resolveWindowBackgroundColor(
  appearance: Appearance,
  presetId: ThemePresetId = 'mico-default'
): string {
  return (
    themePresets.find(({ id }) => id === presetId)?.windowBackgroundColors[appearance] ??
    defaultWindowBackgroundColors[appearance]
  )
}

function isThemePresetId(value: string): value is ThemePresetId {
  return themePresetIds.some((id) => id === value)
}

function isCodeThemeId(value: string): value is CodeThemeId {
  return codeThemeIds.some((id) => id === value)
}

export {
  appearances,
  codeThemeIds,
  getCodeThemes,
  getCodeThemeLabel,
  getThemePresets,
  isCodeThemeId,
  isThemePresetId,
  resolveCodeTheme,
  resolvePresetPreviewPalette,
  resolveWindowBackgroundColor,
  themePresetIds,
  type Appearance,
  type CodeThemeId,
  type ThemePreset,
  type ThemePresetId,
  type ThemePreviewPalette
}

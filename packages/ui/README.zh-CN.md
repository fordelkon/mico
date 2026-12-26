# @mico/ui

[English](README.md) · [样式与验证](../../docs/styling.zh-CN.md) · [公共导出与脚本](package.json)

Mico 的私有 React 组件库负责可访问的基础组件、可复用的组合组件、动效钩子和 Looseleaf 纸墨主题。组件遵循 shadcn/ui 的组合方式，使用 Radix UI 和 Tailwind CSS。业务规则、IPC 和应用状态仓库留在渲染端，通过属性传入数据和回调。

## 组件与用法

例如，渲染端的[权限选择器](../../src/renderer/components/chat/composer/composer-permission-selector.tsx)负责隔离与审批选项，[下拉菜单基础组件](src/components/primitives/dropdown-menu.tsx)负责可复用的菜单控件。

使用 [`@mico/ui`](src/index.ts) 或 `@mico/ui/components/primitives/button`、`@mico/ui/hooks/use-mobile` 等公共子路径。

```tsx
import { Button, IconTooltipButton } from '@mico/ui'
import { PlusIcon } from 'lucide-react'

export const Example = () => (
  <div className="flex items-center gap-2">
    <Button>Continue</Button>
    <IconTooltipButton icon={<PlusIcon />} label="Add item" />
  </div>
)
```

| 需求 | 归属 |
| --- | --- |
| 按钮、表单、浮层、`MessageScroller`、`Paper` 等基础构件 | [基础组件](src/components/primitives/index.ts) |
| 图标控件、数字输入、可搜索列表、分段控件和开关 | [组合组件](src/components/composites/index.ts) |
| 移动选中高亮或展示排序动画 | 根入口导出的 [useGlidingHighlight](src/hooks/use-gliding-highlight.ts) 与 [useListReorderAnimation](src/hooks/use-list-reorder-animation.ts) |
| 移动端断点 | 通过钩子子路径导入 [useIsMobile](src/hooks/use-mobile.ts) |

[侧栏入口](src/components/primitives/sidebar.tsx)组合[状态与尺寸配置](src/components/primitives/sidebar/context.tsx)、[外框与拖动手柄](src/components/primitives/sidebar/shell.tsx)和[菜单部件](src/components/primitives/sidebar/menu.tsx)。当 `resize.collapseThreshold` 是非负有限值且小于 `minWidth` 时，指针拖动过程中，未限制的宽度低于该阈值会折叠已展开的侧栏。键盘调整及 `collapsible="none"` 仅限制宽度，不会触发折叠。

## 主题、字体与 Looseleaf 纸墨样式

按[渲染端样式入口](../../src/renderer/assets/tailwind.css)的方式导入一次共享主题。

```css
@import '@mico/ui/styles/theme.css';
```

- [theme.css](src/styles/theme.css) 提供浅色和深色语义变量、Tailwind 工具类映射，以及随包分发的 Noto Sans SC、Noto Serif SC 和 JetBrains Mono Variable 字体。
- 其中包含共享控件的 [controls.css](src/styles/controls.css) 和定义 Kevin Sans、纸墨效果、密度与动效的 [looseleaf-ink.css](src/styles/looseleaf-ink.css)。从语义变量推导 `--ll-*`，使渲染端预设无需覆盖组件即可生效。

## Looseleaf SVG 纸墨引擎

根入口导出 `InkProvider`、`InkDefs`、`InkLayer`、`InkSvg` 和纸墨钩子。[`@mico/ui/lib/ink`](src/lib/ink/index.ts) 还提供几何函数、笔触构造器和[绘制方案](src/lib/ink/recipes/index.ts)。`InkProvider` 提供密度（默认为 `calm`，另有 `compact` 和 `comfortable`）、动效、方向与共享纹理蒙版。装饰层应保持确定性，对辅助技术隐藏并允许指针事件穿透。

## 开发

组件放在 [`src/components/`](src/components/)，支持标准属性和 `className`，在支持的场合保留 `asChild`。将可观察状态添加到 [Storybook](stories/)。单元测试按源码路径组织在 [`src/__tests__/`](src/__tests__/) 下，包括[纸墨引擎测试](src/__tests__/lib/ink/)。

在仓库根目录执行。

```sh
pnpm --filter @mico/ui storybook
pnpm --filter @mico/ui test
pnpm --filter @mico/ui typecheck
pnpm --filter @mico/ui build:storybook
```

### 浏览器契约

```sh
pnpm exec playwright install chromium
pnpm --filter @mico/ui test:browser
```

[Playwright](playwright.config.ts) 在 Chromium 中使用真实 Storybook 示例与样式。[CI](../../.github/workflows/ci.yml) 分开运行浏览器契约和 Vitest 覆盖率检查。[IconSwap](tests/browser/icon-swap.spec.ts) 检查计算后的不透明度、缩放和减少动效模式。[Toggle](tests/browser/toggle.spec.ts) 检查滑块对比度和键盘切换。[MessageScroller](tests/browser/message-scroller.spec.ts) 检查跟随、暂停、阅读位置、减少动效与恢复跟随。避免锁定精确的缓动曲线或时长。

# ADR-001 由校验契约驱动的 IPC 边界

[English](001-typed-ipc-boundary.md) · [桌面宿主](../architecture/desktop-host.zh-CN.md#类型化-ipc-边界与发送方清理)

- 2026-12-19 采纳
- 依据提交 `b77b8e1`、`79132db`、`62d333e`、`7362f59`、`09df55c` 与 `cd89bcd`

## 背景

渲染端在类似浏览器的环境中运行。原生资源、存储和 Provider 凭证由主进程管理。暴露通用传输接口会让不同调用方各自处理校验和窗口归属，容易产生分歧。

## 决策

[渲染端 API](../../src/renderer/api/index.ts) 是生产代码访问具名桥接对象 `window.api` 的入口。沙箱预加载层根据清单创建方法，解包 [`IpcResult`](../../packages/protocol/src/ipc-result.ts) 并复用普通推送监听器。主进程在解析输入前核验发送方，并根据共享契约检查返回结果。[推送校验](../../src/main/ipc/event-emitter.ts)同样由主进程负责。

## 影响

[子代理](../../src/main/ipc/handlers/agents.ts)和[审批](../../src/main/ipc/handlers/approvals.ts)两个领域按发送方注册订阅。调用订阅方法时需要保留宿主实例作为接收者，发送方失效时移除监听器。只检查载荷类型无法确保这两点。

主进程负责 IPC 校验，预加载和渲染端可直接使用类型化方法，无需重复检查。新增操作时要同步修改清单、契约和处理器。发送方清理模块跟踪各窗口拥有的工作。审批生命周期模型描述审批、发送方失联与结算之间的交互。

## 未采用的方案

通用 Electron 桥会暴露底层进程能力。仅由渲染端检查也无法代替主进程对原生操作授权。

## 源码依据

[共享契约](../../src/shared/ipc/contracts.ts)、[清单](../../src/shared/IpcChannel.ts)、[预加载](../../src/preload/desktop-api.ts)、[主进程通道注册](../../src/main/ipc/define-channel.ts)、[发送方清理](../../src/main/ipc/renderer-sender-gate.ts)、[ApprovalSenderLifecycle](../../src/main/ai/session/models/ApprovalSenderLifecycle.tla)。

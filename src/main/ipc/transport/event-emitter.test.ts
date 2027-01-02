import { IpcChannel } from '@shared/IpcChannel'
import { describe, expect, it, vi } from 'vitest'

import { type EventSender, sendIpcEvent } from './event-emitter'

function createFakeSender(initialDestroyed = false) {
  let destroyed = initialDestroyed
  const send = vi.fn<EventSender['send']>()
  const sender: EventSender = {
    isDestroyed: () => destroyed,
    send
  }
  return {
    sender,
    send,
    destroy: () => {
      destroyed = true
    }
  }
}

describe('sendIpcEvent', () => {
  it('user receives a push event when payload matches the contract, then it forwards to the sender', () => {
    const { sender, send } = createFakeSender()

    const delivered = sendIpcEvent(sender, IpcChannel.WindowControls_FocusChanged, true)

    expect(delivered).toBe(true)
    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith(IpcChannel.WindowControls_FocusChanged, true)
  })

  it('user closes a window when main emits a push event, then destroyed senders are ignored safely', () => {
    const { sender, send } = createFakeSender(true)

    const delivered = sendIpcEvent(sender, IpcChannel.WindowControls_FocusChanged, true)

    expect(delivered).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('user is protected when main builds an invalid push payload, then malformed events are dropped', () => {
    const { sender, send } = createFakeSender()
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const delivered = sendIpcEvent(sender, IpcChannel.Sessions_TitleUpdated, {
        sessionId: '',
        title: ''
      })

      expect(delivered).toBe(false)
      expect(send).not.toHaveBeenCalled()
      expect(errorLog).toHaveBeenCalledOnce()
    } finally {
      errorLog.mockRestore()
    }
  })

  it('user streams delta frames when NODE_ENV is production, then valid frames take the fast path and malformed frames are dropped', () => {
    const prevEnv = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const { sender, send } = createFakeSender()
      expect(
        sendIpcEvent(sender, IpcChannel.Chat_TurnEvent, {
          type: 'chunk',
          requestId: 'req-prod-1',
          chunk: { type: 'text-delta', id: 'part-1', delta: 'fast token' }
        })
      ).toBe(true)
      expect(
        sendIpcEvent(sender, IpcChannel.Agents_Event, {
          type: 'subagent.delta',
          sessionId: 'session-1',
          subagentRunId: 'srun-1',
          stream: 'text',
          step: 1,
          delta: 'fast subagent token',
          timestamp: 100
        })
      ).toBe(true)
      expect(send).toHaveBeenCalledTimes(2)

      // Malformed frames fall back to Zod validation and are dropped safely.
      expect(
        sendIpcEvent(sender, IpcChannel.Chat_TurnEvent, {
          type: 'chunk',
          requestId: '',
          chunk: { type: 'text-delta', id: '', delta: 'bad' }
        })
      ).toBe(false)
      expect(send).toHaveBeenCalledTimes(2)
    } finally {
      process.env.NODE_ENV = prevEnv
      errorLog.mockRestore()
    }
  })
})

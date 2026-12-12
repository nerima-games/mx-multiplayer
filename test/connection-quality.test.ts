import { describe, expect, it } from '@effect/vitest'
import { Schema } from 'effect'
import { ProtocolError, TransportError } from '../src/domain/errors'
import {
  connectionFailureReason,
  ConnectionQualityMillisecondsSchema,
  initialConnectionQuality,
  updateConnectionQuality,
} from '../src/domain/connection-quality'
import { NonNegativeSafeIntegerSchema } from '../src/domain/codec'

const milliseconds = Schema.decodeUnknownSync(ConnectionQualityMillisecondsSchema)
const integer = Schema.decodeUnknownSync(NonNegativeSafeIntegerSchema)

describe('connection quality', () => {
  it('uses strict RTT and inclusive duration boundaries', () => {
    let state = initialConnectionQuality(milliseconds(0))
    state = updateConnectionQuality(state, { type: 'ping', nonce: integer(1), now: milliseconds(0) })
    state = updateConnectionQuality(state, { type: 'pong', nonce: integer(1), now: milliseconds(500) })
    expect(state.rttMs).toBe(500)
    expect(updateConnectionQuality(state, { type: 'tick', now: milliseconds(5_500) }).status).toBe('good')
    state = updateConnectionQuality(state, { type: 'ping', nonce: integer(2), now: milliseconds(5_500) })
    state = updateConnectionQuality(state, { type: 'pong', nonce: integer(2), now: milliseconds(6_001) })
    expect(updateConnectionQuality(state, { type: 'tick', now: milliseconds(11_000) }).status).toBe('good')
    expect(updateConnectionQuality(state, { type: 'tick', now: milliseconds(11_001) }).status).toBe('unstable')
    expect(updateConnectionQuality(state, { type: 'tick', now: milliseconds(21_000) }).status).toBe('unstable')
    expect(updateConnectionQuality(state, { type: 'tick', now: milliseconds(21_001) }).status).toBe('disconnected')
  })

  it('classifies bounded RTT and elapsed-time combinations', () => {
    for (const rtt of [0, 499, 500, 501, 900]) {
      for (const elapsed of [0, 4_999, 5_000, 14_999, 15_000]) {
        let state = initialConnectionQuality(milliseconds(0))
        state = updateConnectionQuality(state, { type: 'ping', nonce: integer(1), now: milliseconds(0) })
        state = updateConnectionQuality(state, { type: 'pong', nonce: integer(1), now: milliseconds(rtt) })
        state = updateConnectionQuality(state, { type: 'tick', now: milliseconds(rtt + elapsed) })
        let expected = 'good'
        if (elapsed >= 15_000) {
          expected = 'disconnected'
        } else if (rtt > 500 && elapsed >= 5_000) {
          expected = 'unstable'
        }
        expect(state.status).toBe(expected)
      }
    }
  })

  it('counts attempts per outage, with five delays and a terminal failure', () => {
    let state = updateConnectionQuality(initialConnectionQuality(milliseconds(0)), { type: 'close', reason: undefined, now: milliseconds(0) })
    for (const [index, delay] of [2_000, 4_000, 8_000, 16_000, 30_000].entries()) {
      expect(state.reconnect.nextDelayMs).toBe(delay)
      state = updateConnectionQuality(state, { type: 'retry', now: milliseconds(index) })
      expect(state.reconnect.attempt).toBe(index + 1)
      expect(updateConnectionQuality(state, { type: 'retry', now: milliseconds(index) })).toBe(state)
      if (index < 4) {
        state = updateConnectionQuality(state, { type: 'close', reason: undefined, now: milliseconds(index) })
      }
    }
    const success = updateConnectionQuality(state, { type: 'reconnected', now: milliseconds(10) })
    expect(success.reconnect.attempt).toBe(0)
    expect(success.status).toBe('good')
    state = updateConnectionQuality(state, { type: 'close', reason: undefined, now: milliseconds(10) })
    expect(state.reconnect.failed).toBe(true)
    expect(state.reconnect.nextDelayMs).toBeUndefined()
    expect(updateConnectionQuality(state, { type: 'retry', now: milliseconds(11) })).toBe(state)
  })

  it('ignores stale pongs and events after disconnection', () => {
    const initial = initialConnectionQuality(milliseconds(0))
    expect(updateConnectionQuality(initial, { type: 'pong', nonce: integer(1), now: milliseconds(1) })).toBe(initial)

    const pending = updateConnectionQuality(initial, { type: 'ping', nonce: integer(1), now: milliseconds(0) })
    expect(updateConnectionQuality(pending, { type: 'pong', nonce: integer(2), now: milliseconds(1) })).toBe(pending)

    const disconnected = updateConnectionQuality(initial, { type: 'tick', now: milliseconds(15_000) })
    expect(updateConnectionQuality(disconnected, { type: 'ping', nonce: integer(1), now: milliseconds(15_001) })).toBe(disconnected)
    expect(updateConnectionQuality(disconnected, { type: 'pong', nonce: integer(1), now: milliseconds(15_001) })).toBe(disconnected)
    expect(updateConnectionQuality(disconnected, { type: 'tick', now: milliseconds(15_001) })).toBe(disconnected)
  })

  it('keeps a reconnected event without an in-flight retry unchanged', () => {
    const state = initialConnectionQuality(milliseconds(0))
    expect(updateConnectionQuality(state, { type: 'reconnected', now: milliseconds(1) })).toBe(state)
  })

  it('accepts finite non-negative fractional milliseconds', () => {
    expect(milliseconds(0.25)).toBe(0.25)
    expect(() => milliseconds(-0.25)).toThrow()
  })

  it('ignores a pong when its timestamp precedes the matching ping', () => {
    const pending = updateConnectionQuality(initialConnectionQuality(milliseconds(0)), { type: 'ping', nonce: integer(1), now: milliseconds(100) })
    expect(updateConnectionQuality(pending, { type: 'pong', nonce: integer(1), now: milliseconds(50) })).toBe(pending)
  })

  it('resets slow RTT tracking after a fast pong', () => {
    let state = initialConnectionQuality(milliseconds(0))
    state = updateConnectionQuality(state, { type: 'ping', nonce: integer(1), now: milliseconds(0) })
    state = updateConnectionQuality(state, { type: 'pong', nonce: integer(1), now: milliseconds(501) })
    state = updateConnectionQuality(state, { type: 'ping', nonce: integer(2), now: milliseconds(1_000) })
    state = updateConnectionQuality(state, { type: 'pong', nonce: integer(2), now: milliseconds(1_500) })
    expect(state.slowSince).toBeUndefined()
    expect(updateConnectionQuality(state, { type: 'tick', now: milliseconds(5_501) }).status).toBe('good')
    state = updateConnectionQuality(state, { type: 'ping', nonce: integer(3), now: milliseconds(2_000) })
    state = updateConnectionQuality(state, { type: 'pong', nonce: integer(3), now: milliseconds(2_501) })
    expect(updateConnectionQuality(state, { type: 'tick', now: milliseconds(7_501) }).status).toBe('unstable')
  })

  it('keeps the first timestamp across consecutive slow pongs', () => {
    let state = initialConnectionQuality(milliseconds(0))
    state = updateConnectionQuality(state, { type: 'ping', nonce: integer(1), now: milliseconds(0) })
    state = updateConnectionQuality(state, { type: 'pong', nonce: integer(1), now: milliseconds(501) })
    state = updateConnectionQuality(state, { type: 'ping', nonce: integer(2), now: milliseconds(1_000) })
    state = updateConnectionQuality(state, { type: 'pong', nonce: integer(2), now: milliseconds(1_501) })
    expect(state.slowSince).toBe(milliseconds(501))
    expect(updateConnectionQuality(state, { type: 'tick', now: milliseconds(5_501) }).status).toBe('unstable')
  })

  it('stores the close failure reason', () => {
    const state = updateConnectionQuality(initialConnectionQuality(milliseconds(0)), {
      type: 'close',
      reason: new TransportError({ reason: 'closed', detail: '' }),
      now: milliseconds(1),
    })
    expect(state.failureReason).toBe('closed')
  })

  it('clears the close failure reason after reconnection', () => {
    let state = updateConnectionQuality(initialConnectionQuality(milliseconds(0)), {
      type: 'close',
      reason: new TransportError({ reason: 'closed', detail: '' }),
      now: milliseconds(1),
    })
    state = updateConnectionQuality(state, { type: 'retry', now: milliseconds(2) })
    state = updateConnectionQuality(state, { type: 'reconnected', now: milliseconds(3) })
    expect(state.failureReason).toBeUndefined()
  })

  it('ignores retry while the connection is good', () => {
    const state = initialConnectionQuality(milliseconds(0))
    expect(updateConnectionQuality(state, { type: 'retry', now: milliseconds(1) })).toBe(state)
  })

  it('ignores a matching pong after timeout disconnection', () => {
    let state = initialConnectionQuality(milliseconds(0))
    state = updateConnectionQuality(state, { type: 'ping', nonce: integer(1), now: milliseconds(0) })
    state = updateConnectionQuality(state, { type: 'tick', now: milliseconds(15_000) })
    expect(state.status).toBe('disconnected')
    expect(state.pendingPing?.nonce).toBe(integer(1))
    expect(updateConnectionQuality(state, { type: 'pong', nonce: integer(1), now: milliseconds(15_001) })).toBe(state)
  })

  it('retains protocol and transport reasons and does not infer browser errors', () => {
    for (const reason of ['malformed-frame', 'frame-too-large', 'unsupported-protocol-version', 'unencodable-message'] as const) {
      expect(connectionFailureReason(new ProtocolError({ reason, detail: '' }))).toBe(reason)
    }
    for (const reason of ['not-connected', 'send-failed', 'closed'] as const) {
      expect(connectionFailureReason(new TransportError({ reason, detail: '' }))).toBe(reason)
    }
    expect(connectionFailureReason(new Error('network error'))).toBe('unknown')
  })
})

import { describe, expect, it } from '@effect/vitest'
import { ProtocolError, TransportError } from '../src/domain/errors'
import { connectionFailureReason, initialConnectionQuality, updateConnectionQuality } from '../src/domain/connection-quality'

describe('connection quality', () => {
  it('uses strict RTT and inclusive duration boundaries', () => {
    let state = initialConnectionQuality(0)
    state = updateConnectionQuality(state, { type: 'ping', nonce: 1, now: 0 })
    state = updateConnectionQuality(state, { type: 'pong', nonce: 1, now: 500 })
    expect(state.rttMs).toBe(500)
    expect(updateConnectionQuality(state, { type: 'tick', now: 5_500 }).status).toBe('good')
    state = updateConnectionQuality(state, { type: 'ping', nonce: 2, now: 5_500 })
    state = updateConnectionQuality(state, { type: 'pong', nonce: 2, now: 6_001 })
    expect(updateConnectionQuality(state, { type: 'tick', now: 11_000 }).status).toBe('good')
    expect(updateConnectionQuality(state, { type: 'tick', now: 11_001 }).status).toBe('unstable')
    expect(updateConnectionQuality(state, { type: 'tick', now: 21_000 }).status).toBe('unstable')
    expect(updateConnectionQuality(state, { type: 'tick', now: 21_001 }).status).toBe('disconnected')
  })

  it('classifies bounded RTT and elapsed-time combinations', () => {
    for (const rtt of [0, 499, 500, 501, 900]) {
      for (const elapsed of [0, 4_999, 5_000, 14_999, 15_000]) {
        let state = initialConnectionQuality(0)
        state = updateConnectionQuality(state, { type: 'ping', nonce: 1, now: 0 })
        state = updateConnectionQuality(state, { type: 'pong', nonce: 1, now: rtt })
        state = updateConnectionQuality(state, { type: 'tick', now: rtt + elapsed })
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
    let state = updateConnectionQuality(initialConnectionQuality(0), { type: 'close', reason: undefined, now: 0 })
    for (const [index, delay] of [2_000, 4_000, 8_000, 16_000, 30_000].entries()) {
      expect(state.reconnect.nextDelayMs).toBe(delay)
      state = updateConnectionQuality(state, { type: 'retry', now: index })
      expect(state.reconnect.attempt).toBe(index + 1)
      expect(updateConnectionQuality(state, { type: 'retry', now: index })).toBe(state)
      if (index < 4) {
        state = updateConnectionQuality(state, { type: 'close', reason: undefined, now: index })
      }
    }
    const success = updateConnectionQuality(state, { type: 'reconnected', now: 10 })
    expect(success.reconnect.attempt).toBe(0)
    expect(success.status).toBe('good')
    state = updateConnectionQuality(state, { type: 'close', reason: undefined, now: 10 })
    expect(state.reconnect.failed).toBe(true)
    expect(state.reconnect.nextDelayMs).toBeUndefined()
    expect(updateConnectionQuality(state, { type: 'retry', now: 11 })).toBe(state)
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

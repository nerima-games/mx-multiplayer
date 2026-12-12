import { ProtocolError, type ProtocolErrorReason, TransportError, type TransportErrorReason } from './errors.js'

const MAX_ATTEMPTS = 5

export type ConnectionFailureReason = ProtocolErrorReason | TransportErrorReason | 'unknown'
export type ConnectionQualityStatus = 'good' | 'unstable' | 'disconnected'
export type ConnectionQuality = {
  readonly rttMs: number | undefined
  readonly status: ConnectionQualityStatus
  readonly reconnect: { readonly attempt: number; readonly max: typeof MAX_ATTEMPTS; readonly nextDelayMs: number | undefined; readonly failed: boolean; readonly inFlight: boolean }
  readonly failureReason: ConnectionFailureReason | undefined
  readonly pendingPing: { readonly nonce: number; readonly sentAt: number } | undefined
  readonly lastResponseAt: number
  readonly slowSince: number | undefined
}

export type ConnectionQualityEvent =
  | { readonly type: 'ping'; readonly nonce: number; readonly now: number }
  | { readonly type: 'pong'; readonly nonce: number; readonly now: number }
  | { readonly type: 'tick'; readonly now: number }
  | { readonly type: 'close'; readonly reason: unknown; readonly now: number }
  | { readonly type: 'retry'; readonly now: number }
  | { readonly type: 'reconnected'; readonly now: number }

const ZERO = 0
const ONE = 1
const SLOW_RTT_MS = 500
const SLOW_DURATION_MS = 5_000
const DISCONNECTED_MS = 15_000
const FIRST_DELAY_MS = 2_000
const SECOND_DELAY_MS = 4_000
const THIRD_DELAY_MS = 8_000
const FOURTH_DELAY_MS = 16_000
const FIFTH_DELAY_MS = 30_000
const DELAYS: ReadonlyArray<number> = [FIRST_DELAY_MS, SECOND_DELAY_MS, THIRD_DELAY_MS, FOURTH_DELAY_MS, FIFTH_DELAY_MS]

const reconnect = (attempt: number, failed: boolean, inFlight: boolean): ConnectionQuality['reconnect'] => {
  let nextDelayMs: number | undefined = undefined
  if (!failed && !inFlight) {
    nextDelayMs = DELAYS[attempt]
  }
  return { attempt, failed, inFlight, max: MAX_ATTEMPTS, nextDelayMs }
}

export const connectionFailureReason = (reason: unknown): ConnectionFailureReason => {
  if (reason instanceof ProtocolError || reason instanceof TransportError) {
    return reason.reason
  }
  return 'unknown'
}

export const initialConnectionQuality = (now: number): ConnectionQuality => ({
  failureReason: undefined,
  lastResponseAt: now,
  pendingPing: undefined,
  reconnect: reconnect(ZERO, false, false),
  rttMs: undefined,
  slowSince: undefined,
  status: 'good',
})

const qualityStatus = (slowSince: number | undefined, now: number): ConnectionQualityStatus => {
  if (slowSince !== undefined && now - slowSince >= SLOW_DURATION_MS) {
    return 'unstable'
  }
  return 'good'
}

const receivePong = (state: ConnectionQuality, nonce: number, now: number): ConnectionQuality => {
  if (state.status === 'disconnected' || state.pendingPing?.nonce !== nonce) {
    return state
  }
  const rttMs = now - state.pendingPing.sentAt
  let slowSince: number | undefined = undefined
  if (rttMs > SLOW_RTT_MS) {
    slowSince = state.slowSince ?? now
  }
  return { ...state, lastResponseAt: now, pendingPing: undefined, rttMs, slowSince, status: qualityStatus(slowSince, now) }
}

export const updateConnectionQuality = (state: ConnectionQuality, event: ConnectionQualityEvent): ConnectionQuality => {
  switch (event.type) {
    case 'ping':
      if (state.status === 'disconnected') {
        return state
      }
      return { ...state, pendingPing: { nonce: event.nonce, sentAt: event.now } }
    case 'pong':
      return receivePong(state, event.nonce, event.now)
    case 'tick':
      if (state.status === 'disconnected') {
        return state
      }
      if (event.now - state.lastResponseAt >= DISCONNECTED_MS) {
        return { ...state, status: 'disconnected' }
      }
      return { ...state, status: qualityStatus(state.slowSince, event.now) }
    case 'close':
      return { ...state, failureReason: connectionFailureReason(event.reason), pendingPing: undefined,
        reconnect: reconnect(state.reconnect.attempt, state.reconnect.attempt >= MAX_ATTEMPTS, false), status: 'disconnected' }
    case 'retry':
      if (state.status !== 'disconnected' || state.reconnect.failed || state.reconnect.inFlight) {
        return state
      }
      return { ...state, reconnect: reconnect(state.reconnect.attempt + ONE, false, true) }
    case 'reconnected':
      if (!state.reconnect.inFlight) {
        return state
      }
      return initialConnectionQuality(event.now)
    default:
      return state
  }
}

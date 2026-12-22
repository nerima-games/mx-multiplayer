import { type NonNegativeSafeInteger, NonNegativeSafeIntegerSchema, type PositiveSafeInteger, PositiveSafeIntegerSchema } from './codec.js'
import { DISCONNECTED_MS, SLOW_DURATION_MS } from './connection-quality-thresholds.js'
import { ProtocolError, type ProtocolErrorReason, TransportError, type TransportErrorReason } from './errors.js'
import { Schema } from 'effect'

const MAX_ATTEMPTS = 5
const ZERO = 0
const ONE = 1

export const ConnectionQualityMillisecondsSchema: Schema.brand<typeof Schema.Number, 'ConnectionQualityMilliseconds'> =
  Schema.Number.pipe(
    Schema.check(Schema.isFinite()),
    Schema.check(Schema.isGreaterThanOrEqualTo(ZERO)),
    Schema.brand('ConnectionQualityMilliseconds'),
  )
export type ConnectionQualityMilliseconds = typeof ConnectionQualityMillisecondsSchema.Type

const milliseconds = Schema.decodeUnknownSync(ConnectionQualityMillisecondsSchema)
const nonNegativeSafeInteger = Schema.decodeUnknownSync(NonNegativeSafeIntegerSchema)
const positiveSafeInteger = Schema.decodeUnknownSync(PositiveSafeIntegerSchema)

export type ConnectionFailureReason = ProtocolErrorReason | TransportErrorReason | 'unknown'
export type ConnectionQualityStatus = 'good' | 'unstable' | 'disconnected'
export type ConnectionQuality = {
  readonly rttMs: ConnectionQualityMilliseconds | undefined
  readonly status: ConnectionQualityStatus
  readonly reconnect: { readonly attempt: NonNegativeSafeInteger; readonly max: typeof MAX_ATTEMPTS; readonly nextDelayMs: PositiveSafeInteger | undefined; readonly failed: boolean; readonly inFlight: boolean }
  readonly failureReason: ConnectionFailureReason | undefined
  readonly pendingPing: { readonly nonce: NonNegativeSafeInteger; readonly sentAt: ConnectionQualityMilliseconds } | undefined
  readonly lastResponseAt: ConnectionQualityMilliseconds
  readonly slowSince: ConnectionQualityMilliseconds | undefined
}

export type ConnectionQualityEvent =
  | { readonly type: 'ping'; readonly nonce: NonNegativeSafeInteger; readonly now: ConnectionQualityMilliseconds }
  | { readonly type: 'pong'; readonly nonce: NonNegativeSafeInteger; readonly now: ConnectionQualityMilliseconds }
  | { readonly type: 'tick'; readonly now: ConnectionQualityMilliseconds }
  | { readonly type: 'close'; readonly reason: unknown; readonly now: ConnectionQualityMilliseconds }
  | { readonly type: 'retry'; readonly now: ConnectionQualityMilliseconds }
  | { readonly type: 'reconnected'; readonly now: ConnectionQualityMilliseconds }

const ZERO_SAFE_INTEGER = nonNegativeSafeInteger(ZERO)
const ONE_SAFE_INTEGER = nonNegativeSafeInteger(ONE)
const SLOW_RTT_MS = 500
const FIRST_DELAY_MS = 2_000
const SECOND_DELAY_MS = 4_000
const THIRD_DELAY_MS = 8_000
const FOURTH_DELAY_MS = 16_000
const FIFTH_DELAY_MS = 30_000
const DELAYS: ReadonlyArray<PositiveSafeInteger> = [FIRST_DELAY_MS, SECOND_DELAY_MS, THIRD_DELAY_MS, FOURTH_DELAY_MS, FIFTH_DELAY_MS].map(
  (delay) => positiveSafeInteger(delay),
)

const reconnect = (attempt: NonNegativeSafeInteger, failed: boolean, inFlight: boolean): ConnectionQuality['reconnect'] => {
  let nextDelayMs: PositiveSafeInteger | undefined = undefined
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

export const initialConnectionQuality = (now: ConnectionQualityMilliseconds): ConnectionQuality => ({
  failureReason: undefined,
  lastResponseAt: now,
  pendingPing: undefined,
  reconnect: reconnect(ZERO_SAFE_INTEGER, false, false),
  rttMs: undefined,
  slowSince: undefined,
  status: 'good',
})

const qualityStatus = (slowSince: ConnectionQualityMilliseconds | undefined, now: ConnectionQualityMilliseconds): ConnectionQualityStatus => {
  if (slowSince !== undefined && now - slowSince >= SLOW_DURATION_MS) {
    return 'unstable'
  }
  return 'good'
}

const receivePong = (state: ConnectionQuality, nonce: NonNegativeSafeInteger, now: ConnectionQualityMilliseconds): ConnectionQuality => {
  if (state.status === 'disconnected' || state.pendingPing?.nonce !== nonce) {
    return state
  }
  const elapsedMs = now - state.pendingPing.sentAt
  if (elapsedMs < ZERO) {
    return state
  }
  const rttMs = milliseconds(elapsedMs)
  let slowSince: ConnectionQualityMilliseconds | undefined = undefined
  if (rttMs > SLOW_RTT_MS) {
    slowSince = state.slowSince ?? now
  }
  return { ...state, lastResponseAt: now, pendingPing: undefined, rttMs, slowSince, status: qualityStatus(slowSince, now) }
}

type ConnectionQualityEventHandlers = {
  [Type in ConnectionQualityEvent['type']]: (
    state: ConnectionQuality,
    event: Extract<ConnectionQualityEvent, { readonly type: Type }>,
  ) => ConnectionQuality
}

const receivePing = (state: ConnectionQuality, event: Extract<ConnectionQualityEvent, { readonly type: 'ping' }>): ConnectionQuality => {
  if (state.status === 'disconnected') {
    return state
  }
  return { ...state, pendingPing: { nonce: event.nonce, sentAt: event.now } }
}

const receiveTick = (state: ConnectionQuality, event: Extract<ConnectionQualityEvent, { readonly type: 'tick' }>): ConnectionQuality => {
  if (state.status === 'disconnected') {
    return state
  }
  if (event.now - state.lastResponseAt >= DISCONNECTED_MS) {
    return { ...state, status: 'disconnected' }
  }
  return { ...state, status: qualityStatus(state.slowSince, event.now) }
}

const closeConnection = (state: ConnectionQuality, event: Extract<ConnectionQualityEvent, { readonly type: 'close' }>): ConnectionQuality => ({
  ...state,
  failureReason: connectionFailureReason(event.reason),
  pendingPing: undefined,
  reconnect: reconnect(state.reconnect.attempt, state.reconnect.attempt >= MAX_ATTEMPTS, false),
  status: 'disconnected',
})

const retryConnection = (state: ConnectionQuality): ConnectionQuality => {
  if (state.status !== 'disconnected' || state.reconnect.failed || state.reconnect.inFlight) {
    return state
  }
  return { ...state, reconnect: reconnect(nonNegativeSafeInteger(state.reconnect.attempt + ONE_SAFE_INTEGER), false, true) }
}

const markReconnected = (
  state: ConnectionQuality,
  event: Extract<ConnectionQualityEvent, { readonly type: 'reconnected' }>,
): ConnectionQuality => {
  if (!state.reconnect.inFlight) {
    return state
  }
  return initialConnectionQuality(event.now)
}

const EVENT_HANDLERS: ConnectionQualityEventHandlers = {
  close: closeConnection,
  ping: receivePing,
  pong: (state, event) => receivePong(state, event.nonce, event.now),
  reconnected: markReconnected,
  retry: retryConnection,
  tick: receiveTick,
}

export const updateConnectionQuality = <Type extends ConnectionQualityEvent['type']>(
  state: ConnectionQuality,
  event: Extract<ConnectionQualityEvent, { readonly type: Type }>,
): ConnectionQuality => EVENT_HANDLERS[event.type](state, event)

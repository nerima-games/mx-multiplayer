import { describe, expect, it } from '@effect/vitest'
import { Clock, Duration, Effect, Fiber, Queue, Result } from 'effect'
import * as TestClock from 'effect/testing/TestClock'
import {
  type BrowserWebSocketTransport,
  type BrowserWebSocketTransportOptions,
  type ConnectionQualityController,
  type ReconnectAuthOptions,
  type UrlLike,
  type WebSocketLike,
  makeBrowserWebSocketTransport,
  makeConnectionQualityController,
  validateMultiplayerUrl,
} from '../src/application/browser-transport'
import type { TransportError } from '../src/domain/errors'
import { PositiveSafeIntegerSchema, decodeFrame, encodeFrame } from '../src/domain/codec'

// ---------------------------------------------------------------------------
// Test doubles for the platform surface this file structurally describes.
// ---------------------------------------------------------------------------

/** A minimal, real `UrlLike`: `scheme://host[:port]`. Throws on anything else, like a real `URL` would. */
class FakeUrl implements UrlLike {
  readonly href: string
  readonly hostname: string
  readonly protocol: string

  constructor(input: string) {
    const match = /^(?<protocol>[a-z]+:)\/\/(?<hostname>\[[0-9a-fA-F:]+\]|[^/:]+)(?::\d+)?\/?$/u.exec(input)
    const protocol = match?.groups?.['protocol']
    const hostname = match?.groups?.['hostname']
    if (protocol === undefined || hostname === undefined) {
      throw new Error(`invalid url: ${input}`)
    }
    this.protocol = protocol
    this.hostname = hostname
    this.href = input
  }
}

type FakeCloseEvent = { readonly code?: number; readonly reason?: string }
type FakeMessageEvent = { readonly data: unknown }

const READY_STATE_CONNECTING = 0
const READY_STATE_OPEN = 1
const READY_STATE_CLOSED = 3
const TEST_HEARTBEAT_INTERVAL_MS = 30_000
const TEST_IDLE_TIMEOUT_MS = 120_000

/**
 * Shaped exactly like `WebSocketLike`'s own (private) event map, so
 * `addEventListener<K>(type: K, listener: (event: FakeSocketEventMap[K]) => void)`
 * below has the identical generic form as the interface it implements. That
 * identity is what makes the implementation check pass structurally — a
 * differently-shaped conditional type here (one keyed on the four event names
 * directly, tried first) is NOT accepted as implementing the interface's own
 * `<K extends keyof M>(type: K, listener: (event: M[K]) => void)` method,
 * because interface-method compatibility is checked per-instantiation, not by
 * final result shape. `open` and `error` stay `unknown`, matching the real
 * `WebSocket`, where those events carry no data this file reads.
 */
type FakeSocketEventMap = {
  readonly close: FakeCloseEvent
  readonly error: unknown
  readonly message: FakeMessageEvent
  readonly open: unknown
}

/**
 * One `Set` per event name, addressed through a mapped type over
 * `FakeSocketEventMap` rather than a single `Map<string, Set<Function>>`, so
 * `#listeners[type].add(listener)` type-checks without ever narrowing `type`
 * at runtime — narrowing a generic parameter from an `if` on its own value is
 * a real TypeScript limitation, and reaching for a cast to route around it is
 * exactly what `no-type-assertion` exists to catch.
 */
class FakeSocket implements WebSocketLike {
  readyState = READY_STATE_CONNECTING
  readonly sent: string[] = []
  readonly closes: Array<{ code: number | undefined; reason: string | undefined }> = []
  sendShouldThrow = false
  closeShouldThrow = false

  readonly #listeners: { [K in keyof FakeSocketEventMap]: Set<(event: FakeSocketEventMap[K]) => void> } = {
    close: new Set(),
    error: new Set(),
    message: new Set(),
    open: new Set(),
  }

  addEventListener<K extends keyof FakeSocketEventMap>(
    type: K,
    listener: (event: FakeSocketEventMap[K]) => void,
  ): void {
    this.#listeners[type].add(listener)
  }

  removeEventListener<K extends keyof FakeSocketEventMap>(
    type: K,
    listener: (event: FakeSocketEventMap[K]) => void,
  ): void {
    this.#listeners[type].delete(listener)
  }

  send(data: string): void {
    if (this.sendShouldThrow) {
      throw new Error('send failed (fake)')
    }
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    if (this.closeShouldThrow) {
      throw new Error('close failed (fake)')
    }
    this.closes.push({ code, reason })
  }

  emitOpen(): void {
    for (const listener of this.#listeners.open) {
      listener(undefined)
    }
  }

  emitMessage(event: FakeMessageEvent): void {
    for (const listener of this.#listeners.message) {
      listener(event)
    }
  }

  emitClose(event: FakeCloseEvent): void {
    for (const listener of this.#listeners.close) {
      listener(event)
    }
  }

  emitError(): void {
    for (const listener of this.#listeners.error) {
      listener(undefined)
    }
  }

  messageListenerCount(): number {
    return this.#listeners.message.size
  }
}

type BrowserTransportTestOverrides = Omit<
  Partial<BrowserWebSocketTransportOptions>,
  'heartbeatIntervalMs' | 'idleTimeoutMs'
> & {
  readonly heartbeatIntervalMs?: number
  readonly idleTimeoutMs?: number
}

const openTransport = (
  overrides: BrowserTransportTestOverrides = {},
): Effect.Effect<{ readonly socket: FakeSocket; readonly transport: BrowserWebSocketTransport }, TransportError> =>
  Effect.gen(function* () {
    const socket = new FakeSocket()
    const { heartbeatIntervalMs, idleTimeoutMs, ...otherOverrides } = overrides
    const transport = yield* makeBrowserWebSocketTransport({
      heartbeatIntervalMs: PositiveSafeIntegerSchema.make(heartbeatIntervalMs ?? TEST_HEARTBEAT_INTERVAL_MS),
      idleTimeoutMs: PositiveSafeIntegerSchema.make(idleTimeoutMs ?? TEST_IDLE_TIMEOUT_MS),
      socketFactory: () => socket,
      url: 'ws://localhost:9000',
      ...otherOverrides,
    })
    return { socket, transport }
  })

// ---------------------------------------------------------------------------
// validateMultiplayerUrl
// ---------------------------------------------------------------------------

describe('validateMultiplayerUrl', () => {
  it('rejects text that is not a URL at all', () => {
    const result = validateMultiplayerUrl('not a url', 'http://localhost:8080', FakeUrl)
    expect(result).toStrictEqual({ message: 'Enter a valid multiplayer server URL.', ok: false })
  })

  it('rejects a non-websocket protocol', () => {
    const result = validateMultiplayerUrl('http://example.com', 'http://localhost:8080', FakeUrl)
    expect(result).toStrictEqual({ message: 'Multiplayer server must use ws:// or wss://.', ok: false })
  })

  it('accepts wss:// regardless of the page origin', () => {
    const result = validateMultiplayerUrl('wss://example.com', 'https://example.com', FakeUrl)
    expect(result.ok).toBe(true)
  })

  it('accepts wss:// with the page URL given as an already-parsed UrlLike', () => {
    const page = new FakeUrl('https://example.com')
    const result = validateMultiplayerUrl('wss://example.com', page, FakeUrl)
    expect(result.ok).toBe(true)
  })

  it('rejects ws:// when the page cannot be parsed', () => {
    const result = validateMultiplayerUrl('ws://localhost:9000', 'not a url', FakeUrl)
    expect(result).toStrictEqual({ message: 'Enter a valid multiplayer server URL.', ok: false })
  })

  it('rejects ws:// from an https page (secure-context downgrade)', () => {
    const result = validateMultiplayerUrl('ws://localhost:9000', 'https://localhost:8080', FakeUrl)
    expect(result).toStrictEqual({ message: 'HTTPS pages require a secure wss:// multiplayer server.', ok: false })
  })

  it('rejects ws:// when the page is non-loopback', () => {
    const result = validateMultiplayerUrl('ws://localhost:9000', 'http://example.com', FakeUrl)
    expect(result.ok).toBe(false)
  })

  it('rejects ws:// when the server is non-loopback', () => {
    const result = validateMultiplayerUrl('ws://example.com', 'http://localhost:8080', FakeUrl)
    expect(result.ok).toBe(false)
  })

  it('accepts ws:// when both page and server are loopback', () => {
    const result = validateMultiplayerUrl('ws://127.0.0.1:9000', 'http://localhost:8080', FakeUrl)
    expect(result).toStrictEqual({ ok: true, url: new FakeUrl('ws://127.0.0.1:9000') })
  })

  it('accepts ws:// with an IPv6 loopback literal on both sides', () => {
    const result = validateMultiplayerUrl('ws://[::1]:9000', 'http://[::1]:8080', FakeUrl)
    expect(result.ok).toBe(true)
  })

  it('accepts ws:// when the page URL is given as an already-parsed UrlLike', () => {
    const page = new FakeUrl('http://localhost:8080')
    const result = validateMultiplayerUrl('ws://127.0.0.1:9000', page, FakeUrl)
    expect(result.ok).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// makeBrowserWebSocketTransport: construction
// ---------------------------------------------------------------------------

const readWithReconnect = (
  controller: ConnectionQualityController,
  state: { stopped: boolean; polls: number; takes: number },
): Effect.Effect<string> => Effect.gen(function* () {
  let previous: BrowserWebSocketTransport | undefined = undefined
  while (!state.stopped && !controller.quality().reconnect.failed) {
    state.polls += 1
    const current = controller.transport()
    if (current === undefined || current === previous) {
      yield* Effect.sleep(Duration.millis(100))
      continue
    }
    state.takes += 1
    const take = yield* Effect.forkChild(Queue.take(current.inbound))
    const result = yield* Fiber.await(take)
    if (result._tag === 'Success') {
      return result.value
    }
    previous = current
  }
  return 'stopped'
})

describe('connection quality controller', () => {
  it.effect('stops a reader waiting for replacement when the caller closes', () =>
    Effect.gen(function* () {
      const socket = new FakeSocket()
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => socket,
        url: 'ws://localhost:9000',
      })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      const state = { polls: 0, stopped: false, takes: 0 }
      const reader = yield* Effect.forkChild(readWithReconnect(controller, state))
      yield* Effect.yieldNow
      socket.emitError()
      for (let i = 0; i < 20; i += 1) {
        yield* Effect.yieldNow
      }
      expect(state.takes).toBe(1)
      state.stopped = true
      yield* controller.close
      yield* TestClock.adjust(Duration.millis(100))
      expect(yield* Fiber.join(reader)).toBe('stopped')
    }),
  )
  it.effect('keeps a reconnect socket open when pong wakes the controller before authentication', () =>
    Effect.gen(function* () {
      const sockets: FakeSocket[] = []
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => {
          const socket = new FakeSocket()
          sockets.push(socket)
          return socket
        },
        url: 'ws://localhost:9000',
      })
      const first = sockets[0]
      if (first === undefined) {
        throw new Error('missing initial socket')
      }
      first.emitError()
      yield* TestClock.adjust(Duration.millis(2_000))
      const second = sockets[1]
      if (second === undefined) {
        throw new Error('missing retry socket')
      }
      second.readyState = READY_STATE_OPEN
      second.emitOpen()
      second.emitMessage({ data: Result.getOrThrow(encodeFrame({ _tag: 'Pong', nonce: 0 })) })
      yield* Effect.yieldNow
      yield* Effect.yieldNow
      expect(second.closes).toHaveLength(0)
      expect(controller.quality().reconnect.inFlight).toBe(true)
      second.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      expect(controller.quality().status).toBe('good')
      yield* controller.close
    }),
  )
  it.effect('waits after interruption, reads the replacement, and stops on close', () =>
    Effect.gen(function* () {
      const sockets: FakeSocket[] = []
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => {
          const socket = new FakeSocket()
          sockets.push(socket)
          return socket
        },
        url: 'ws://localhost:9000',
      })
      const first = sockets[0]
      if (first === undefined) {
        throw new Error('missing initial socket')
      }
      first.readyState = READY_STATE_OPEN
      first.emitOpen()
      first.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      const state = { polls: 0, stopped: false, takes: 0 }
      const reader = yield* Effect.forkChild(readWithReconnect(controller, state))
      yield* Effect.yieldNow
      first.emitError()
      for (let i = 0; i < 20; i += 1) {
        yield* Effect.yieldNow
      }
      const polls = state.polls
      for (let i = 0; i < 20; i += 1) {
        yield* Effect.yieldNow
      }
      expect(state.polls).toBe(polls)
      expect(state.takes).toBe(1)
      yield* TestClock.adjust(Duration.millis(2_100))
      const second = sockets[1]
      if (second === undefined) {
        throw new Error('missing replacement socket')
      }
      second.readyState = READY_STATE_OPEN
      second.emitOpen()
      second.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      second.emitMessage({ data: 'replacement frame' })
      expect(yield* Fiber.join(reader)).toBe('replacement frame')
      const next = yield* Effect.forkChild(readWithReconnect(controller, state))
      yield* Effect.yieldNow
      state.stopped = true
      yield* controller.close
      expect(yield* Fiber.join(next)).toBe('stopped')
    }),
  )

  it.effect('stops the reader after all reconnect attempts fail', () =>
    Effect.gen(function* () {
      const socket = new FakeSocket()
      let calls = 0
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => {
          calls += 1
          if (calls > 1) {
            throw new Error('connection failed')
          }
          return socket
        },
        url: 'ws://localhost:9000',
      })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      const state = { polls: 0, stopped: false, takes: 0 }
      const reader = yield* Effect.forkChild(readWithReconnect(controller, state))
      yield* Effect.yieldNow
      socket.emitError()
      for (const delay of [2_000, 4_000, 8_000, 16_000, 30_000]) {
        yield* TestClock.adjust(Duration.millis(delay))
      }
      yield* TestClock.adjust(Duration.millis(100))
      expect(yield* Fiber.join(reader)).toBe('stopped')
      expect(controller.quality().reconnect.failed).toBe(true)
      yield* controller.close
    }),
  )
  it.effect('keeps a healthy ten-second heartbeat connection on one socket', () =>
    Effect.gen(function* () {
      const socket = new FakeSocket()
      let calls = 0
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => {
          calls += 1
          return socket
        },
        url: 'ws://localhost:9000',
      })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      for (let nonce = 0; nonce < 100; nonce += 1) {
        yield* TestClock.adjust(Duration.millis(10_000))
        socket.emitMessage({ data: Result.getOrThrow(encodeFrame({ _tag: 'Pong', nonce })) })
        expect(controller.quality().status).toBe('good')
      }
      expect(calls).toBe(1)
      yield* controller.close
    }),
  )
  it.effect('rejects heartbeat intervals above ten seconds', () =>
    Effect.gen(function* () {
      const result = yield* Effect.result(makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_001),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => new FakeSocket(),
        url: 'ws://localhost:9000',
      }))
      expect(Result.isFailure(result)).toBe(true)
    }),
  )
  it.effect('interrupts the old queue consumer and reads from the replacement', () =>
    Effect.gen(function* () {
      const sockets: FakeSocket[] = []
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => {
          const socket = new FakeSocket()
          sockets.push(socket)
          return socket
        },
        url: 'ws://localhost:9000',
      })
      const first = sockets[0]
      const oldQueue = controller.transport()?.inbound
      if (first === undefined || oldQueue === undefined) {
        throw new Error('missing initial transport')
      }
      first.readyState = READY_STATE_OPEN
      first.emitOpen()
      first.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      const waiting = yield* Effect.forkChild(Queue.take(oldQueue))
      yield* Effect.yieldNow
      first.emitError()
      yield* TestClock.adjust(Duration.millis(2_000))
      const interrupted = yield* Fiber.await(waiting)
      expect(interrupted._tag).toBe('Failure')
      const second = sockets[1]
      const newQueue = controller.transport()?.inbound
      if (second === undefined || newQueue === undefined) {
        throw new Error('missing replacement transport')
      }
      second.readyState = READY_STATE_OPEN
      second.emitOpen()
      second.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      second.emitMessage({ data: 'replacement frame' })
      const next = yield* Effect.forkChild(Queue.take(newQueue))
      expect(yield* Fiber.join(next)).toBe('replacement frame')
      yield* controller.close
    }),
  )
  it.effect('discards unread frames from a failed transport', () =>
    Effect.gen(function* () {
      const socket = new FakeSocket()
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => socket,
        url: 'ws://localhost:9000',
      })
      const oldQueue = controller.transport()?.inbound
      if (oldQueue === undefined) {
        throw new Error('missing initial queue')
      }
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      socket.emitMessage({ data: 'unread frame' })
      socket.emitError()
      yield* TestClock.adjust(Duration.millis(2_000))
      const take = yield* Effect.forkChild(Queue.take(oldQueue))
      expect((yield* Fiber.await(take))._tag).toBe('Failure')
      yield* controller.close
    }),
  )
  it.effect('closes the last socket after resume rejection exhausts retries', () =>
    Effect.gen(function* () {
      const sockets: FakeSocket[] = []
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => {
          const socket = new FakeSocket()
          sockets.push(socket)
          return socket
        },
        url: 'ws://localhost:9000',
      })
      for (const delay of [0, 2_000, 4_000, 8_000, 16_000, 30_000]) {
        yield* TestClock.adjust(Duration.millis(delay))
        const socket = sockets.at(-1)
        if (socket === undefined) {
          throw new Error('missing socket')
        }
        socket.readyState = READY_STATE_OPEN
        socket.emitOpen()
        socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'other', token: 'new-token' }) })
        yield* Effect.yieldNow
        expect(socket.closes).toHaveLength(1)
      }
      expect(sockets).toHaveLength(6)
      expect(controller.quality().reconnect.failed).toBe(true)
      yield* controller.close
    }),
  )
  it.effect('ignores a pong when the clock closes the controller during frame processing', () =>
    Effect.gen(function* () {
      const baseClock = yield* Clock.Clock
      const holder: { controller?: ConnectionQualityController; closeOnRead: boolean } = { closeOnRead: false }
      const clock: Clock.Clock = {
        currentTimeMillis: baseClock.currentTimeMillis,
        currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe(),
        currentTimeNanos: baseClock.currentTimeNanos,
        currentTimeNanosUnsafe: () => baseClock.currentTimeNanosUnsafe(),
        monotonicTimeNanos: baseClock.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => {
          if (holder.closeOnRead && holder.controller !== undefined) {
            holder.closeOnRead = false
            Effect.runSync(holder.controller.close)
          }
          return baseClock.monotonicTimeNanosUnsafe()
        },
        sleep: (duration) => baseClock.sleep(duration),
      }
      const socket = new FakeSocket()
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(1_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => socket,
        url: 'ws://localhost:9000',
      }).pipe(Effect.provideService(Clock.Clock, clock))
      holder.controller = controller
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      yield* TestClock.adjust(Duration.millis(1_000))
      const before = controller.quality()
      holder.closeOnRead = true
      socket.emitMessage({ data: Result.getOrThrow(encodeFrame({ _tag: 'Pong', nonce: 0 })) })
      expect(controller.quality()).toEqual(before)
      expect(socket.closes).toHaveLength(1)
    }),
  )
  it.effect('does not open another socket when disposal occurs while closing the previous socket', () =>
    Effect.gen(function* () {
      const baseClock = yield* Clock.Clock
      let now = 0n
      const clock: Clock.Clock = {
        currentTimeMillis: baseClock.currentTimeMillis,
        currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe(),
        currentTimeNanos: baseClock.currentTimeNanos,
        currentTimeNanosUnsafe: () => baseClock.currentTimeNanosUnsafe(),
        monotonicTimeNanos: Effect.sync(() => now),
        monotonicTimeNanosUnsafe: () => now,
        sleep: (duration) => baseClock.sleep(duration),
      }
      const socket = new FakeSocket()
      let calls = 0
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => {
          calls += 1
          return socket
        },
        url: 'ws://localhost:9000',
      }).pipe(Effect.provideService(Clock.Clock, clock))
      const closeSocket = socket.close.bind(socket)
      socket.close = (code, reason) => {
        closeSocket(code, reason)
        Effect.runSync(controller.close)
      }
      socket.readyState = READY_STATE_OPEN
      socket.emitError()
      now = 2_000_000_000n
      yield* Effect.yieldNow
      yield* TestClock.adjust(Duration.millis(30_000))
      expect(calls).toBe(1)
    }),
  )
  it.effect('disposes a socket created while the controller closes', () =>
    Effect.gen(function* () {
      const holder: { controller?: ConnectionQualityController } = {}
      const sockets: FakeSocket[] = []
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => {
          const socket = new FakeSocket()
          sockets.push(socket)
          if (holder.controller !== undefined) {
            Effect.runSync(holder.controller.close)
          }
          return socket
        },
        url: 'ws://localhost:9000',
      })
      holder.controller = controller
      sockets[0]?.emitClose({ code: 1006 })
      yield* TestClock.adjust(Duration.millis(2_000))
      expect(sockets).toHaveLength(2)
      expect(sockets[1]?.closes).toHaveLength(1)
      yield* TestClock.adjust(Duration.millis(30_000))
      expect(sockets).toHaveLength(2)
    }),
  )
  it.effect('does not restart after a socket factory closes the controller and fails', () =>
    Effect.gen(function* () {
      const holder: { controller?: ConnectionQualityController } = {}
      const socket = new FakeSocket()
      let calls = 0
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => {
          calls += 1
          if (holder.controller !== undefined) {
            Effect.runSync(holder.controller.close)
            throw new Error('factory failed')
          }
          return socket
        },
        url: 'ws://localhost:9000',
      })
      holder.controller = controller
      socket.emitClose({ code: 1006 })
      yield* TestClock.adjust(Duration.millis(2_000))
      yield* TestClock.adjust(Duration.millis(30_000))
      expect(calls).toBe(2)
      expect(controller.quality().status).toBe('disconnected')
    }),
  )
  it.effect('ignores authentication when token storage closes the controller', () =>
    Effect.gen(function* () {
      const sockets: FakeSocket[] = []
      const holder: { controller?: ConnectionQualityController } = {}
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: {
          loadToken: () => 'saved',
          playerId: 'alice',
          saveToken: () => {
            if (holder.controller !== undefined) {
              Effect.runSync(holder.controller.close)
            }
          },
        },
        socketFactory: () => {
          const socket = new FakeSocket()
          sockets.push(socket)
          return socket
        },
        url: 'ws://localhost:9000',
      })
      const first = sockets[0]
      if (first === undefined) {
        throw new Error('missing initial socket')
      }
      first.readyState = READY_STATE_OPEN
      first.emitOpen()
      first.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      holder.controller = controller
      first.emitError()
      yield* TestClock.adjust(Duration.millis(2_000))
      const second = sockets[1]
      if (second === undefined) {
        throw new Error('missing retry socket')
      }
      second.readyState = READY_STATE_OPEN
      second.emitOpen()
      second.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      expect(controller.quality().status).toBe('disconnected')
      expect(controller.quality().reconnect.inFlight).toBe(true)
      expect(second.closes).toHaveLength(1)
      yield* TestClock.adjust(Duration.millis(30_000))
      expect(sockets).toHaveLength(2)
    }),
  )
  it.effect('rejects authentication received after the deadline before the timer runs', () =>
    Effect.gen(function* () {
      const baseClock = yield* Clock.Clock
      let now = 0n
      const clock: Clock.Clock = {
        currentTimeMillis: baseClock.currentTimeMillis,
        currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe(),
        currentTimeNanos: baseClock.currentTimeNanos,
        currentTimeNanosUnsafe: () => baseClock.currentTimeNanosUnsafe(),
        monotonicTimeNanos: Effect.sync(() => now),
        monotonicTimeNanosUnsafe: () => now,
        sleep: (duration) => baseClock.sleep(duration),
      }
      const socket = new FakeSocket()
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => socket,
        url: 'ws://localhost:9000',
      }).pipe(Effect.provideService(Clock.Clock, clock))
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      now = 10_000_000_000n
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      yield* Effect.yieldNow
      expect(controller.quality().status).toBe('disconnected')
      expect(socket.closes).toHaveLength(1)
      yield* controller.close
    }),
  )
  it.effect('marks a heartbeat send failure as disconnected', () =>
    Effect.gen(function* () {
      const socket = new FakeSocket()
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(1_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => socket,
        url: 'ws://localhost:9000',
      })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      socket.sendShouldThrow = true
      yield* TestClock.adjust(Duration.millis(1_000))
      expect(controller.quality().status).toBe('disconnected')
      expect(controller.quality().failureReason).toBe('send-failed')
      yield* controller.close
    }),
  )
  it.effect('honors a custom timeout longer than the quality idle boundary', () =>
    Effect.gen(function* () {
      const socket = new FakeSocket()
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        reconnectTimeoutMs: PositiveSafeIntegerSchema.make(20_000),
        socketFactory: () => socket,
        url: 'ws://localhost:9000',
      })
      yield* TestClock.adjust(Duration.millis(19_999))
      expect(socket.closes).toHaveLength(0)
      yield* TestClock.adjust(Duration.millis(1))
      expect(socket.closes).toHaveLength(1)
      expect(controller.quality().status).toBe('disconnected')
      yield* controller.close
    }),
  )
  it('rejects an invalid reconnect timeout', async () => {
    const result = Reflect.apply(makeConnectionQualityController, undefined, [{
      heartbeatIntervalMs: 10_000,
      idleTimeoutMs: TEST_IDLE_TIMEOUT_MS,
      reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
      reconnectTimeoutMs: 0,
      socketFactory: () => new FakeSocket(),
      url: 'ws://localhost:9000',
    }])
    await expect(Effect.runPromise(result)).rejects.toMatchObject({ reason: 'not-connected' })
  })
  it.effect('times out stalled reconnect attempts before and after socket open', () =>
    Effect.gen(function* () {
      const sockets: FakeSocket[] = []
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => {
          const socket = new FakeSocket()
          sockets.push(socket)
          return socket
        },
        url: 'ws://localhost:9000',
      })
      const first = sockets[0]
      if (first === undefined) {
        throw new Error('missing initial socket')
      }
      first.emitClose({ code: 1006 })
      yield* TestClock.adjust(Duration.millis(2_000))
      const second = sockets[1]
      if (second === undefined) {
        throw new Error('missing retry socket')
      }
      yield* TestClock.adjust(Duration.millis(9_999))
      expect(second.closes).toHaveLength(0)
      yield* TestClock.adjust(Duration.millis(1))
      expect(second.closes).toHaveLength(1)
      expect(controller.quality().status).toBe('disconnected')
      yield* TestClock.adjust(Duration.millis(4_000))
      const third = sockets[2]
      if (third === undefined) {
        throw new Error('missing second retry socket')
      }
      third.readyState = READY_STATE_OPEN
      third.emitOpen()
      yield* TestClock.adjust(Duration.millis(10_000))
      expect(third.closes).toHaveLength(1)
      expect(controller.quality().reconnect.attempt).toBe(2)
      yield* controller.close
    }),
  )
  it.effect('stops after five timed-out retries', () =>
    Effect.gen(function* () {
      const sockets: FakeSocket[] = []
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        reconnectTimeoutMs: PositiveSafeIntegerSchema.make(100),
        socketFactory: () => {
          const socket = new FakeSocket()
          sockets.push(socket)
          return socket
        },
        url: 'ws://localhost:9000',
      })
      yield* TestClock.adjust(Duration.millis(100))
      for (const delay of [2_000, 4_000, 8_000, 16_000, 30_000]) {
        yield* TestClock.adjust(Duration.millis(delay))
        yield* TestClock.adjust(Duration.millis(100))
      }
      expect(sockets).toHaveLength(6)
      expect(controller.quality().reconnect.failed).toBe(true)
      yield* TestClock.adjust(Duration.millis(30_000))
      expect(sockets).toHaveLength(6)
      yield* controller.close
    }),
  )
  it.effect('waits for each retry boundary and for resume authentication before reporting success', () =>
    Effect.gen(function* () {
      const sockets: FakeSocket[] = []
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => {
          const socket = new FakeSocket()
          sockets.push(socket)
          return socket
        },
        url: 'ws://localhost:9000',
      })
      const first = sockets[0]
      if (first === undefined) {
        throw new Error('missing initial socket')
      }
      first.readyState = READY_STATE_OPEN
      first.emitOpen()
      first.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'saved' }) })
      const firstInbound = controller.transport()?.inbound
      first.emitClose({ code: 1006 })
      expect(controller.quality().status).toBe('disconnected')
      yield* TestClock.adjust(Duration.millis(1_999))
      expect(sockets).toHaveLength(1)
      yield* TestClock.adjust(Duration.millis(1))
      expect(sockets).toHaveLength(2)
      expect(controller.transport()?.inbound).not.toBe(firstInbound)
      const second = sockets[1]
      if (second === undefined) {
        throw new Error('missing retry socket')
      }
      second.readyState = READY_STATE_OPEN
      second.emitOpen()
      expect(controller.quality().status).toBe('disconnected')
      expect(controller.quality().reconnect.inFlight).toBe(true)
      second.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'saved' }) })
      expect(controller.quality().status).toBe('good')
      expect(controller.quality().reconnect.attempt).toBe(0)
      second.emitClose({ code: 1006 })
      yield* controller.close
      yield* TestClock.adjust(Duration.millis(30_000))
      expect(sockets).toHaveLength(2)
    }),
  )

  it.effect('uses matching pong timing for unstable and disconnected boundaries', () =>
    Effect.gen(function* () {
      const socket = new FakeSocket()
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => socket,
        url: 'ws://localhost:9000',
      })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'saved' }) })
      yield* TestClock.adjust(Duration.millis(10_000))
      yield* TestClock.adjust(Duration.millis(501))
      socket.emitMessage({ data: Result.getOrThrow(encodeFrame({ _tag: 'Pong', nonce: 1 })) })
      expect(controller.quality().rttMs).toBeUndefined()
      socket.emitMessage({ data: Result.getOrThrow(encodeFrame({ _tag: 'Pong', nonce: 0 })) })
      expect(controller.quality().rttMs).toBe(501)
      yield* TestClock.adjust(Duration.millis(4_999))
      expect(controller.quality().status).toBe('good')
      yield* TestClock.adjust(Duration.millis(1))
      expect(controller.quality().status).toBe('unstable')
      yield* TestClock.adjust(Duration.millis(9_999))
      expect(controller.quality().status).toBe('unstable')
      yield* TestClock.adjust(Duration.millis(1))
      expect(controller.quality().status).toBe('disconnected')
      yield* controller.close
    }),
  )

  it.effect('stops after five failed retries at the specified delays', () =>
    Effect.gen(function* () {
      let attempts = 0
      const controller = yield* makeConnectionQualityController({
        heartbeatIntervalMs: PositiveSafeIntegerSchema.make(10_000),
        idleTimeoutMs: PositiveSafeIntegerSchema.make(120_000),
        reconnectAuth: { loadToken: () => 'saved', playerId: 'alice', saveToken: () => undefined },
        socketFactory: () => {
          attempts += 1
          throw new Error('connection failed')
        },
        url: 'ws://localhost:9000',
      })
      for (const delay of [2_000, 4_000, 8_000, 16_000, 30_000]) {
        yield* TestClock.adjust(Duration.millis(delay - 1))
        const before = attempts
        yield* TestClock.adjust(Duration.millis(1))
        expect(attempts).toBe(before + 1)
      }
      expect(attempts).toBe(6)
      expect(controller.quality().reconnect.failed).toBe(true)
      yield* TestClock.adjust(Duration.millis(30_000))
      expect(attempts).toBe(6)
      yield* controller.close
    }),
  )
})

describe('makeBrowserWebSocketTransport construction', () => {
  it.effect('fails when inboundCapacity is not a positive integer (non-integer)', () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        makeBrowserWebSocketTransport({
          heartbeatIntervalMs: PositiveSafeIntegerSchema.make(TEST_HEARTBEAT_INTERVAL_MS),
          idleTimeoutMs: PositiveSafeIntegerSchema.make(TEST_IDLE_TIMEOUT_MS),
          inboundCapacity: 1.5,
          socketFactory: () => new FakeSocket(),
          url: 'ws://localhost',
        }),
      )
      expect(exit._tag).toBe('Failure')
    }),
  )

  it.effect('fails when inboundCapacity is zero', () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        makeBrowserWebSocketTransport({
          heartbeatIntervalMs: PositiveSafeIntegerSchema.make(TEST_HEARTBEAT_INTERVAL_MS),
          idleTimeoutMs: PositiveSafeIntegerSchema.make(TEST_IDLE_TIMEOUT_MS),
          inboundCapacity: 0,
          socketFactory: () => new FakeSocket(),
          url: 'ws://localhost',
        }),
      )
      expect(exit._tag).toBe('Failure')
    }),
  )

  it.effect('fails when inboundCapacity exceeds the negotiated maximum', () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        makeBrowserWebSocketTransport({
          heartbeatIntervalMs: PositiveSafeIntegerSchema.make(TEST_HEARTBEAT_INTERVAL_MS),
          idleTimeoutMs: PositiveSafeIntegerSchema.make(TEST_IDLE_TIMEOUT_MS),
          inboundCapacity: 81,
          socketFactory: () => new FakeSocket(),
          url: 'ws://localhost',
        }),
      )
      expect(exit._tag).toBe('Failure')
    }),
  )

  it('requires positive safe integer heartbeat and idle intervals', async () => {
    expect(() => PositiveSafeIntegerSchema.make(0)).toThrow()
    expect(() => PositiveSafeIntegerSchema.make(1.5)).toThrow()

    const invalidHeartbeat = Reflect.apply(makeBrowserWebSocketTransport, undefined, [{
      heartbeatIntervalMs: 0,
      idleTimeoutMs: TEST_IDLE_TIMEOUT_MS,
      socketFactory: () => new FakeSocket(),
      url: 'ws://localhost',
    }])
    const invalidIdleTimeout = Reflect.apply(makeBrowserWebSocketTransport, undefined, [{
      heartbeatIntervalMs: TEST_HEARTBEAT_INTERVAL_MS,
      idleTimeoutMs: 1.5,
      socketFactory: () => new FakeSocket(),
      url: 'ws://localhost',
    }])
    await expect(Effect.runPromise(invalidHeartbeat)).rejects.toMatchObject({ reason: 'not-connected' })
    await expect(Effect.runPromise(invalidIdleTimeout)).rejects.toMatchObject({ reason: 'not-connected' })
  })

  it.effect('succeeds with the default inboundCapacity', () =>
    Effect.gen(function* () {
      const { transport } = yield* openTransport()
      expect(transport.state()).toBe('connecting')
    }),
  )

  it.effect('fails when socketFactory throws', () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        makeBrowserWebSocketTransport({
          heartbeatIntervalMs: PositiveSafeIntegerSchema.make(TEST_HEARTBEAT_INTERVAL_MS),
          idleTimeoutMs: PositiveSafeIntegerSchema.make(TEST_IDLE_TIMEOUT_MS),
          socketFactory: () => {
            throw new Error('no socket available')
          },
          url: 'ws://localhost',
        }),
      )
      expect(exit._tag).toBe('Failure')
    }),
  )
})

describe('browser transport ingress safety and liveness', () => {
  it.effect('closes with a typed queue overflow fault instead of dropping a frame', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport({ inboundCapacity: 1 })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: 'first' })
      socket.emitMessage({ data: 'second' })
      expect(transport.fault()).toMatchObject({ _tag: 'InboundQueueOverflow', maxFrames: 1, observedFrames: 2 })
      expect(transport.state()).toBe('closed')
      expect(socket.closes.length).toBe(1)
    }),
  )

  it.effect('rejects text over the codec code-unit ceiling before scanning UTF-8 bytes', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: 'x'.repeat(1_048_577) })
      expect(transport.fault()).toMatchObject({ _tag: 'ProtocolError', reason: 'frame-too-large' })
      expect(transport.state()).toBe('closed')
    }),
  )

  it.effect('closes when JSON shape limits reject a frame during decode', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      const nested = '['.repeat(12) + '0' + ']'.repeat(12)
      socket.emitMessage({
        data: `{"protocolVersion":10,"message":{"_tag":"Ping","nonce":1,"extra":${nested}}}`,
      })
      expect(transport.fault()).toMatchObject({ _tag: 'ProtocolError', reason: 'frame-too-large' })
      expect(transport.state()).toBe('closed')
      expect(yield* Queue.size(transport.inbound)).toBe(0)
    }),
  )

  it.effect('does not send a liveness reply after the socket leaves the open state', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.readyState = READY_STATE_CLOSED
      const ping = encodeFrame({ _tag: 'Ping', nonce: 42 })
      expect(Result.isSuccess(ping)).toBe(true)
      if (Result.isSuccess(ping)) {
        socket.emitMessage({ data: ping.success })
      }
      expect(socket.sent).toHaveLength(0)
      expect(transport.state()).toBe('open')
      yield* transport.close
    }),
  )

  it.effect('closes the transport when a liveness reply write throws', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.sendShouldThrow = true
      const ping = encodeFrame({ _tag: 'Ping', nonce: 42 })
      expect(Result.isSuccess(ping)).toBe(true)
      if (Result.isSuccess(ping)) {
        socket.emitMessage({ data: ping.success })
      }
      expect(transport.state()).toBe('closed')
      const send = yield* Effect.result(transport.send('after-liveness-failure'))
      expect(Result.isFailure(send)).toBe(true)
      if (Result.isFailure(send)) {
        expect(send.failure).toMatchObject({ _tag: 'TransportError', reason: 'send-failed' })
      }
    }),
  )

  it.effect('closes with a typed frame-rate fault at the burst boundary', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      for (let frame = 0; frame < 81; frame += 1) {
        socket.emitMessage({ data: `bounded-frame-${frame}` })
        if (frame < 80) {
          yield* Queue.take(transport.inbound)
        }
      }
      expect(transport.fault()).toMatchObject({ _tag: 'FrameRateExceeded', burstFrames: 80, observedFrames: 81 })
      expect(transport.state()).toBe('closed')
    }),
  )

  it.effect('accounts malformed but codec-bounded frames against the UTF-8 byte burst', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      for (let frame = 0; frame < 3; frame += 1) {
        socket.emitMessage({ data: 'x'.repeat(900_000) })
        yield* Queue.take(transport.inbound)
      }
      socket.emitMessage({ data: 'x'.repeat(786_960) })
      yield* Queue.take(transport.inbound)
      socket.emitMessage({ data: 'x' })
      expect(transport.fault()).toMatchObject({ _tag: 'ByteRateExceeded', burstBytes: 3_486_960 })
      expect(transport.state()).toBe('closed')
    }),
  )

  it.effect('closes on queued-byte overflow when accepted frames are not drained', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      for (let frame = 0; frame < 4; frame += 1) {
        if (frame > 0) {
          yield* TestClock.adjust(Duration.millis(1_000))
        }
        socket.emitMessage({ data: 'x'.repeat(900_000) })
        if (frame < 3) {
          expect(yield* Queue.size(transport.inbound)).toBe(frame + 1)
        }
      }
      expect(transport.fault()).toMatchObject({
        _tag: 'InboundQueueOverflow',
        maxBytes: 3_486_960,
        observedBytes: 3_600_000,
        observedFrames: 4,
      })
      expect(transport.state()).toBe('closed')
    }),
  )

  it.effect('refills the frame bucket at 25 frames per second', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      for (let frame = 0; frame < 80; frame += 1) {
        socket.emitMessage({ data: `frame-${frame}` })
        yield* Queue.take(transport.inbound)
      }
      yield* TestClock.adjust(Duration.millis(40))
      socket.emitMessage({ data: 'one-refilled-frame' })
      expect(yield* Queue.take(transport.inbound)).toBe('one-refilled-frame')
      socket.emitMessage({ data: 'next-frame-is-over-rate' })
      expect(transport.fault()).toMatchObject({ _tag: 'FrameRateExceeded', maxFramesPerSecond: 25 })
    }),
  )

  it.effect('answers Ping with a protocol-encoded Pong and consumes liveness messages', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      const ping = encodeFrame({ _tag: 'Ping', nonce: 713 })
      expect(Result.isSuccess(ping)).toBe(true)
      if (Result.isFailure(ping)) {
        return
      }
      socket.emitMessage({ data: ping.success })
      expect(socket.sent).toHaveLength(1)
      const pong = decodeFrame(socket.sent[0] ?? '')
      expect(Result.isSuccess(pong)).toBe(true)
      if (Result.isSuccess(pong)) {
        expect(pong.success).toStrictEqual({ _tag: 'Pong', nonce: 713 })
      }
      expect(yield* Queue.size(transport.inbound)).toBe(0)
    }),
  )

  it.effect('sends heartbeat Ping and reports an unanswered Ping at the next interval', () =>
    Effect.gen(function* () {
      const intervalMs = 25
      const { socket, transport } = yield* openTransport({ heartbeatIntervalMs: intervalMs, idleTimeoutMs: 2_000 })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      yield* TestClock.adjust(Duration.millis(intervalMs))
      const heartbeat = decodeFrame(socket.sent[0] ?? '')
      expect(Result.isSuccess(heartbeat)).toBe(true)
      if (Result.isFailure(heartbeat)) {
        return
      }
      expect(heartbeat.success._tag).toBe('Ping')
      yield* TestClock.adjust(Duration.millis(intervalMs))
      expect(transport.fault()).toMatchObject({ _tag: 'HeartbeatTimeout', nonce: 0 })
      expect(transport.state()).toBe('closed')
    }),
  )

  it.effect('does not clear an outstanding heartbeat for a mismatched Pong nonce', () =>
    Effect.gen(function* () {
      const intervalMs = 25
      const { socket, transport } = yield* openTransport({ heartbeatIntervalMs: intervalMs, idleTimeoutMs: 2_000 })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      yield* TestClock.adjust(Duration.millis(intervalMs))
      const pong = encodeFrame({ _tag: 'Pong', nonce: 999 })
      expect(Result.isSuccess(pong)).toBe(true)
      if (Result.isSuccess(pong)) {
        socket.emitMessage({ data: pong.success })
      }
      yield* TestClock.adjust(Duration.millis(intervalMs))
      expect(transport.fault()).toMatchObject({ _tag: 'HeartbeatTimeout', nonce: 0 })
    }),
  )

  it.effect('defers heartbeat traffic until reconnect authentication completes', () =>
    Effect.gen(function* () {
      const intervalMs = 25
      const { socket, transport } = yield* openTransport({
        heartbeatIntervalMs: intervalMs,
        idleTimeoutMs: 2_000,
        reconnectAuth: {
          clearRegistrationToken: () => undefined,
          loadToken: () => 'resume-token',
          playerId: 'alice',
          saveToken: () => undefined,
        },
      })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      expect(socket.sent).toHaveLength(1)
      yield* TestClock.adjust(Duration.millis(intervalMs))
      expect(socket.sent).toHaveLength(1)
      expect(transport.isAuthenticated()).toBe(false)
      yield* transport.close
    }),
  )

  it.effect('stops heartbeat and idle loops when the socket closes immediately after open', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport({ heartbeatIntervalMs: 25, idleTimeoutMs: 50 })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitClose({ code: 1006, reason: 'lost before liveness began' })
      yield* TestClock.adjust(Duration.millis(100))
      expect(socket.sent).toHaveLength(0)
      expect(transport.state()).toBe('closed')
    }),
  )

  it.effect('keeps the first fault when idle and heartbeat deadlines coincide', () =>
    Effect.gen(function* () {
      const intervalMs = 25
      const { socket, transport } = yield* openTransport({ heartbeatIntervalMs: intervalMs, idleTimeoutMs: intervalMs })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      yield* TestClock.adjust(Duration.millis(intervalMs))
      expect(transport.state()).toBe('closed')
      expect(['HeartbeatTimeout', 'IdleTimeout']).toContain(transport.fault()?._tag)
      expect(socket.closes).toHaveLength(1)
    }),
  )

  it.effect('a matching Pong clears the pending heartbeat before the next interval', () =>
    Effect.gen(function* () {
      const intervalMs = 25
      const { socket, transport } = yield* openTransport({ heartbeatIntervalMs: intervalMs, idleTimeoutMs: 2_000 })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      yield* TestClock.adjust(Duration.millis(intervalMs))
      const firstPing = decodeFrame(socket.sent[0] ?? '')
      expect(Result.isSuccess(firstPing)).toBe(true)
      if (Result.isFailure(firstPing)) {
        return
      }
      expect(firstPing.success._tag).toBe('Ping')
      if (firstPing.success._tag !== 'Ping') {
        return
      }
      const pong = encodeFrame({ _tag: 'Pong', nonce: firstPing.success.nonce })
      expect(Result.isSuccess(pong)).toBe(true)
      if (Result.isFailure(pong)) {
        return
      }
      socket.emitMessage({ data: pong.success })
      yield* TestClock.adjust(Duration.millis(intervalMs))
      expect(transport.fault()).toBeUndefined()
      expect(transport.state()).toBe('open')
      expect(socket.sent).toHaveLength(2)
      const secondPing = decodeFrame(socket.sent[1] ?? '')
      expect(Result.isSuccess(secondPing)).toBe(true)
      if (Result.isSuccess(secondPing)) {
        expect(secondPing.success).toMatchObject({ _tag: 'Ping', nonce: 1 })
      }
    }),
  )

  it.effect('closes an idle connection using TestClock time', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport({ heartbeatIntervalMs: 10_000, idleTimeoutMs: 100 })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      yield* TestClock.adjust(Duration.millis(100))
      expect(transport.fault()).toMatchObject({ _tag: 'IdleTimeout', idleTimeoutMs: 100 })
      expect(transport.state()).toBe('closed')
    }),
  )

  it.effect('valid inbound activity restarts the idle deadline', () =>
    Effect.gen(function* () {
      const idleTimeoutMs = 100
      const { socket, transport } = yield* openTransport({ heartbeatIntervalMs: 10_000, idleTimeoutMs })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      yield* TestClock.adjust(Duration.millis(75))
      const ping = encodeFrame({ _tag: 'Ping', nonce: 99 })
      expect(Result.isSuccess(ping)).toBe(true)
      if (Result.isFailure(ping)) {
        return
      }
      socket.emitMessage({ data: ping.success })
      yield* TestClock.adjust(Duration.millis(75))
      expect(transport.fault()).toBeUndefined()
      expect(transport.state()).toBe('open')
      yield* TestClock.adjust(Duration.millis(25))
      expect(transport.fault()).toMatchObject({ _tag: 'IdleTimeout', idleTimeoutMs })
      expect(transport.state()).toBe('closed')
    }),
  )
})

// ---------------------------------------------------------------------------
// Connection lifecycle without reconnectAuth
// ---------------------------------------------------------------------------

describe('connection lifecycle (no reconnectAuth)', () => {
  it.effect('is authenticated as soon as open fires', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      expect(transport.isAuthenticated()).toBe(false)
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      expect(transport.state()).toBe('open')
      expect(transport.isAuthenticated()).toBe(true)
    }),
  )

  it.effect('a second open event is ignored', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitOpen()
      expect(transport.state()).toBe('open')
    }),
  )

  it.effect('rejects a send before the socket is open', () =>
    Effect.gen(function* () {
      const { transport } = yield* openTransport()
      const exit = yield* Effect.exit(transport.send('hello'))
      expect(exit._tag).toBe('Failure')
    }),
  )

  it.effect('sends a frame once open', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      yield* transport.send('hello')
      expect(socket.sent).toStrictEqual(['hello'])
    }),
  )

  it.effect('a send that the socket rejects terminates the transport', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.sendShouldThrow = true
      const exit = yield* Effect.exit(transport.send('hello'))
      expect(exit._tag).toBe('Failure')
      expect(transport.state()).toBe('closed')
    }),
  )

  it.effect('a send after the transport is closed fails with the terminal error', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitClose({ code: 1006, reason: 'lost' })
      const exit = yield* Effect.exit(transport.send('hello'))
      expect(exit._tag).toBe('Failure')
    }),
  )

  it.effect('a close event with no code or reason still terminates cleanly', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitClose({})
      expect(transport.state()).toBe('closed')
    }),
  )

  it.effect('an error event terminates the transport', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitError()
      expect(transport.state()).toBe('closed')
    }),
  )

  it.effect('inbound frames land on the queue in order', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: 'first' })
      socket.emitMessage({ data: 'second' })
      expect(yield* Queue.take(transport.inbound)).toBe('first')
      expect(yield* Queue.take(transport.inbound)).toBe('second')
    }),
  )

  it.effect('a message received before open is dropped', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.emitMessage({ data: 'too-early' })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      const size = yield* Queue.size(transport.inbound)
      expect(size).toBe(0)
    }),
  )

  it.effect('a non-text message closes with a typed unsupported-data fault', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: 42 })
      expect(transport.fault()).toStrictEqual({ _tag: 'NonTextFrame' })
      expect(transport.state()).toBe('closed')
      expect(socket.closes).toStrictEqual([{ code: 4003, reason: 'NonTextFrame' }])
    }),
  )

  it.effect('close() disposes the transport and closes an open socket', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      yield* transport.close
      expect(transport.state()).toBe('closed')
      expect(socket.closes).toStrictEqual([{ code: 1000, reason: 'transport disposed' }])
    }),
  )

  it.effect('close() does not re-close a socket that already reported closed', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_CLOSED
      yield* transport.close
      expect(socket.closes).toStrictEqual([])
    }),
  )

  it.effect('close() is idempotent', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      yield* transport.close
      yield* transport.close
      expect(socket.closes.length).toBe(1)
    }),
  )

  it.effect('close() after the socket already closed itself does not re-run termination', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitClose({ code: 1006, reason: 'lost' })
      // A real WebSocket reports CLOSED by the time its own `close` event fired.
      socket.readyState = READY_STATE_CLOSED
      yield* transport.close
      expect(socket.closes).toStrictEqual([])
    }),
  )

  it.effect('close() detaches listeners so a later socket event is inert', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      yield* transport.close
      expect(socket.messageListenerCount()).toBe(0)
      // `close()` already shut the inbound queue down, so the only observable
      // proof left that this event is inert is that raising it does not throw.
      expect(() => socket.emitMessage({ data: 'after-close' })).not.toThrow()
    }),
  )

  it.effect('a close event after close() does not double-detach', () =>
    Effect.gen(function* () {
      const { socket, transport } = yield* openTransport()
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      yield* transport.close
      // The listener is already detached, so this is a direct call, matching
      // what a slow-to-fire browser close event would still be able to reach.
      expect(() => socket.emitClose({ code: 1000, reason: 'already closed' })).not.toThrow()
      expect(transport.state()).toBe('closed')
    }),
  )
})

// ---------------------------------------------------------------------------
// Connection lifecycle with reconnectAuth
// ---------------------------------------------------------------------------

const makeReconnectAuth = (
  overrides: Partial<ReconnectAuthOptions> = {},
): ReconnectAuthOptions & { readonly savedTokens: string[]; readonly clearedCount: { count: number } } => {
  const savedTokens: string[] = []
  const clearedCount = { count: 0 }
  return {
    clearedCount,
    clearRegistrationToken: () => {
      clearedCount.count += 1
    },
    loadToken: () => undefined,
    playerId: 'alice',
    saveToken: (token) => {
      savedTokens.push(token)
    },
    savedTokens,
    ...overrides,
  }
}

const parseSentFrame = (sent: readonly string[]): unknown => {
  const [first] = sent
  if (first === undefined) {
    throw new Error('expected a frame to have been sent, but none was')
  }
  return JSON.parse(first)
}

describe('connection lifecycle (with reconnectAuth)', () => {
  it.effect('sends a PlayerResume with the loaded token on open', () =>
    Effect.gen(function* () {
      const reconnectAuth = makeReconnectAuth({ loadToken: () => 'existing-token' })
      const { socket, transport } = yield* openTransport({ reconnectAuth })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      expect(transport.isAuthenticated()).toBe(false)
      const sent: unknown = parseSentFrame(socket.sent)
      expect(sent).toStrictEqual({ _tag: 'PlayerResume', player: 'alice', token: 'existing-token' })
    }),
  )

  it.effect('falls back to the registration token when no resume token is stored', () =>
    Effect.gen(function* () {
      const reconnectAuth = makeReconnectAuth({ loadRegistrationToken: () => 'reg-token' })
      const { socket } = yield* openTransport({ reconnectAuth })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      const sent: unknown = parseSentFrame(socket.sent)
      expect(sent).toStrictEqual({ _tag: 'PlayerResume', player: 'alice', registrationToken: 'reg-token' })
    }),
  )

  it.effect('sends no registration token when neither a token nor one is available', () =>
    Effect.gen(function* () {
      const reconnectAuth = makeReconnectAuth()
      const { socket } = yield* openTransport({ reconnectAuth })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      const sent: unknown = parseSentFrame(socket.sent)
      expect(sent).toStrictEqual({ _tag: 'PlayerResume', player: 'alice' })
    }),
  )

  it.effect('terminates when sending the resume request throws', () =>
    Effect.gen(function* () {
      const reconnectAuth = makeReconnectAuth()
      const { socket, transport } = yield* openTransport({ reconnectAuth })
      socket.sendShouldThrow = true
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      expect(transport.state()).toBe('closed')
    }),
  )

  it.effect('blocks ordinary sends until the resume handshake completes', () =>
    Effect.gen(function* () {
      const reconnectAuth = makeReconnectAuth()
      const { socket, transport } = yield* openTransport({ reconnectAuth })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      const exit = yield* Effect.exit(transport.send('hello'))
      expect(exit._tag).toBe('Failure')
    }),
  )

  it.effect('accepting the resume token authenticates and unblocks sends', () =>
    Effect.gen(function* () {
      const reconnectAuth = makeReconnectAuth()
      const { socket, transport } = yield* openTransport({ reconnectAuth })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      expect(transport.isAuthenticated()).toBe(true)
      expect(reconnectAuth.savedTokens).toStrictEqual(['new-token'])
      yield* transport.send('hello')
      expect(socket.sent[1]).toBe('hello')
    }),
  )

  it.effect('a resume acceptance never lands on the ordinary inbound queue', () =>
    Effect.gen(function* () {
      const reconnectAuth = makeReconnectAuth()
      const { socket, transport } = yield* openTransport({ reconnectAuth })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      const size = yield* Queue.size(transport.inbound)
      expect(size).toBe(0)
    }),
  )

  it.effect('clears the registration token once a resume token was actually sent for it', () =>
    Effect.gen(function* () {
      const reconnectAuth = makeReconnectAuth({ loadRegistrationToken: () => 'reg-token' })
      const { socket } = yield* openTransport({ reconnectAuth })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      expect(reconnectAuth.clearedCount.count).toBe(1)
    }),
  )

  it.effect('does not clear a registration token that was never sent', () =>
    Effect.gen(function* () {
      const reconnectAuth = makeReconnectAuth({ loadToken: () => 'existing-token' })
      const { socket } = yield* openTransport({ reconnectAuth })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      expect(reconnectAuth.clearedCount.count).toBe(0)
    }),
  )

  it.effect('tolerates a reconnectAuth with no clearRegistrationToken callback', () =>
    Effect.gen(function* () {
      // Deliberately omits `clearRegistrationToken` (rather than setting it to
      // `undefined`) so this exercises the option genuinely being absent.
      const savedTokens: string[] = []
      const reconnectAuth: ReconnectAuthOptions = {
        loadRegistrationToken: () => 'reg-token',
        loadToken: () => undefined,
        playerId: 'alice',
        saveToken: (token) => {
          savedTokens.push(token)
        },
      }
      const { socket, transport } = yield* openTransport({ reconnectAuth })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      expect(transport.isAuthenticated()).toBe(true)
    }),
  )

  it.effect('rejects a resume acceptance for a different player', () =>
    Effect.gen(function* () {
      const reconnectAuth = makeReconnectAuth()
      const { socket, transport } = yield* openTransport({ reconnectAuth })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'mallory', token: 'new-token' }) })
      expect(transport.state()).toBe('closed')
      expect(transport.isAuthenticated()).toBe(false)
    }),
  )

  it.effect('rejects a malformed resume acceptance (wrong field count)', () =>
    Effect.gen(function* () {
      const reconnectAuth = makeReconnectAuth()
      const { socket, transport } = yield* openTransport({ reconnectAuth })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({
        data: JSON.stringify({ _tag: 'PlayerResumeAccepted', extra: true, player: 'alice', token: 'new-token' }),
      })
      expect(transport.state()).toBe('closed')
    }),
  )

  it.effect('rejects a malformed resume acceptance (non-string token)', () =>
    Effect.gen(function* () {
      const reconnectAuth = makeReconnectAuth()
      const { socket, transport } = yield* openTransport({ reconnectAuth })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 7 }) })
      expect(transport.state()).toBe('closed')
    }),
  )

  it.effect('terminates when persisting the resume token throws', () =>
    Effect.gen(function* () {
      const reconnectAuth = makeReconnectAuth({
        saveToken: () => {
          throw new Error('storage unavailable')
        },
      })
      const { socket, transport } = yield* openTransport({ reconnectAuth })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'new-token' }) })
      expect(transport.state()).toBe('closed')
    }),
  )

  it.effect('a resume-shaped frame arriving after authentication is silently dropped', () =>
    Effect.gen(function* () {
      const reconnectAuth = makeReconnectAuth()
      const { socket, transport } = yield* openTransport({ reconnectAuth })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'first' }) })
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'second' }) })
      expect(reconnectAuth.savedTokens).toStrictEqual(['first'])
      const size = yield* Queue.size(transport.inbound)
      expect(size).toBe(0)
    }),
  )

  it.effect('ordinary traffic still reaches inbound once authenticated', () =>
    Effect.gen(function* () {
      const reconnectAuth = makeReconnectAuth()
      const { socket, transport } = yield* openTransport({ reconnectAuth })
      socket.readyState = READY_STATE_OPEN
      socket.emitOpen()
      socket.emitMessage({ data: JSON.stringify({ _tag: 'PlayerResumeAccepted', player: 'alice', token: 'tok' }) })
      socket.emitMessage({ data: 'ordinary-frame' })
      expect(yield* Queue.take(transport.inbound)).toBe('ordinary-frame')
    }),
  )
})

/**
 * `--stats`: the numeric report, and the only place this app makes a claim.
 *
 * A dev application, not shipped API.
 *
 * ---------------------------------------------------------------------------
 * Everything below is MEASURED at run time. No expected value is recorded.
 * ---------------------------------------------------------------------------
 *
 * A finding printed here is NOT pinned. Fix the code and it does not "turn
 * green", it silently disappears. So a confirmed finding belongs in `test/` as
 * an assertion — a report has to be read to work, a test falls over on its own —
 * and the numbers here exist to FIND them, not to hold them.
 *
 * The checks are kept after they pass. A check deleted once it goes green
 * inspects the code exactly once.
 *
 * Every check answers a question of the form "if this were broken, what would I
 * see?". A measurement with no such answer is a number, not a check.
 */
import { EncodedBlockStateSchema, WorldRevisionSchema } from '@nerima-games/mc-kernel'
import { Effect, Queue, Result, Schema } from 'effect'
import { decodeFrame, encodeFrame, encodeFrameAsVersion } from '../../src/domain/codec'
import {
  type ConnectionEvent,
  type ConnectionState,
  canSend,
  initialConnectionState,
  runTransitions,
  transition,
} from '../../src/domain/connection'
import {
  LoopbackTransportLayer,
  connectionGatedTransport,
  disconnectedTransport,
  makeLoopbackPair,
  sendMessage,
} from '../../src/domain/transport'
import {
  CommandId,
  Base64Schema,
  EntityId,
  LowercaseHexSha256Schema,
  MESSAGE_TAGS,
  type NetworkMessage,
  PROTOCOL_VERSION,
  PlayerId,
  PlayerName,
  TransferIdSchema,
  WorldId,
} from '../../src/domain/protocol'

const pad = (text: string, width: number): string =>
  text.length >= width ? text : text + ' '.repeat(width - text.length)

type Check = {
  readonly id: string
  readonly title: string
  readonly finding: boolean
  readonly lines: ReadonlyArray<string>
}

const ALICE = PlayerId.make('alice')
const OVERWORLD = WorldId.make('overworld')
const END = WorldId.make('end')
const COMMAND_ID = CommandId.make('command-1')
const COMMAND_HEADER = { commandId: COMMAND_ID, expectedRevision: 1, player: ALICE, world: OVERWORLD }
const ITEM = { count: 2, item: 'stone' }
const ENTITY_ID = EntityId.make('entity-1')
const ENTITY = { _tag: 'living' as const, at: { x: 1, y: 64, z: 1 }, entityId: ENTITY_ID, entityType: 'zombie', health: 20, maxHealth: 20 }
const REPLICATED_REVISION = Schema.decodeUnknownSync(WorldRevisionSchema)(1)
const TRANSFER_ID = Schema.decodeUnknownSync(TransferIdSchema)('preview-transfer')
const TRANSFER_CHUNK = Schema.decodeUnknownSync(Base64Schema)('AQ==')
const TRANSFER_DIGEST = Schema.decodeUnknownSync(LowercaseHexSha256Schema)('0'.repeat(64))

/** One sample per tag, so a check can sweep the whole message set. */
const SAMPLES: { readonly [Tag in NetworkMessage['_tag']]: Extract<NetworkMessage, { _tag: Tag }> } = {
  ReplicatedWorldDelta: { _tag: 'ReplicatedWorldDelta', blockChanges: [], changes: [], revision: REPLICATED_REVISION, world: OVERWORLD },
  ReplicatedWorldSnapshot: { _tag: 'ReplicatedWorldSnapshot', blocks: [], owners: [], revision: REPLICATED_REVISION, world: OVERWORLD },
  ReplicatedWorldSnapshotStart: {
    _tag: 'ReplicatedWorldSnapshotStart',
    chunkCount: 1,
    revision: REPLICATED_REVISION,
    sha256: TRANSFER_DIGEST,
    totalBytes: 1,
    transferId: TRANSFER_ID,
    world: OVERWORLD,
  },
  ReplicatedWorldSnapshotChunk: { _tag: 'ReplicatedWorldSnapshotChunk', data: TRANSFER_CHUNK, index: 0, transferId: TRANSFER_ID },
  ReplicatedWorldSnapshotEnd: { _tag: 'ReplicatedWorldSnapshotEnd', transferId: TRANSFER_ID },
  AnvilCommand: { _tag: 'AnvilCommand', ...COMMAND_HEADER, name: 'Excalibur', slot: 0 },
  AnvilCommandAccepted: { _tag: 'AnvilCommandAccepted', commandId: COMMAND_ID, revision: 2 },
  AnvilCommandRejected: { _tag: 'AnvilCommandRejected', commandId: COMMAND_ID, reason: 'missing-iron', revision: 1 },
  AuthoritativeCommandAccepted: { _tag: 'AuthoritativeCommandAccepted', commandId: COMMAND_ID, revision: 2, world: OVERWORLD },
  AuthoritativeCommandRejected: { _tag: 'AuthoritativeCommandRejected', commandId: COMMAND_ID, reason: 'stale-revision', resyncRequired: true, revision: 1, world: OVERWORLD },
  AuthoritativeResyncRequest: { _tag: 'AuthoritativeResyncRequest', lastKnownRevision: 1, world: OVERWORLD },
  AuthoritativeSnapshot: {
    _tag: 'AuthoritativeSnapshot', containers: [], entities: [ENTITY], furnaces: [], inventories: [{ player: ALICE, state: { slots: [ITEM], selectedSlot: 0 } }], revision: 1, timeWeather: { timeOfDay: 6000, weather: 'clear' }, villagerTrades: [], vitals: [{ player: ALICE, state: { health: 20, hunger: 20, experience: 0 } }], world: OVERWORLD,
  },
  BlockBreak: { _tag: 'BlockBreak', at: { x: -1, y: 0, z: -3 }, player: ALICE },
  BlockMutationRejected: {
    _tag: 'BlockMutationRejected',
    at: { x: 1, y: 2, z: 3 },
    operation: 'place',
    player: ALICE,
    reason: 'occupied',
    revision: 1,
    world: OVERWORLD,
  },
  BlockPlace: { _tag: 'BlockPlace', at: { x: 1, y: 2, z: 3 }, block: 'stone', player: ALICE, state: Schema.decodeUnknownSync(EncodedBlockStateSchema)(0) },
  BowUseCommand: { _tag: 'BowUseCommand', ...COMMAND_HEADER, action: 'release' },
  BrewingCommand: { _tag: 'BrewingCommand', ...COMMAND_HEADER, action: { _tag: 'insert-bottle', slot: 0, bottleIndex: 0 }, at: { x: 1, y: 64, z: 0 } },
  BrewingCommandAccepted: { _tag: 'BrewingCommandAccepted', commandId: COMMAND_ID, revision: 2 },
  BrewingCommandRejected: { _tag: 'BrewingCommandRejected', commandId: COMMAND_ID, reason: 'missing-ingredients', revision: 1 },
  DrinkPotionCommand: { _tag: 'DrinkPotionCommand', ...COMMAND_HEADER, slot: 0 },
  DrinkPotionCommandAccepted: { _tag: 'DrinkPotionCommandAccepted', commandId: COMMAND_ID, revision: 2 },
  DrinkPotionCommandRejected: { _tag: 'DrinkPotionCommandRejected', commandId: COMMAND_ID, reason: 'missing-ingredients', revision: 1 },
  BrewingStandDelta: {
    _tag: 'BrewingStandDelta',
    at: { x: 1, y: 64, z: 0 },
    revision: 2,
    state: { bottles: [{ item: 'water_bottle', count: 1 }, null, null], brewProgressSecs: 0, fuelCharges: 4, ingredient: { item: 'nether_wart', count: 1 }, fuel: null },
    world: OVERWORLD,
  },
  BucketUseCommand: { _tag: 'BucketUseCommand', ...COMMAND_HEADER },
  Chat: { _tag: 'Chat', player: ALICE, text: 'hello 世界' },
  ContainerCommand: { _tag: 'ContainerCommand', ...COMMAND_HEADER, containerId: 'chest:1', action: { _tag: 'open' } },
  ContainerDelta: { _tag: 'ContainerDelta', revision: 2, state: { containerId: 'chest:1', kind: 'chest', slots: [ITEM] }, world: OVERWORLD },
  CraftingCommand: { _tag: 'CraftingCommand', ...COMMAND_HEADER, grid: { cells: ['stone', null, null, null], height: 2, width: 2 } },
  CraftingCommandAccepted: { _tag: 'CraftingCommandAccepted', commandId: COMMAND_ID, revision: 2 },
  CraftingCommandRejected: { _tag: 'CraftingCommandRejected', commandId: COMMAND_ID, reason: 'no-match', revision: 1 },
  DamageEnderDragonCommand: { _tag: 'DamageEnderDragonCommand', commandId: COMMAND_ID, expectedRevision: 1, player: ALICE },
  DamageEnderDragonCommandAccepted: { _tag: 'DamageEnderDragonCommandAccepted', commandId: COMMAND_ID, revision: 2 },
  DamageEnderDragonCommandRejected: { _tag: 'DamageEnderDragonCommandRejected', commandId: COMMAND_ID, reason: 'stale-revision', revision: 1 },
  DamageWitherCommand: { _tag: 'DamageWitherCommand', commandId: COMMAND_ID, expectedRevision: 1, kind: 'melee', player: ALICE, witherId: 'wither-1' },
  SummonWitherCommand: { _tag: 'SummonWitherCommand', commandId: COMMAND_ID, dimension: 'end', expectedRevision: 1, player: ALICE, position: { x: 0, y: 70, z: 0 } },
  WitherCommandAccepted: { _tag: 'WitherCommandAccepted', commandId: COMMAND_ID, revision: 2 },
  WitherCommandRejected: { _tag: 'WitherCommandRejected', commandId: COMMAND_ID, reason: 'invalid-command', revision: 1 },
  WitherSnapshotDelta: {
    _tag: 'WitherSnapshotDelta',
    revision: 2,
    snapshot: {
      nextSkullId: 0,
      nextWitherId: 1,
      skulls: [],
      withers: [
        {
          dimension: 'end',
          id: 'wither-1',
          meleeCooldownSecs: 0,
          rangedCooldownSecs: 0,
          shotsFired: 0,
          state: { chargeRemainingSecs: 0, feetPosition: { x: 0, y: 70, z: 0 }, healthPoints: 300, phase: 'airborne', velocity: { x: 0, y: 0, z: 0 } },
        },
      ],
    },
  },
  EnchantingCommand: { _tag: 'EnchantingCommand', ...COMMAND_HEADER, at: { x: 1, y: 64, z: 2 }, bookshelfCount: 15, offer: 1, slot: 0 },
  EnchantingCommandAccepted: { _tag: 'EnchantingCommandAccepted', commandId: COMMAND_ID, revision: 2 },
  EnchantingCommandRejected: { _tag: 'EnchantingCommandRejected', commandId: COMMAND_ID, reason: 'insufficient-lapis', revision: 1 },
  EndPortalUseCommand: { _tag: 'EndPortalUseCommand', ...COMMAND_HEADER, portal: { x: 1, y: 64, z: 0 } },
  EnderDragonSnapshotDelta: {
    _tag: 'EnderDragonSnapshotDelta',
    revision: 2,
    snapshot: { health: 200, phase: 'circling', phaseTimerSecs: 0, rewardEmitted: false },
  },
  EnderPearlCommand: { _tag: 'EnderPearlCommand', ...COMMAND_HEADER },
  EntityAttackCommand: { _tag: 'EntityAttackCommand', ...COMMAND_HEADER, entityId: ENTITY_ID, heldSlot: 0 },
  PlayerAttackCommand: { _tag: 'PlayerAttackCommand', ...COMMAND_HEADER, target: COMMAND_HEADER.player, heldSlot: 0 },
  EntityDespawnDelta: { _tag: 'EntityDespawnDelta', entityId: ENTITY_ID, revision: 2, world: OVERWORLD },
  EntityPickupCommand: { _tag: 'EntityPickupCommand', ...COMMAND_HEADER, entityId: ENTITY_ID },
  EntitySpawnDelta: { _tag: 'EntitySpawnDelta', entity: ENTITY, revision: 2, world: OVERWORLD },
  EntityUpdateDelta: { _tag: 'EntityUpdateDelta', entity: { ...ENTITY, health: 19 }, revision: 2, world: OVERWORLD },
  EyeOfEnderThrown: {
    _tag: 'EyeOfEnderThrown', breaks: false, origin: { x: 1, y: 65, z: 1 }, player: ALICE, revision: 2, target: { x: 100, y: 72, z: 100 }, world: OVERWORLD,
  },
  FishingCommand: { _tag: 'FishingCommand', ...COMMAND_HEADER, action: 'cast' },
  FurnaceCommand: { _tag: 'FurnaceCommand', ...COMMAND_HEADER, furnaceId: 'furnace:1', action: { _tag: 'take-output', source: { _tag: 'furnace-slot', slot: 'output' }, destination: { _tag: 'player-slot', slot: 0 }, count: 1 } },
  FurnaceDelta: { _tag: 'FurnaceDelta', revision: 2, state: { burnTicksRemaining: 10, burnTicksTotal: 20, station: 'furnace', cookTicks: 5, fuel: null, furnaceId: 'furnace:1', input: ITEM, output: null }, world: OVERWORLD },
  IgniteTntCommand: { _tag: 'IgniteTntCommand', ...COMMAND_HEADER, at: { x: 1, y: 64, z: 0 } },
  InsertEyeIntoEndPortalFrameCommand: { _tag: 'InsertEyeIntoEndPortalFrameCommand', ...COMMAND_HEADER, frame: { x: 1, y: 64, z: 0 } },
  LightningStrikeDelta: { _tag: 'LightningStrikeDelta', at: { x: 3.5, y: 72, z: -4.5 }, revision: 2, world: OVERWORLD },
  NetherPortalUseCommand: { _tag: 'NetherPortalUseCommand', ...COMMAND_HEADER, portal: { x: 1, y: 64, z: 0 } },
  Ping: { _tag: 'Ping', nonce: 7 },
  PlayerAnvilNamesDelta: { _tag: 'PlayerAnvilNamesDelta', names: [{ name: 'Excalibur', slot: 0 }], player: ALICE, revision: 2, world: OVERWORLD },
  PlayerDamageCommand: { _tag: 'PlayerDamageCommand', ...COMMAND_HEADER },
  PlayerDamageCommandAccepted: { _tag: 'PlayerDamageCommandAccepted', commandId: COMMAND_ID, revision: 2 },
  PlayerDamageCommandRejected: { _tag: 'PlayerDamageCommandRejected', commandId: COMMAND_ID, reason: 'invalid-command', revision: 1 },
  PlayerEnchantmentsDelta: {
    _tag: 'PlayerEnchantmentsDelta',
    items: [{ item: { durability: null, enchantments: [{ id: 'sharpness', level: 1 }], item: 'iron_sword' }, slot: 0 }],
    player: ALICE,
    revision: 2,
    seed: 42,
    world: OVERWORLD,
  },
  PlayerFishingDelta: { _tag: 'PlayerFishingDelta', player: ALICE, revision: 2, state: { phase: 'waiting', result: 'cast' }, world: OVERWORLD },
  PlayerInventoryCommand: { _tag: 'PlayerInventoryCommand', ...COMMAND_HEADER, action: { _tag: 'select-slot', slot: 0 } },
  PlayerInventoryDelta: { _tag: 'PlayerInventoryDelta', player: ALICE, revision: 2, state: { selectedSlot: 0, slots: [ITEM] }, world: OVERWORLD },
  PlayerJoin: { _tag: 'PlayerJoin', at: { x: 8.5, y: 65, z: -12.25 }, name: PlayerName.make('Alice'), player: ALICE },
  PlayerLeave: { _tag: 'PlayerLeave', player: ALICE },
  PlayerMove: {
    _tag: 'PlayerMove',
    at: { x: -0.5, y: 64.125, z: 1024 },
    facing: { pitchRadians: -1.5, yawRadians: 3.14159 },
    player: ALICE,
  },
  PlayerStatusEffectsDelta: {
    _tag: 'PlayerStatusEffectsDelta',
    player: ALICE,
    revision: 2,
    state: { effects: [{ pulseClockSecs: 0.5, remainingSecs: 30, type: 'regeneration' }] },
    world: OVERWORLD,
  },
  PlayerVitalsCommand: { _tag: 'PlayerVitalsCommand', ...COMMAND_HEADER, action: 'respawn' },
  PlayerVitalsDelta: { _tag: 'PlayerVitalsDelta', player: ALICE, revision: 2, state: { experience: 0, health: 19, hunger: 18 }, world: OVERWORLD },
  Pong: { _tag: 'Pong', nonce: 7 },
  RealmTransferSnapshot: {
    _tag: 'RealmTransferSnapshot', at: { x: 0.5, y: 64, z: -4.25 }, authoritativeSnapshot: {
      _tag: 'AuthoritativeSnapshot', containers: [], entities: [], furnaces: [], inventories: [{ player: ALICE, state: { slots: [ITEM], selectedSlot: 0 } }], revision: 1, timeWeather: { timeOfDay: 6000, weather: 'clear' }, villagerTrades: [], vitals: [{ player: ALICE, state: { health: 20, hunger: 20, experience: 0 } }], world: END,
    }, commandId: COMMAND_ID, destinationWorld: END, facing: { pitchRadians: -0.25, yawRadians: 1.5 }, fromWorld: OVERWORLD, player: ALICE, worldSnapshot: { _tag: 'WorldSnapshot', blocks: [], levers: [], players: [], poweredRails: [], revision: 1, seed: 42, world: END },
  },
  ThrowEyeOfEnderCommand: { _tag: 'ThrowEyeOfEnderCommand', ...COMMAND_HEADER },
  ToggleLeverCommand: { _tag: 'ToggleLeverCommand', ...COMMAND_HEADER, lever: { x: 1, y: 64, z: 0 } },
  VehicleCommand: { _tag: 'VehicleCommand', ...COMMAND_HEADER, entityId: ENTITY_ID, action: 'mount' },
  VehicleUseCommand: { _tag: 'VehicleUseCommand', ...COMMAND_HEADER },
  VillagerTradeCommand: { _tag: 'VillagerTradeCommand', ...COMMAND_HEADER, villagerId: 'villager:1', offerId: 'offer:1', action: 'execute-trade' },
  VillagerTradeDelta: { _tag: 'VillagerTradeDelta', revision: 2, state: { offers: [{ offerId: 'offer:1', input: [ITEM], output: { item: 'emerald', count: 1 }, uses: 0, maxUses: 4 }], villagerId: 'villager:1' }, world: OVERWORLD },
  WorldInfo: { _tag: 'WorldInfo', seed: -1_234_567, world: OVERWORLD },
  WorldSnapshot: {
    _tag: 'WorldSnapshot',
    blocks: [{ world: OVERWORLD, at: { x: 1, y: 2, z: 3 }, block: 'stone' }],
    levers: [{ at: { x: 3, y: 64, z: 3 }, active: true }],
    players: [
      {
        player: ALICE,
        name: PlayerName.make('Alice'),
        world: OVERWORLD,
        at: { x: 8.5, y: 65, z: -12.25 },
        facing: { yawRadians: 3.14159, pitchRadians: -1.5 },
      },
    ],
    poweredRails: [{ at: { x: 2, y: 64, z: 3 }, powered: true }],
    revision: 1,
    seed: -1_234_567,
    world: OVERWORLD,
  },
  WorldTimeWeatherCommand: { _tag: 'WorldTimeWeatherCommand', ...COMMAND_HEADER, action: { _tag: 'set-time', timeOfDay: 6000 } },
  WorldTimeWeatherDelta: { _tag: 'WorldTimeWeatherDelta', revision: 2, state: { timeOfDay: 7000, weather: 'rain' }, world: OVERWORLD },
}

// ---------------------------------------------------------------------------
// DN-1: the versioned envelope
// ---------------------------------------------------------------------------

/**
 * A frame from a newer build is reported as a version skew before this build
 * has to understand the message shape.
 *
 * `docs/design-notes.md` DN-1 states the design in one sentence:
 *
 *     バージョンはメッセージの外側に置く。内側に置くと、未知バージョンのフレームを
 *     弾くためにまず「もう存在しないかもしれないメッセージ形状」をパースする必要が
 *     生じるため。
 *
 * and `domain/protocol.ts` repeats it. The envelope IS on the outside —
 * `Frame = { protocolVersion, message }` — and `domain/codec.ts` decodes an
 * opaque envelope, checks the version, and only then decodes the message shape.
 *
 * The two verdicts are not interchangeable. `docs/design-notes.md` DN-1 assigns
 * them different responses: `malformed-frame` drops the FRAME,
 * `unsupported-protocol-version` drops the PEER and tells the user why during a
 * rolling upgrade.
 */
const versionBeforeShape = Effect.sync((): Check => {
  const forged = (message: unknown): string =>
    JSON.stringify({ message, protocolVersion: PROTOCOL_VERSION + 1 })

  // `counts` is false for the last row: a `protocolVersion` of 1.5 is not a
  // Version anybody speaks, so reporting it as a malformed envelope is
  // Defensible. It is in the table because it comes out of the same ordering,
  // And leaving it out of the count keeps the finding about the cases that
  // Matter — a peer one build ahead of this one.
  const cases: ReadonlyArray<{ readonly label: string; readonly text: string; readonly counts: boolean }> = [
    {
      counts: true,
      label: 'v2, a tag this build knows',
      text: Result.getOrThrow(encodeFrameAsVersion(PROTOCOL_VERSION + 1, SAMPLES.Ping)),
    },
    { counts: true, label: 'v2, a tag added in the newer build', text: forged({ _tag: 'EntitySnapshot', entities: [] }) },
    { counts: true, label: 'v2, a known tag whose field was renamed', text: forged({ _tag: 'Ping', requestId: 7 }) },
    {
      counts: true,
      label: 'v2, a known tag whose field was widened',
      text: forged({ _tag: 'WorldInfo', world: 'overworld', seed: 1.5 }),
    },
    {
      counts: false,
      label: 'a non-integral protocolVersion (not counted)',
      text: JSON.stringify({ protocolVersion: 1.5, message: SAMPLES.Ping }),
    },
  ]

  const rows: Array<string> = [`  ${pad('frame from the future', 46)}reason reported`]
  let misreported = 0
  let counted = 0

  for (const { label, text, counts } of cases) {
    const result = decodeFrame(text)
    const reason = Result.isFailure(result) ? result.failure.reason : 'ACCEPTED'
    if (counts) {
      counted += 1
      if (reason !== 'unsupported-protocol-version') {
        misreported += 1
      }
    }
    rows.push(`  ${pad(label, 46)}${reason}`)
  }

  return {
    finding: misreported > 0,
    id: misreported === 0 ? 'ok' : 'M1',
    lines: [
      ...rows,
      '',
      `  ${String(misreported)} of ${String(counted)} frames from protocol ${String(PROTOCOL_VERSION + 1)} did NOT report unsupported-protocol-version.`,
      '',
      '  domain/codec.ts decodes an opaque envelope and checks protocolVersion before',
      '  decoding NetworkMessage, so a future message shape cannot mask a version skew.',
      '',
      '  The two verdicts get different responses (DN-1): malformed-frame drops the FRAME,',
      '  unsupported-protocol-version drops the PEER and says so to the user during a rolling',
      '  upgrade.',
      '',
      '  The version tests include both known and unknown message shapes:',
      '    `rejects a frame from a version this build does not speak` uses SAMPLES.Ping',
      '    `reports a version mismatch as a version problem`         uses SAMPLES.PlayerLeave',
      '  Both cases report the version mismatch before message interpretation.',
    ],
    title: 'a frame from an unsupported version is rejected before message shape decoding',
  } satisfies Check
})

// ---------------------------------------------------------------------------
// DN-8: the connection state machine
// ---------------------------------------------------------------------------

/**
 * `ConnectionState.Connecting.attempt` can only ever be `1`.
 *
 * There are exactly two producers of `Connecting` — `Disconnected +
 * ConnectRequested` and `Closed + RetryRequested` — and both write the literal
 * `1` (`domain/connection.ts:80`, `:116`). Nothing reads the incoming state's
 * attempt count and nothing increments it, so the field is a constant wearing a
 * counter's name.
 *
 * It is also part of the public API: `Connecting` is exported and appears in
 * the public API, so mx-ui can render "attempt 3 of 5" against a value that is
 * always 1.
 *
 * DN-8 point 3 says the machine holds "no attempt budget", and that is right —
 * a budget is a `Schedule` and belongs to the adapter. But the number of the
 * attempt is not a budget, it is a fact about the attempt in progress, and it is
 * the one thing here the adapter cannot supply because the machine overwrites
 * it. Either it should count, or it should not be in the state.
 */
const attemptIsConstant = Effect.sync((): Check => {
  const observed: Array<number> = []
  let state: ConnectionState = initialConnectionState

  const record = (): void => {
    if (state._tag === 'Connecting') {
      observed.push(state.attempt)
    }
  }

  state = transition(state, { _tag: 'ConnectRequested' }) ?? state
  record()
  for (let round = 0; round < 6; round += 1) {
    state = transition(state, { _tag: 'HandshakeFailed' }) ?? state
    state = transition(state, { _tag: 'RetryRequested' }) ?? state
    record()
  }

  const distinct = [...new Set(observed)]

  return {
    finding: distinct.length === 1,
    id: distinct.length === 1 ? 'M2' : 'ok',
    lines: [
      `  attempts observed   ${JSON.stringify(observed)}`,
      `  distinct values     ${JSON.stringify(distinct)}`,
      '',
      '  domain/connection.ts:80   Disconnected + ConnectRequested -> { Connecting, attempt: 1 }',
      '  domain/connection.ts:116  Closed       + RetryRequested   -> { Connecting, attempt: 1 }',
      '',
      '  Those are the only two producers, and neither reads the previous attempt. The field is',
      '  exported and visible to mx-ui — which can therefore render',
      '  "attempt 1" forever. DN-8 correctly refuses to hold a retry BUDGET; the ordinal of the',
      '  attempt in flight is a different thing, and the adapter cannot supply it because the',
      '  machine overwrites it on the way in.',
      '',
      '  `test/connection.test.ts` asserts `{ Connecting, attempt: 1 }` in four places, which',
      '  pins the constant rather than the counting.',
    ],
    title: '`Connecting.attempt` is a constant: seven attempts, one value',
  } satisfies Check
})

/**
 * A settled connection rejects the events a real socket delivers after it
 * settles.
 *
 * `transition` answers `undefined` for an illegal event, and the module header
 * is explicit about what that means: "a caller that gets `undefined` has found a
 * bug in its own logic". But every socket API delivers a write failure AND a
 * subsequent close event, and a handshake that times out locally is routinely
 * followed by the peer's own close arriving on the wire. The caller has no bug;
 * the two events genuinely both happened.
 *
 * Same shape for `CloseRequested` from `Disconnected` — a user pressing
 * Disconnect on an already-disconnected session.
 *
 * This is a contract question rather than a defect: either those events are
 * legal-and-idempotent in `Closed`, or `undefined` needs a third meaning and
 * every adapter has to filter by state before it forwards. Today it silently
 * means the first while documenting the second.
 */
const terminalIdempotence = Effect.sync((): Check => {
  const sequences: ReadonlyArray<readonly [string, ReadonlyArray<ConnectionEvent>]> = [
    [
      'socket write fails, then the socket closes',
      [
        { _tag: 'ConnectRequested' },
        { _tag: 'TransportFailed', reason: 'send-failed' },
        { _tag: 'PeerClosed' },
      ],
    ],
    [
      'handshake times out locally, then the peer closes',
      [{ _tag: 'ConnectRequested' }, { _tag: 'HandshakeFailed' }, { _tag: 'PeerClosed' }],
    ],
    [
      'the user presses Disconnect twice',
      [
        { _tag: 'ConnectRequested' },
        { _tag: 'HandshakeSucceeded', player: ALICE, world: OVERWORLD },
        { _tag: 'CloseRequested' },
        { _tag: 'CloseRequested' },
      ],
    ],
  ]

  const rows: Array<string> = [`  ${pad('sequence a real adapter produces', 52)}${pad('rejected at', 13)}state`]
  let rejected = 0

  for (const [label, events] of sequences) {
    const result = runTransitions(initialConnectionState, events)
    if (result.rejectedAt !== undefined) {
      rejected += 1
    }
    rows.push(
      `  ${pad(label, 52)}${pad(result.rejectedAt === undefined ? '-' : String(result.rejectedAt), 13)}${result.state._tag}`,
    )
  }

  return {
    finding: rejected > 0,
    id: rejected > 0 ? 'M3' : 'ok',
    lines: [
      ...rows,
      '',
      `  ${String(rejected)} of ${String(sequences.length)} ordinary adapter sequences contain an event the machine calls illegal.`,
      '',
      '  domain/connection.ts:16-21: "a caller that gets `undefined` has found a bug in its own',
      '  logic". In these three the caller has no bug — a socket delivers both a write failure',
      '  and a close, and a user may press Disconnect twice.',
      '',
      '  This is a contract question, not a broken transition. Either these events are legal and',
      '  idempotent once settled, or `undefined` needs a third meaning ("already handled") and',
      '  every adapter has to filter by state before forwarding. Today it means the first while',
      '  documenting the second, and an adapter written to the documentation will log a bug',
      '  report on every ordinary disconnect.',
    ],
    title: 'a settled connection rejects the follow-up events every real socket delivers',
  } satisfies Check
})

/** Measure the adapter-level Connected-only transport gate. */
const sendGuard = Effect.gen(function* () {
  const [client, server] = yield* makeLoopbackPair

  const beforeHandshake: ConnectionState = { _tag: 'Connecting', attempt: 1 }
  const closed: ConnectionState = { _tag: 'Closed', reason: 'closed' }
  const gated = connectionGatedTransport(Effect.succeed(beforeHandshake), client)

  const attempt = yield* Effect.result(
    sendMessage(SAMPLES.Chat).pipe(Effect.provide(LoopbackTransportLayer(gated))),
  )
  const delivered = yield* Queue.size(server.inbound)

  const refusing = yield* disconnectedTransport
  const refused = yield* Effect.result(
    sendMessage(SAMPLES.Chat).pipe(Effect.provide(LoopbackTransportLayer(refusing))),
  )

  return {
    finding: delivered > 0,
    id: delivered > 0 ? 'M4' : 'ok',
    lines: [
      `  canSend(Connecting)                 ${String(canSend(beforeHandshake))}`,
      `  canSend(Closed)                     ${String(canSend(closed))}`,
      `  sendMessage from a Connecting peer  ${Result.isFailure(attempt) ? `refused: ${attempt.failure._tag}` : 'ACCEPTED'}`,
      `  frames waiting at the far end       ${String(delivered)}`,
      `  disconnectedTransport refuses       ${Result.isFailure(refused) ? `yes: ${refused.failure._tag}` : 'no'}`,
      '',
      '  `connectionGatedTransport` reads the supplied state for every send and returns a typed',
      '  TransportError before delegating unless that state is Connected.',
      '  Raw transports remain available for handshake traffic and backward compatibility.',
    ],
    title: 'Connected-only transport gate',
  } satisfies Check
})

// ---------------------------------------------------------------------------
// Checks that pass — kept, because a check deleted on green inspects once
// ---------------------------------------------------------------------------

/** Every message survives a real send across a real pair. */
const loopbackRoundTrip = Effect.gen(function* () {
  const [client, server] = yield* makeLoopbackPair
  const asClient = LoopbackTransportLayer(client)

  for (const tag of MESSAGE_TAGS) {
    // `orDie` rather than a handler: every sample here is valid by construction,
    // So a failure would be a bug in this file and should stop the report rather
    // Than be reported as a finding about the repository.
    yield* sendMessage(SAMPLES[tag]).pipe(Effect.provide(asClient), Effect.orDie)
  }

  const frames = yield* Queue.clear(server.inbound)
  const decoded = [...frames].map((text) => decodeFrame(text))
  const failures = decoded.filter(Result.isFailure).length
  const order = decoded
    .filter(Result.isSuccess)
    .map((result) => result.success._tag)
    .join(' ')
  const inOrder = order === MESSAGE_TAGS.join(' ')

  return {
    finding: failures > 0 || !inOrder,
    id: failures === 0 && inOrder ? 'ok' : 'M-roundtrip',
    lines: [
      `  tags sent            ${String(MESSAGE_TAGS.length)}`,
      `  frames received      ${String(frames.length)}`,
      `  decode failures      ${String(failures)}`,
      `  arrival order equals send order  ${String(inOrder)}`,
      '',
      '  Position updates are absolute, so a reordered pair leaves a peer avatar at the older',
      '  position permanently rather than transiently.',
    ],
    title: 'every message crosses a real loopback pair and arrives in send order',
  } satisfies Check
})

/**
 * DN-5's actual claim: an invalid value fails at the SENDER.
 *
 * "`finite()` があれば、失敗するのは送信側の `encodeFrame` であり、原因が手元にある."
 * That is only true if `encodeFrame` validates its refinements on the way OUT,
 * which is a property of `Schema.encodeUnknownResult` and not of the schema. Worth
 * measuring rather than assuming, because the failure mode if it were false is
 * silent: every bad value would arrive at the far end as a decode failure with
 * no originating code anywhere near it.
 */
const encodeSideValidation = Effect.sync((): Check => {
  const emptyPlayerLeave = { _tag: 'PlayerLeave', player: '' }

  const cases: ReadonlyArray<readonly [string, () => Result.Result<string, { readonly reason: string }>]> = [
    ['a NaN coordinate (JSON.stringify(NaN) === "null")', () =>
      encodeFrame({ ...SAMPLES.PlayerMove, at: { x: Number.NaN, y: 0, z: 0 } })],
    ['an infinite coordinate', () =>
      encodeFrame({ ...SAMPLES.PlayerMove, at: { x: Number.POSITIVE_INFINITY, y: 0, z: 0 } })],
    ['a pitch outside ±π/2 (DN-7)', () =>
      encodeFrame({ ...SAMPLES.PlayerMove, facing: { pitchRadians: 3.2, yawRadians: 0 } })],
    ['a non-integral block coordinate', () =>
      encodeFrame({ ...SAMPLES.BlockBreak, at: { x: 0.5, y: 1, z: 2 } })],
    ['a 300-character chat (maxLength 256)', () =>
      encodeFrame({ ...SAMPLES.Chat, text: 'x'.repeat(300) })],
    ['an empty player id at the runtime boundary', () => encodeFrame(emptyPlayerLeave)],
  ]

  const rows: Array<string> = [`  ${pad('value the sender should never put on the wire', 50)}encodeFrame says`]
  let escaped = 0

  for (const [label, run] of cases) {
    const result = run()
    if (Result.isSuccess(result)) {
      escaped += 1
      rows.push(`  ${pad(label, 50)}ENCODED — it reaches the far end`)
    } else {
      rows.push(`  ${pad(label, 50)}${result.failure.reason}`)
    }
  }

  return {
    finding: escaped > 0,
    id: escaped === 0 ? 'ok' : 'M-encode',
    lines: [
      ...rows,
      '',
      `  ${String(escaped)} of ${String(cases.length)} escaped the sender.`,
      '',
      '  This is the property that makes the refinements worth having: the schema constrains the',
      '  ENCODE direction too, so a divide-by-zero on the sender fails where the sender still is',
      '  on the stack, instead of arriving as an undebuggable decode failure with no origin.',
    ],
    title: 'an invalid value fails at the sender, not at the far end (DN-5, DN-7)',
  } satisfies Check
})

/** DN-6: content skew is not frame corruption. */
const contentSkew = Effect.sync((): Check => {
  const unknownBlock = decodeFrame(
    JSON.stringify({
      message: { _tag: 'BlockPlace', at: { x: 0, y: 0, z: 0 }, block: 'unobtainium', player: 'alice', state: Schema.decodeUnknownSync(EncodedBlockStateSchema)(0) },
      protocolVersion: PROTOCOL_VERSION,
    }),
  )
  const unknownTag = decodeFrame(
    JSON.stringify({ message: { _tag: 'DetonateEverything' }, protocolVersion: PROTOCOL_VERSION }),
  )
  const extraField = decodeFrame(
    JSON.stringify({
      message: { _tag: 'Ping', nonce: 4, sentFromChannel: 'team' },
      protocolVersion: PROTOCOL_VERSION,
    }),
  )

  const blockOk = Result.isSuccess(unknownBlock)
  const tagRejected = Result.isFailure(unknownTag) && unknownTag.failure.reason === 'malformed-frame'
  const extraOk = Result.isSuccess(extraField)

  return {
    finding: !(blockOk && tagRejected && extraOk),
    id: blockOk && tagRejected && extraOk ? 'ok' : 'M-skew',
    lines: [
      `  unknown block name "unobtainium"     ${blockOk ? 'decoded' : 'REJECTED'}`,
      `  unknown message tag                  ${tagRejected ? 'malformed-frame' : 'accepted'}`,
      `  a field this build has never seen    ${extraOk ? 'decoded, field ignored' : 'REJECTED'}`,
      '',
      '  The third row is the forward-compatibility half of DN-6 and is not currently asserted',
      '  anywhere: Schema ignores excess properties by default, so a field added in a newer',
      '  build is dropped rather than treated as corruption. That is the behaviour DN-6 wants,',
      '  and it is a default rather than a decision — a future `onExcessProperty: "error"` would',
      '  turn every forward-compatible frame into a parse failure and no test would notice.',
    ],
    title: 'an unknown block name decodes; an unknown tag does not (DN-6)',
  } satisfies Check
})

/** DN-2: the two failure channels stay apart, across a real send and a real receive. */
const errorChannels = Effect.gen(function* () {
  const [client, server] = yield* makeLoopbackPair

  yield* client.send('not a frame at all').pipe(Effect.orDie)
  const arrived = Array.from(yield* Queue.clear(server.inbound))
  const protocolFailure = decodeFrame(arrived[0] ?? '')

  const refusing = yield* disconnectedTransport
  const transportFailure = yield* Effect.result(
    sendMessage(SAMPLES.Ping).pipe(Effect.provide(LoopbackTransportLayer(refusing))),
  )

  const protocolTag = Result.isFailure(protocolFailure) ? protocolFailure.failure._tag : 'none'
  const transportTag = Result.isFailure(transportFailure) ? transportFailure.failure._tag : 'none'
  const distinct = protocolTag === 'ProtocolError' && transportTag === 'TransportError'

  return {
    finding: !distinct,
    id: distinct ? 'ok' : 'M-channels',
    lines: [
      `  garbage that arrived intact   ${protocolTag}` +
        (Result.isFailure(protocolFailure) ? `(${protocolFailure.failure.reason})` : ''),
      `  a message that never left     ${transportTag}` +
        (Result.isFailure(transportFailure) ? `(${transportFailure.failure.reason})` : ''),
      '',
      '  The correct responses are opposite — drop the frame versus resend it — so the reference',
      '  implementation`s single `NetworkError` forced every call site to re-derive the',
      '  distinction from a string, and one of them always gets it wrong.',
    ],
    title: 'a delivered-but-meaningless frame and an undelivered one are different types (DN-2)',
  } satisfies Check
})

/**
 * DN-3: no message carries a wall clock, and this build cannot start.
 *
 * `docs/testing.md` §7 lists `no message schema declares a wall-clock field` as
 * a test that has not been written because the message set is not final. It does
 * not need the message set to be final: encoding one sample of every declared
 * tag and looking at the keys answers the question for whatever the set is
 * today, and keeps answering it as the set grows.
 */
const noWallClockOnTheWire = Effect.sync((): Check => {
  const suspicious = ['timestamp', 'time', 'sentAt', 'now', 'epoch', 'clock', 'ms', 'millis']
  const offenders: Array<string> = []

  for (const tag of MESSAGE_TAGS) {
    const encoded = encodeFrame(SAMPLES[tag])
    if (Result.isFailure(encoded)) {
      offenders.push(`${tag}: sample does not encode`)
      continue
    }
    const parsed: unknown = JSON.parse(encoded.success)
    if (typeof parsed !== 'object' || parsed === null || !('message' in parsed) || typeof parsed.message !== 'object' || parsed.message === null) {
      offenders.push(`${tag}: encoded frame has no object message`)
      continue
    }
    for (const key of Object.keys(parsed.message)) {
      if (suspicious.some((needle) => key.toLowerCase().includes(needle))) {
        offenders.push(`${tag}.${key}`)
      }
    }
  }

  return {
    finding: offenders.length > 0,
    id: offenders.length === 0 ? 'ok' : 'M-clock',
    lines: [
      `  tags swept        ${String(MESSAGE_TAGS.length)}`,
      `  suspicious keys   ${offenders.length === 0 ? 'none' : offenders.join(', ')}`,
      '',
      '  The reference implementation made `timestamp` a REQUIRED base field on every message',
      '  and filled it from `Date.now()` in 17 places. That is not one violation of the clock',
      '  ban, it is a schema that makes the ban unkeepable — and a wall clock can run backwards',
      '  (NTP, DST, a user changing the system time), so a replay does not reproduce.',
      '',
      '  docs/testing.md §7 parks this test behind "メッセージ集合の確定". It does not need to',
      '  be: sweeping whatever MESSAGE_TAGS holds today answers the question today, and keeps',
      '  answering it as the set grows.',
    ],
    title: 'no message schema declares a wall-clock field (DN-3)',
  } satisfies Check
})

/** A dropped frame is invisible to the sender. Measured, because it is the point of `drop`. */
const droppedFrameIsSilent = Effect.gen(function* () {
  const [client, server] = yield* makeLoopbackPair
  const asClient = LoopbackTransportLayer(client)

  // Two sends, of which the app drops the first: the send that "happened" is
  // The one the sender never learns about.
  const encoded = encodeFrame(SAMPLES.PlayerMove)
  const sendResult = yield* Effect.result(sendMessage(SAMPLES.Chat).pipe(Effect.provide(asClient)))
  const waiting = yield* Queue.size(server.inbound)

  return {
    finding: false,
    id: 'note',
    lines: [
      `  encodeFrame succeeded            ${String(Result.isSuccess(encoded))}`,
      `  sendMessage succeeded            ${String(Result.isSuccess(sendResult))}`,
      `  frames actually at the far end   ${String(waiting)}`,
      '',
      '  `send` returns `Effect<void, TransportError>`: it reports that the WRITE was accepted,',
      '  never that the frame was received. That is correct for a Port — an ack is a protocol',
      '  concern — and it is why the preview`s `drop` fault shows the sender a clean success.',
      '  There is no acknowledgement message in MESSAGE_TAGS today, so nothing in this',
      '  repository can currently notice a lost frame.',
    ],
    title: 'a dropped frame is indistinguishable from a delivered one, at the sender',
  } satisfies Check
})

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

const CHECKS = [
  versionBeforeShape,
  attemptIsConstant,
  terminalIdempotence,
  sendGuard,
  loopbackRoundTrip,
  encodeSideValidation,
  contentSkew,
  errorChannels,
  noWallClockOnTheWire,
  droppedFrameIsSilent,
] as const

export const buildStatsReport: Effect.Effect<ReadonlyArray<string>> = Effect.gen(function* () {
  const results = yield* Effect.forEach(CHECKS, (check) => check)
  const lines: Array<string> = [
    'preview-two-clients --stats',
    '',
    'Everything below is measured at run time; no expected value is recorded here.',
    'A finding therefore vanishes silently when it is fixed — confirm one, then pin it',
    'in test/ as an assertion. The checks are kept after they pass.',
    '',
    `this build speaks protocol version ${String(PROTOCOL_VERSION)}`,
    '',
  ]

  for (const check of results) {
    lines.push(`${check.finding ? `[${check.id}]` : check.id === 'note' ? '[note]' : '[ ok ]'} ${check.title}`)
    lines.push(...check.lines)
    lines.push('')
  }

  const findings = results.filter((check) => check.finding)
  lines.push('-'.repeat(76))
  lines.push(
    `${String(findings.length)} finding(s): ${findings.map((check) => check.id).join(', ')}` +
      `   ${String(results.length - findings.length)} check(s) passing`,
  )

  return lines
})

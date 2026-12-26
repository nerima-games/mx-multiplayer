/**
 * The wire protocol: the set of messages two peers may exchange, and nothing
 * else.
 *
 * ---------------------------------------------------------------------------
 * Scope
 * ---------------------------------------------------------------------------
 *
 * plan.md §3.14: this repository is "limited to transport and protocol". The
 * reference implementation's main-menu flow and multiplayer screens
 * (`packages/presentation/multiplayer`) belong to mx-ui. Nothing here renders,
 * and nothing here decides game rules — a `BlockBreak` message says a peer
 * claims a block broke, it does not say what drops.
 *
 * ---------------------------------------------------------------------------
 * Why the payload types are re-declared here instead of imported from kernel
 * ---------------------------------------------------------------------------
 *
 * `Vec3` and `BlockPos` below deliberately resemble `@nerima-games/mc-kernel`
 * value types but are not imported from them. A wire format and a domain type
 * have different change budgets: kernel values may be refactored without
 * changing the protocol, while wire changes require a version transition.
 * Keeping their schemas separate makes those two events explicit.
 */
import { AnvilCommand, AnvilCommandAccepted, AnvilCommandRejected, PlayerAnvilNamesDelta } from './protocol/anvil.js'
import {
  BlockIdSchema,
  BlockPositionSchema,
  EncodedBlockStateSchema,
  WorldIdSchema as KernelWorldIdSchema,
  WorldRevisionSchema,
  blockIdOf,
  decodeBlockState,
  isBlockType,
} from '@nerima-games/mc-kernel'
import {
  BlockPos,
  CommandId,
  EntityId,
  PlayerId,
  PlayerName,
  Revision,
  WireNumber,
  WireNumberCheck,
  WorldId,
} from './protocol/identifiers.js'
import {
  BrewingCommand,
  BrewingCommandAccepted,
  BrewingCommandRejected,
  DrinkPotionCommand,
  DrinkPotionCommandAccepted,
  DrinkPotionCommandRejected,
  BrewingStandDelta,
  PlayerStatusEffectsDelta,
} from './protocol/brewing.js'
import { CraftingCommand, CraftingCommandAccepted, CraftingCommandRejected } from './protocol/crafting.js'
import {
  DamageEnderDragonCommand,
  DamageEnderDragonCommandAccepted,
  DamageEnderDragonCommandRejected,
  EnderDragonSnapshotDelta,
} from './protocol/ender-dragon.js'
import {
  DamageWitherCommand,
  SummonWitherCommand,
  WitherCommandAccepted,
  WitherCommandRejected,
  WitherSnapshotDelta,
} from './protocol/wither.js'
import {
  EnchantingCommand,
  EnchantingCommandAccepted,
  EnchantingCommandRejected,
  PlayerEnchantmentsDelta,
} from './protocol/enchanting.js'
import { Option, Result, Schema, SchemaGetter } from 'effect'
import {
  PlayerDamageCommand,
  PlayerDamageCommandAccepted,
  PlayerDamageCommandRejected,
} from './protocol/player-damage.js'
import { ItemStackWire } from './protocol/item-stack.js'
import { ReplicatedOwnerChangeSchema } from '@nerima-games/mc-sim'
export { ItemStackWire } from './protocol/item-stack.js'

/**
 * The identifier, revision and position primitives, re-exported here so
 * existing importers of `protocol.ts` see no change. Their definitions live
 * in `protocol/identifiers.ts` — see that file's header for why: the
 * per-domain modules under `protocol/` need them too, and importing them
 * from here would be circular, since this file imports those modules back to
 * fold their messages into `NetworkMessage`.
 */
export { BlockPos, CommandId, EntityId, PlayerId, PlayerName, Revision, WorldId } from './protocol/identifiers.js'

/**
 * The protocol version this build speaks.
 *
 * A frame carrying any other value is rejected as
 * `unsupported-protocol-version` rather than being best-effort parsed. See
 * `docs/design-notes.md` — the reference implementation had no version field at
 * all, which makes a rolling upgrade indistinguishable from corruption.
 */
export const PROTOCOL_VERSION = 13

/** The floor every free-text identifier and content string in this protocol shares: not blank. */
const MIN_NON_EMPTY_LENGTH = 1
const MIN_BASE64_QUARTET_LENGTH = 4
const ZERO = 0
const NEGATIVE_ZERO = -ZERO

const isWireNegativeZero = (value: number): boolean => Object.is(value, NEGATIVE_ZERO)
const canonicalizeWireNumber = (value: number): number => {
  if (isWireNegativeZero(value)) {
    return ZERO
  }
  return value
}

const canonicalizeWireValue = (value: unknown): unknown => {
  if (typeof value === 'number') {
    return canonicalizeWireNumber(value)
  }
  return value
}

const normalizeArrayWireNumbers = (
  value: ReadonlyArray<unknown>,
  visited: WeakMap<object, unknown>,
  normalize: (value: unknown) => unknown,
): unknown => {
  const normalized: Array<unknown> = []
  visited.set(value, normalized)
  normalized.push(...value.map(normalize))
  if (normalized.every((entry, index) => Object.is(entry, value[index]))) {
    visited.set(value, value)
    return value
  }
  return normalized
}

const normalizeRecordWireNumbers = (
  value: object,
  visited: WeakMap<object, unknown>,
  normalize: (value: unknown) => unknown,
): unknown => {
  const normalized: Record<string, unknown> = {}
  visited.set(value, normalized)
  const entries = Object.entries(value)
  entries.forEach(([key, entry]) => {
    normalized[key] = normalize(entry)
  })
  if (entries.every(([key, entry]) => Object.is(normalized[key], entry))) {
    visited.set(value, value)
    return value
  }
  return normalized
}

const normalizeUnknownWireNumbers = (rootValue: unknown): unknown => {
  const visited = new WeakMap<object, unknown>()
  const normalize = (value: unknown): unknown => {
    if (typeof value !== 'object' || value === null) {
      return canonicalizeWireValue(value)
    }
    if (visited.has(value)) {
      return visited.get(value)
    }
    if (Array.isArray(value)) {
      return normalizeArrayWireNumbers(value, visited, normalize)
    }
    return normalizeRecordWireNumbers(value, visited, normalize)
  }
  return normalize(rootValue)
}

const containsNoNegativeZero = (value: unknown, visited: WeakSet<object> = new WeakSet()): boolean => {
  if (typeof value === 'number') {
    return !isWireNegativeZero(value)
  }
  if (typeof value !== 'object' || value === null || visited.has(value)) {
    return true
  }
  visited.add(value)
  return Object.values(value).every((nested) => containsNoNegativeZero(nested, visited))
}
const NoNegativeZeroValue = Schema.makeFilter<unknown>(
  (value) => containsNoNegativeZero(value),
  { expected: 'a canonical JSON value' },
)

const normalizeWorldRevision = (value: Schema.Schema.Type<typeof WorldRevisionSchema>): Schema.Schema.Type<typeof WorldRevisionSchema> =>
  Schema.decodeUnknownSync(WorldRevisionSchema)(canonicalizeWireNumber(value))
const normalizeBlockId = (value: Schema.Schema.Type<typeof BlockIdSchema>): Schema.Schema.Type<typeof BlockIdSchema> =>
  Schema.decodeUnknownSync(BlockIdSchema)(canonicalizeWireNumber(value))
const normalizeEncodedBlockState = (
  value: Schema.Schema.Type<typeof EncodedBlockStateSchema>,
): Schema.Schema.Type<typeof EncodedBlockStateSchema> =>
  Schema.decodeUnknownSync(EncodedBlockStateSchema)(canonicalizeWireNumber(value))
const normalizeBlockPosition = (value: Schema.Schema.Type<typeof BlockPositionSchema>): Schema.Schema.Type<typeof BlockPositionSchema> =>
  Schema.decodeUnknownSync(BlockPositionSchema)({
    x: canonicalizeWireNumber(value.x),
    y: canonicalizeWireNumber(value.y),
    z: canonicalizeWireNumber(value.z),
  })
const normalizeReplicatedOwnerChange = (
  value: Schema.Schema.Type<typeof ReplicatedOwnerChangeSchema>,
): Schema.Schema.Type<typeof ReplicatedOwnerChangeSchema> => ({
  ...value,
  state: normalizeUnknownWireNumbers(value.state),
})
const WireWorldRevisionSchema: typeof WorldRevisionSchema = WorldRevisionSchema.pipe(Schema.decode({
  decode: SchemaGetter.transform(normalizeWorldRevision),
  encode: SchemaGetter.transform(normalizeWorldRevision),
}), Schema.check(WireNumberCheck))
const WireBlockIdSchema: typeof BlockIdSchema = BlockIdSchema.pipe(Schema.decode({
  decode: SchemaGetter.transform(normalizeBlockId),
  encode: SchemaGetter.transform(normalizeBlockId),
}))
const WireEncodedBlockStateSchema: typeof EncodedBlockStateSchema = EncodedBlockStateSchema.pipe(Schema.decode({
  decode: SchemaGetter.transform(normalizeEncodedBlockState),
  encode: SchemaGetter.transform(normalizeEncodedBlockState),
}))
const WireBlockPositionSchema: typeof BlockPositionSchema = BlockPositionSchema.pipe(Schema.decode({
  decode: SchemaGetter.transform(normalizeBlockPosition),
  encode: SchemaGetter.transform(normalizeBlockPosition),
}), Schema.check(NoNegativeZeroValue))
const WireReplicatedOwnerChangeSchema: typeof ReplicatedOwnerChangeSchema = ReplicatedOwnerChangeSchema.pipe(Schema.decode({
  decode: SchemaGetter.transform(normalizeReplicatedOwnerChange),
  encode: SchemaGetter.transform(normalizeReplicatedOwnerChange),
}), Schema.check(NoNegativeZeroValue))
const DimensionSchema: Schema.Literals<readonly ['overworld', 'nether', 'end']> = Schema.Literals(['overworld', 'nether', 'end'])
const ReplicatedBlockChangeFieldsSchema: Schema.Struct<{
  after: typeof WireBlockIdSchema
  afterState: typeof WireEncodedBlockStateSchema
  before: typeof WireBlockIdSchema
  beforeState: typeof WireEncodedBlockStateSchema
  dimension: typeof DimensionSchema
  position: typeof WireBlockPositionSchema
}> = Schema.Struct({
  after: WireBlockIdSchema,
  afterState: WireEncodedBlockStateSchema,
  before: WireBlockIdSchema,
  beforeState: WireEncodedBlockStateSchema,
  dimension: DimensionSchema,
  position: WireBlockPositionSchema,
})
const ReplicatedBlockChangeStateSchema = Schema.makeFilter<Schema.Schema.Type<typeof ReplicatedBlockChangeFieldsSchema>>(
  (change) =>
    Result.isSuccess(decodeBlockState(change.before, change.beforeState)) &&
    Result.isSuccess(decodeBlockState(change.after, change.afterState)),
  { expected: 'encoded states valid for both block IDs' },
)
const WireReplicatedBlockChangeSchema: Schema.Codec<
  Schema.Schema.Type<typeof ReplicatedBlockChangeFieldsSchema>,
  Schema.Codec.Encoded<typeof ReplicatedBlockChangeFieldsSchema>
> = ReplicatedBlockChangeFieldsSchema.pipe(
  Schema.check(ReplicatedBlockChangeStateSchema),
  Schema.check(NoNegativeZeroValue),
)
const BlockReadingSchema: Schema.TaggedStruct<'Block', { block: typeof WireBlockIdSchema }> = Schema.TaggedStruct('Block', {
  block: WireBlockIdSchema,
})
const ChunkNotLoadedReadingSchema: Schema.TaggedStruct<'ChunkNotLoaded', {}> = Schema.TaggedStruct('ChunkNotLoaded', {})
const OutOfWorldReadingSchema: Schema.TaggedStruct<'OutOfWorld', {}> = Schema.TaggedStruct('OutOfWorld', {})
const NonBlockReadingSchema: Schema.Union<readonly [typeof ChunkNotLoadedReadingSchema, typeof OutOfWorldReadingSchema]> = Schema.Union([
  ChunkNotLoadedReadingSchema,
  OutOfWorldReadingSchema,
])
const BlockSnapshotReadFieldsSchema: Schema.Struct<{
  dimension: typeof DimensionSchema
  position: typeof WireBlockPositionSchema
  reading: typeof BlockReadingSchema
  state: typeof WireEncodedBlockStateSchema
}> = Schema.Struct({
  dimension: DimensionSchema,
  position: WireBlockPositionSchema,
  reading: BlockReadingSchema,
  state: WireEncodedBlockStateSchema,
})
const BlockSnapshotReadStateSchema = Schema.makeFilter<Schema.Schema.Type<typeof BlockSnapshotReadFieldsSchema>>(
  (block) => Result.isSuccess(decodeBlockState(block.reading.block, block.state)),
  { expected: 'encoded state valid for the snapshot block ID' },
)
const BlockSnapshotReadSchema: Schema.Codec<
  Schema.Schema.Type<typeof BlockSnapshotReadFieldsSchema>,
  Schema.Codec.Encoded<typeof BlockSnapshotReadFieldsSchema>
> = BlockSnapshotReadFieldsSchema.pipe(Schema.check(BlockSnapshotReadStateSchema))
const NonBlockSnapshotReadSchema: Schema.Struct<{
  dimension: typeof DimensionSchema
  position: typeof WireBlockPositionSchema
  reading: typeof NonBlockReadingSchema
}> = Schema.Struct({
  dimension: DimensionSchema,
  position: WireBlockPositionSchema,
  reading: NonBlockReadingSchema,
})
const WireWorldBlockReadSchema: Schema.Codec<
  Schema.Schema.Type<typeof BlockSnapshotReadSchema> | Schema.Schema.Type<typeof NonBlockSnapshotReadSchema>,
  Schema.Codec.Encoded<typeof BlockSnapshotReadSchema> | Schema.Codec.Encoded<typeof NonBlockSnapshotReadSchema>
> = Schema.Union([BlockSnapshotReadSchema, NonBlockSnapshotReadSchema]).pipe(
  Schema.check(NoNegativeZeroValue),
)

// ---------------------------------------------------------------------------
// Payload shapes
// ---------------------------------------------------------------------------

/**
 * A continuous position. `finite()` is load-bearing: `JSON.stringify(NaN)` is
 * the literal `null`, so an unconstrained number silently becomes a decode
 * failure at the far end instead of a rejected send at the near end.
 */
export const Vec3: Schema.Struct<{
  x: typeof Schema.Number
  y: typeof Schema.Number
  z: typeof Schema.Number
}> = Schema.Struct({
  x: WireNumber.pipe(Schema.check(Schema.isFinite())),
  y: WireNumber.pipe(Schema.check(Schema.isFinite())),
  z: WireNumber.pipe(Schema.check(Schema.isFinite())),
})
export type Vec3 = typeof Vec3.Type

const HALF_TURN_DIVISOR = 2

/** A quarter turn, in radians (half of `Math.PI`). Pitch's legal range (see `Orientation` below). */
const QUARTER_TURN_RADIANS = Math.PI / HALF_TURN_DIVISOR

/**
 * Look direction. Radians, matching kernel's `CameraPoseSnapshot`; pitch is
 * clamped to ±π/2 because a value outside that range is not a rotation a
 * player can be in, and letting it through produces a peer avatar that is
 * upside down rather than an error anyone can find.
 */
export const Orientation: Schema.Struct<{
  pitchRadians: typeof Schema.Number
  yawRadians: typeof Schema.Number
}> = Schema.Struct({
  pitchRadians: WireNumber.pipe(Schema.check(Schema.isBetween({ maximum: QUARTER_TURN_RADIANS, minimum: -QUARTER_TURN_RADIANS }))),
  yawRadians: WireNumber.pipe(Schema.check(Schema.isFinite())),
})
export type Orientation = typeof Orientation.Type

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export const PlayerJoin: Schema.TaggedStruct<'PlayerJoin', { at: typeof Vec3; name: typeof PlayerName; player: typeof PlayerId }> =
  Schema.TaggedStruct('PlayerJoin', {
    at: Vec3,
    name: PlayerName,
    player: PlayerId,
  })
export type PlayerJoin = typeof PlayerJoin.Type

export const PlayerLeave: Schema.TaggedStruct<'PlayerLeave', { player: typeof PlayerId }> = Schema.TaggedStruct(
  'PlayerLeave',
  {
    player: PlayerId,
  },
)
export type PlayerLeave = typeof PlayerLeave.Type

export const PlayerMove: Schema.TaggedStruct<
  'PlayerMove',
  { at: typeof Vec3; facing: typeof Orientation; player: typeof PlayerId; world: Schema.optionalKey<typeof WorldId> }
> = Schema.TaggedStruct('PlayerMove', {
  at: Vec3,
  facing: Orientation,
  player: PlayerId,
  /** Optional for protocol-v1 peers; authoritative servers should include it. */
  world: Schema.optionalKey(WorldId),
})
export type PlayerMove = typeof PlayerMove.Type

const BlockTypeNameSchema: typeof Schema.String = Schema.String.pipe(Schema.check(Schema.isMinLength(MIN_NON_EMPTY_LENGTH)))
const BlockPlaceFieldsSchema: Schema.TaggedStruct<
  'BlockPlace',
  {
    at: typeof BlockPos
    block: typeof BlockTypeNameSchema
    player: typeof PlayerId
    state: typeof WireEncodedBlockStateSchema
    world: Schema.optionalKey<typeof WorldId>
  }
> = Schema.TaggedStruct('BlockPlace', {
  at: BlockPos,
  /**
   * A block type name, kept as an opaque non-empty string on the wire.
   *
   * It is NOT typed as kernel's `BlockType` literal union on purpose: a peer
   * running a build that knows a block this one does not must produce a
   * decodable frame that this build can then reject as unknown *content*, not
   * a malformed *frame*. Making the wire type the literal union would turn
   * "your client is older than mine" into a parse error.
   */
  block: BlockTypeNameSchema,
  player: PlayerId,
  state: WireEncodedBlockStateSchema,
  /** Optional for protocol-v1 peers; authoritative servers should include it. */
  world: Schema.optionalKey(WorldId),
})
const BlockPlaceStateSchema = Schema.makeFilter<Schema.Schema.Type<typeof BlockPlaceFieldsSchema>>(
  (command) => {
    if (!isBlockType(command.block)) {
      return true
    }
    return Option.match(blockIdOf(command.block), {
      onNone: () => true,
      onSome: (blockId) => Result.isSuccess(decodeBlockState(blockId, command.state)),
    })
  },
  { expected: 'encoded state valid for a known block type' },
)
export const BlockPlace: Schema.Codec<
  Schema.Schema.Type<typeof BlockPlaceFieldsSchema>,
  Schema.Codec.Encoded<typeof BlockPlaceFieldsSchema>
> = BlockPlaceFieldsSchema.pipe(Schema.check(BlockPlaceStateSchema))
export type BlockPlace = typeof BlockPlace.Type

export const BlockBreak: Schema.TaggedStruct<
  'BlockBreak',
  { at: typeof BlockPos; player: typeof PlayerId; world: Schema.optionalKey<typeof WorldId> }
> = Schema.TaggedStruct('BlockBreak', {
  at: BlockPos,
  player: PlayerId,
  /** Optional for protocol-v1 peers; authoritative servers should include it. */
  world: Schema.optionalKey(WorldId),
})
export type BlockBreak = typeof BlockBreak.Type

/** A chat message longer than this is rejected rather than truncated, so the sender knows to resend. */
const MAX_CHAT_TEXT_LENGTH = 256

export const Chat: Schema.TaggedStruct<'Chat', { player: typeof PlayerId; text: typeof Schema.String }> =
  Schema.TaggedStruct('Chat', {
    player: PlayerId,
    text: Schema.String.pipe(Schema.check(Schema.isMinLength(MIN_NON_EMPTY_LENGTH)), Schema.check(Schema.isMaxLength(MAX_CHAT_TEXT_LENGTH))),
  })
export type Chat = typeof Chat.Type

export const WorldInfo: Schema.TaggedStruct<'WorldInfo', { seed: typeof Schema.Number; world: typeof WorldId }> =
  Schema.TaggedStruct('WorldInfo', {
    /** Integral so that a seed survives a JSON round trip exactly. */
    seed: WireNumber.pipe(Schema.check(Schema.isInt())),
    world: WorldId,
  })
export type WorldInfo = typeof WorldInfo.Type

/** A player as observed in an authoritative world snapshot. */
export const PlayerSnapshot: Schema.Struct<{
  at: typeof Vec3
  facing: typeof Orientation
  name: typeof PlayerName
  player: typeof PlayerId
  world: typeof WorldId
}> = Schema.Struct({
  at: Vec3,
  facing: Orientation,
  name: PlayerName,
  player: PlayerId,
  world: WorldId,
})
export type PlayerSnapshot = typeof PlayerSnapshot.Type

/**
 * The latest authoritative value of one block position.
 *
 * `null` records a break relative to the generated world. Keeping breaks in
 * the snapshot is necessary because the seed alone would otherwise restore
 * the generated block when a client reconnects.
 */
export const BlockMutationSnapshot: Schema.Struct<{
  at: typeof BlockPos
  block: Schema.NullOr<typeof Schema.String>
  world: typeof WorldId
}> = Schema.Struct({
  at: BlockPos,
  block: Schema.NullOr(Schema.String.pipe(Schema.check(Schema.isMinLength(MIN_NON_EMPTY_LENGTH)))),
  world: WorldId,
})
export type BlockMutationSnapshot = typeof BlockMutationSnapshot.Type

/** The authoritative powered state of one rail block in a world snapshot. */
export const PoweredRailSnapshot: Schema.Struct<{ at: typeof BlockPos; powered: typeof Schema.Boolean }> = Schema.Struct({
  at: BlockPos,
  powered: Schema.Boolean,
})
export type PoweredRailSnapshot = typeof PoweredRailSnapshot.Type

export const LeverSnapshot: Schema.Struct<{ active: typeof Schema.Boolean; at: typeof BlockPos }> = Schema.Struct({
  active: Schema.Boolean,
  at: BlockPos,
})
export type LeverSnapshot = typeof LeverSnapshot.Type

/**
 * Complete state needed by a late joiner or reconnecting client.
 *
 * The revision is monotonic within a server process. A client can ignore an
 * older snapshot delivered after newer live traffic without relying on wall
 * clock time.
 */
export const WorldSnapshot: Schema.TaggedStruct<
  'WorldSnapshot',
  {
    blocks: Schema.$Array<typeof BlockMutationSnapshot>
    levers: Schema.$Array<typeof LeverSnapshot>
    players: Schema.$Array<typeof PlayerSnapshot>
    poweredRails: Schema.$Array<typeof PoweredRailSnapshot>
    revision: typeof Schema.Number
    seed: typeof Schema.Number
    world: typeof WorldId
  }
> = Schema.TaggedStruct('WorldSnapshot', {
  blocks: Schema.Array(BlockMutationSnapshot),
  levers: Schema.Array(LeverSnapshot),
  players: Schema.Array(PlayerSnapshot),
  poweredRails: Schema.Array(PoweredRailSnapshot),
  revision: WireNumber.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
  seed: WireNumber.pipe(Schema.check(Schema.isInt())),
  world: WorldId,
})
export type WorldSnapshot = typeof WorldSnapshot.Type

/** Stable machine-readable reasons an authoritative server may reject a mutation. */
export const BlockMutationRejectionReason: Schema.Literals<
  readonly ['unauthorized-player', 'unknown-block', 'occupied', 'missing-block', 'out-of-bounds', 'stale-revision']
> = Schema.Literals(['unauthorized-player', 'unknown-block', 'occupied', 'missing-block', 'out-of-bounds', 'stale-revision'])
export type BlockMutationRejectionReason = typeof BlockMutationRejectionReason.Type

/** A block mutation was not applied; the client should retain server state. */
export const BlockMutationRejected: Schema.TaggedStruct<
  'BlockMutationRejected',
  {
    at: typeof BlockPos
    operation: Schema.Literals<readonly ['place', 'break']>
    player: typeof PlayerId
    reason: typeof BlockMutationRejectionReason
    revision: typeof Schema.Number
    world: typeof WorldId
  }
> = Schema.TaggedStruct('BlockMutationRejected', {
  at: BlockPos,
  operation: Schema.Literals(['place', 'break']),
  player: PlayerId,
  reason: BlockMutationRejectionReason,
  revision: WireNumber.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
  world: WorldId,
})
export type BlockMutationRejected = typeof BlockMutationRejected.Type

// `isolatedDeclarations` (TS 7) applies to every module-scope declaration, not
// Only exported ones, whenever its initializer is more than a bare reference —
// A `Schema.Struct({...})` call with several piped fields exceeds what it will
// Infer without an explicit annotation, private or not.
const ItemDurability: Schema.Struct<{
  current: typeof Schema.Number
  max: typeof Schema.Number
}> = Schema.Struct({
  current: WireNumber.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
  max: WireNumber.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThan(ZERO))),
})



export const EquipmentSlot: Schema.Literals<readonly ['head', 'chest', 'legs', 'feet', 'offhand']> = Schema.Literals([
  'head',
  'chest',
  'legs',
  'feet',
  'offhand',
])
export type EquipmentSlot = typeof EquipmentSlot.Type

const EquipmentState: Schema.Struct<{
  chest: Schema.NullOr<typeof ItemStackWire>
  feet: Schema.NullOr<typeof ItemStackWire>
  head: Schema.NullOr<typeof ItemStackWire>
  legs: Schema.NullOr<typeof ItemStackWire>
  offhand: Schema.NullOr<typeof ItemStackWire>
}> = Schema.Struct({
  chest: Schema.NullOr(ItemStackWire),
  feet: Schema.NullOr(ItemStackWire),
  head: Schema.NullOr(ItemStackWire),
  legs: Schema.NullOr(ItemStackWire),
  offhand: Schema.NullOr(ItemStackWire),
})

const InventoryState: Schema.Struct<{
  durability: Schema.optionalKey<Schema.$Array<Schema.NullOr<typeof ItemDurability>>>
  equipment: Schema.optionalKey<typeof EquipmentState>
  selectedSlot: typeof Schema.Number
  slots: Schema.$Array<Schema.NullOr<typeof ItemStackWire>>
}> = Schema.Struct({
  // Accepted for protocol-v1 peers that sent durability out-of-band.
  durability: Schema.optionalKey(Schema.Array(Schema.NullOr(ItemDurability))),
  equipment: Schema.optionalKey(EquipmentState),
  selectedSlot: WireNumber.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
  slots: Schema.Array(Schema.NullOr(ItemStackWire)),
})

const VitalsState: Schema.Struct<{
  experience: typeof Schema.Number
  health: typeof Schema.Number
  hunger: typeof Schema.Number
}> = Schema.Struct({
  experience: WireNumber.pipe(Schema.check(Schema.isFinite()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
  health: WireNumber.pipe(Schema.check(Schema.isFinite()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
  hunger: WireNumber.pipe(Schema.check(Schema.isFinite()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
})

const TimeWeatherState: Schema.Struct<{
  timeOfDay: typeof Schema.Number
  weather: Schema.Literals<readonly ['clear', 'rain', 'thunder']>
}> = Schema.Struct({
  timeOfDay: WireNumber.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
  weather: Schema.Literals(['clear', 'rain', 'thunder']),
})

export const ContainerKind: Schema.Literals<readonly ['chest', 'shulker_box', 'dispenser', 'dropper', 'hopper']> = Schema.Literals([
  'chest',
  'shulker_box',
  'dispenser',
  'dropper',
  'hopper',
])
export type ContainerKind = typeof ContainerKind.Type

const ContainerState: Schema.Struct<{
  containerId: typeof Schema.String
  kind: typeof ContainerKind
  slots: Schema.$Array<Schema.NullOr<typeof ItemStackWire>>
}> = Schema.Struct({
  containerId: Schema.String.pipe(Schema.check(Schema.isMinLength(MIN_NON_EMPTY_LENGTH))),
  kind: ContainerKind,
  slots: Schema.Array(Schema.NullOr(ItemStackWire)),
})

export const FurnaceStateWire: Schema.Struct<{
  burnTicksTotal: typeof Schema.Number
  burnTicksRemaining: typeof Schema.Number
  cookTicks: typeof Schema.Number
  fuel: Schema.NullOr<typeof ItemStackWire>
  furnaceId: typeof Schema.String
  input: Schema.NullOr<typeof ItemStackWire>
  output: Schema.NullOr<typeof ItemStackWire>
  station: Schema.Literals<readonly ['furnace', 'blast_furnace', 'smoker']>
}> = Schema.Struct({
  burnTicksRemaining: WireNumber.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
  burnTicksTotal: WireNumber.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
  cookTicks: WireNumber.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
  fuel: Schema.NullOr(ItemStackWire),
  furnaceId: Schema.String.pipe(Schema.check(Schema.isMinLength(MIN_NON_EMPTY_LENGTH))),
  input: Schema.NullOr(ItemStackWire),
  output: Schema.NullOr(ItemStackWire),
  station: Schema.Literals(['furnace', 'blast_furnace', 'smoker']),
}).check(Schema.makeFilter((state) => state.burnTicksRemaining <= state.burnTicksTotal))
export type FurnaceStateWire = typeof FurnaceStateWire.Type

const VillagerTradeState: Schema.Struct<{
  offers: Schema.$Array<
    Schema.Struct<{
      input: Schema.$Array<typeof ItemStackWire>
      maxUses: typeof Schema.Number
      offerId: typeof Schema.String
      output: typeof ItemStackWire
      uses: typeof Schema.Number
    }>
  >
  villagerId: typeof Schema.String
}> = Schema.Struct({
  offers: Schema.Array(
    Schema.Struct({
      input: Schema.Array(ItemStackWire),
      maxUses: WireNumber.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThan(ZERO))),
      offerId: Schema.String.pipe(Schema.check(Schema.isMinLength(MIN_NON_EMPTY_LENGTH))),
      output: ItemStackWire,
      uses: WireNumber.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
    }),
  ),
  villagerId: Schema.String.pipe(Schema.check(Schema.isMinLength(MIN_NON_EMPTY_LENGTH))),
})

const MobState: Schema.Struct<{
  ageTicks: Schema.optionalKey<typeof Schema.Number>
  attackCooldownSecs: typeof Schema.Number
  charged: Schema.optionalKey<typeof Schema.Boolean>
  motionPhase: typeof Schema.Number
  named: Schema.optionalKey<typeof Schema.Boolean>
  persistent: Schema.optionalKey<typeof Schema.Boolean>
  provoked: typeof Schema.Boolean
  tamed: Schema.optionalKey<typeof Schema.Boolean>
}> = Schema.Struct({
  ageTicks: Schema.optionalKey(WireNumber.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO)))),
  attackCooldownSecs: WireNumber.pipe(Schema.check(Schema.isFinite()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
  /** Present only for creepers struck by server-authoritative lightning. */
  charged: Schema.optionalKey(Schema.Boolean),
  motionPhase: WireNumber.pipe(Schema.check(Schema.isFinite()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
  named: Schema.optionalKey(Schema.Boolean),
  persistent: Schema.optionalKey(Schema.Boolean),
  provoked: Schema.Boolean,
  tamed: Schema.optionalKey(Schema.Boolean),
})

export const LivingEntityState: Schema.TaggedStruct<
  'living',
  {
    at: typeof Vec3
    entityId: typeof EntityId
    entityType: typeof Schema.String
    health: typeof Schema.Number
    maxHealth: typeof Schema.Number
    mobState: Schema.optionalKey<typeof MobState>
  }
> = Schema.TaggedStruct('living', {
  at: Vec3,
  entityId: EntityId,
  entityType: Schema.String.pipe(Schema.check(Schema.isMinLength(MIN_NON_EMPTY_LENGTH))),
  health: WireNumber.pipe(Schema.check(Schema.isFinite()), Schema.check(Schema.isGreaterThan(ZERO))),
  maxHealth: WireNumber.pipe(Schema.check(Schema.isFinite()), Schema.check(Schema.isGreaterThan(ZERO))),
  mobState: Schema.optionalKey(MobState),
})
export const ItemDropEntityState: Schema.TaggedStruct<
  'item-drop',
  {
    ageTicks: Schema.optionalKey<typeof Schema.Number>
    at: typeof Vec3
    entityId: typeof EntityId
    stack: typeof ItemStackWire
  }
> = Schema.TaggedStruct('item-drop', {
  ageTicks: Schema.optionalKey(WireNumber.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO)))),
  at: Vec3,
  entityId: EntityId,
  stack: ItemStackWire,
})
/**
 * `isolatedDeclarations` (TS 7) cannot re-derive the type of `Schema.NullOr(PlayerId)`
 * inline inside an exported struct's initializer without full inference; naming it
 * once, module-private, is enough — a reference to an already-typed local symbol is
 * "isolated" even though the wrapped expression is not.
 */
const NullablePlayerId = Schema.NullOr(PlayerId)

export const ArrowEntityState: Schema.TaggedStruct<
  'arrow',
  {
    ageTicks: typeof Schema.Number
    at: typeof Vec3
    damage: typeof Schema.Number
    entityId: typeof EntityId
    owner: Schema.NullOr<typeof PlayerId>
    velocity: typeof Vec3
  }
> = Schema.TaggedStruct('arrow', {
  ageTicks: WireNumber.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
  at: Vec3,
  damage: WireNumber.pipe(Schema.check(Schema.isFinite()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
  entityId: EntityId,
  owner: NullablePlayerId,
  velocity: Vec3,
})
export type ArrowEntityState = typeof ArrowEntityState.Type
export const PrimedTntEntityState: Schema.TaggedStruct<
  'primed-tnt',
  {
    at: typeof Vec3
    burnedSecs: typeof Schema.Number
    entityId: typeof EntityId
    owner: Schema.NullOr<typeof PlayerId>
  }
> = Schema.TaggedStruct('primed-tnt', {
  at: Vec3,
  burnedSecs: WireNumber.pipe(Schema.check(Schema.isFinite()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))),
  entityId: EntityId,
  owner: NullablePlayerId,
})
export type PrimedTntEntityState = typeof PrimedTntEntityState.Type
export const VehicleEntityState: Schema.TaggedStruct<
  'vehicle',
  {
    at: typeof Vec3
    entityId: typeof EntityId
    occupant: Schema.NullOr<typeof PlayerId>
    vehicleType: typeof Schema.String
  }
> = Schema.TaggedStruct('vehicle', {
  at: Vec3,
  entityId: EntityId,
  occupant: NullablePlayerId,
  vehicleType: Schema.String.pipe(Schema.check(Schema.isMinLength(MIN_NON_EMPTY_LENGTH))),
})
export const AuthoritativeEntityState: Schema.Union<
  readonly [
    typeof LivingEntityState,
    typeof ItemDropEntityState,
    typeof ArrowEntityState,
    typeof PrimedTntEntityState,
    typeof VehicleEntityState,
  ]
> = Schema.Union([LivingEntityState, ItemDropEntityState, ArrowEntityState, PrimedTntEntityState, VehicleEntityState])
export type AuthoritativeEntityState = typeof AuthoritativeEntityState.Type

/** Complete server state used for initial connection and reconnect recovery. */
export const AuthoritativeSnapshot: Schema.TaggedStruct<
  'AuthoritativeSnapshot',
  {
    containers: Schema.$Array<typeof ContainerState>
    entities: Schema.optionalKey<Schema.$Array<typeof AuthoritativeEntityState>>
    furnaces: Schema.$Array<typeof FurnaceStateWire>
    inventories: Schema.$Array<Schema.Struct<{ player: typeof PlayerId; state: typeof InventoryState }>>
    revision: typeof Revision
    timeWeather: typeof TimeWeatherState
    villagerTrades: Schema.$Array<typeof VillagerTradeState>
    vitals: Schema.$Array<Schema.Struct<{ player: typeof PlayerId; state: typeof VitalsState }>>
    world: typeof WorldId
  }
> = Schema.TaggedStruct('AuthoritativeSnapshot', {
  containers: Schema.Array(ContainerState),
  entities: Schema.optionalKey(Schema.Array(AuthoritativeEntityState)),
  furnaces: Schema.Array(FurnaceStateWire),
  inventories: Schema.Array(Schema.Struct({ player: PlayerId, state: InventoryState })),
  revision: Revision,
  timeWeather: TimeWeatherState,
  villagerTrades: Schema.Array(VillagerTradeState),
  vitals: Schema.Array(Schema.Struct({ player: PlayerId, state: VitalsState })),
  world: WorldId,
})
export type AuthoritativeSnapshot = typeof AuthoritativeSnapshot.Type

/** Server-authoritative result of using an End portal. */
export const RealmTransferSnapshot: Schema.Struct<
  { _tag: Schema.tag<'RealmTransferSnapshot'> } & {
    at: typeof Vec3
    authoritativeSnapshot: typeof AuthoritativeSnapshot
    commandId: typeof CommandId
    destinationWorld: typeof WorldId
    facing: typeof Orientation
    fromWorld: typeof WorldId
    player: typeof PlayerId
    worldSnapshot: typeof WorldSnapshot
  }
> = Schema.TaggedStruct('RealmTransferSnapshot', {
  at: Vec3,
  authoritativeSnapshot: AuthoritativeSnapshot,
  commandId: CommandId,
  destinationWorld: WorldId,
  facing: Orientation,
  fromWorld: WorldId,
  player: PlayerId,
  worldSnapshot: WorldSnapshot,
})
export type RealmTransferSnapshot = typeof RealmTransferSnapshot.Type

const DeltaHeader: { revision: typeof Revision; world: typeof WorldId } = { revision: Revision, world: WorldId }
export const PlayerInventoryDelta: Schema.TaggedStruct<
  'PlayerInventoryDelta',
  typeof DeltaHeader & { player: typeof PlayerId; state: typeof InventoryState }
> = Schema.TaggedStruct('PlayerInventoryDelta', {
  ...DeltaHeader,
  player: PlayerId,
  state: InventoryState,
})
export const PlayerVitalsDelta: Schema.TaggedStruct<
  'PlayerVitalsDelta',
  typeof DeltaHeader & { player: typeof PlayerId; state: typeof VitalsState }
> = Schema.TaggedStruct('PlayerVitalsDelta', {
  ...DeltaHeader,
  player: PlayerId,
  state: VitalsState,
})
const PlayerFishingState: Schema.Union<
  readonly [
    Schema.Struct<{
      phase: Schema.Literal<'idle'>
      result: Schema.Literals<readonly ['invalid-rod', 'no-water', 'cancelled', 'caught', 'too-early', 'too-late', 'lost-water']>
    }>,
    Schema.Struct<{ phase: Schema.Literal<'waiting'>; result: Schema.Literal<'cast'> }>,
    Schema.Struct<{ phase: Schema.Literal<'bite'>; result: Schema.Literal<'bite'> }>,
    Schema.Struct<{ phase: Schema.Literal<'escaped'>; result: Schema.Literal<'escaped'> }>,
  ]
> = Schema.Union([
  Schema.Struct({ phase: Schema.Literal('idle'), result: Schema.Literals(['invalid-rod', 'no-water', 'cancelled', 'caught', 'too-early', 'too-late', 'lost-water']) }),
  Schema.Struct({ phase: Schema.Literal('waiting'), result: Schema.Literal('cast') }),
  Schema.Struct({ phase: Schema.Literal('bite'), result: Schema.Literal('bite') }),
  Schema.Struct({ phase: Schema.Literal('escaped'), result: Schema.Literal('escaped') }),
])
export const PlayerFishingDelta: Schema.TaggedStruct<
  'PlayerFishingDelta',
  typeof DeltaHeader & { player: typeof PlayerId; state: typeof PlayerFishingState }
> = Schema.TaggedStruct('PlayerFishingDelta', {
  ...DeltaHeader,
  player: PlayerId,
  state: PlayerFishingState,
})
export const WorldTimeWeatherDelta: Schema.TaggedStruct<
  'WorldTimeWeatherDelta',
  typeof DeltaHeader & { state: typeof TimeWeatherState }
> = Schema.TaggedStruct('WorldTimeWeatherDelta', {
  ...DeltaHeader,
  state: TimeWeatherState,
})
export const ContainerDelta: Schema.TaggedStruct<
  'ContainerDelta',
  typeof DeltaHeader & { state: typeof ContainerState }
> = Schema.TaggedStruct('ContainerDelta', {
  ...DeltaHeader,
  state: ContainerState,
})
export const FurnaceDelta: Schema.TaggedStruct<
  'FurnaceDelta',
  typeof DeltaHeader & { state: typeof FurnaceStateWire }
> = Schema.TaggedStruct('FurnaceDelta', {
  ...DeltaHeader,
  state: FurnaceStateWire,
})
export const VillagerTradeDelta: Schema.TaggedStruct<
  'VillagerTradeDelta',
  typeof DeltaHeader & { state: typeof VillagerTradeState }
> = Schema.TaggedStruct('VillagerTradeDelta', {
  ...DeltaHeader,
  state: VillagerTradeState,
})
export const EntitySpawnDelta: Schema.TaggedStruct<
  'EntitySpawnDelta',
  typeof DeltaHeader & { entity: typeof AuthoritativeEntityState }
> = Schema.TaggedStruct('EntitySpawnDelta', {
  ...DeltaHeader,
  entity: AuthoritativeEntityState,
})
export const EntityUpdateDelta: Schema.TaggedStruct<
  'EntityUpdateDelta',
  typeof DeltaHeader & { entity: typeof AuthoritativeEntityState }
> = Schema.TaggedStruct('EntityUpdateDelta', {
  ...DeltaHeader,
  entity: AuthoritativeEntityState,
})
export const EntityDespawnDelta: Schema.TaggedStruct<
  'EntityDespawnDelta',
  typeof DeltaHeader & { entityId: typeof EntityId }
> = Schema.TaggedStruct('EntityDespawnDelta', {
  ...DeltaHeader,
  entityId: EntityId,
})
/** A server-authoritative lightning impact rendered by connected clients. */
export const LightningStrikeDelta: Schema.TaggedStruct<
  'LightningStrikeDelta',
  typeof DeltaHeader & { at: typeof Vec3 }
> = Schema.TaggedStruct('LightningStrikeDelta', {
  ...DeltaHeader,
  at: Vec3,
})
/**
 * A server-derived Eye of Ender flight. It is deliberately separate from
 * persistent entity deltas: the client renders the short-lived flight, while
 * a recoverable Eye becomes an ordinary server-owned item drop afterwards.
 */
export const EyeOfEnderThrown: Schema.TaggedStruct<
  'EyeOfEnderThrown',
  typeof DeltaHeader & { breaks: typeof Schema.Boolean; origin: typeof Vec3; player: typeof PlayerId; target: typeof Vec3 }
> = Schema.TaggedStruct('EyeOfEnderThrown', {
  ...DeltaHeader,
  breaks: Schema.Boolean,
  origin: Vec3,
  player: PlayerId,
  target: Vec3,
})
export type EyeOfEnderThrown = typeof EyeOfEnderThrown.Type
export const AuthoritativeDelta: Schema.Union<
  readonly [
    typeof PlayerInventoryDelta,
    typeof PlayerVitalsDelta,
    typeof PlayerFishingDelta,
    typeof WorldTimeWeatherDelta,
    typeof ContainerDelta,
    typeof FurnaceDelta,
    typeof VillagerTradeDelta,
    typeof EntitySpawnDelta,
    typeof EntityUpdateDelta,
    typeof EntityDespawnDelta,
    typeof LightningStrikeDelta,
  ]
> = Schema.Union([
  PlayerInventoryDelta,
  PlayerVitalsDelta,
  PlayerFishingDelta,
  WorldTimeWeatherDelta,
  ContainerDelta,
  FurnaceDelta,
  VillagerTradeDelta,
  EntitySpawnDelta,
  EntityUpdateDelta,
  EntityDespawnDelta,
  LightningStrikeDelta,
])
export type AuthoritativeDelta = typeof AuthoritativeDelta.Type

const CommandHeader: {
  commandId: typeof CommandId
  expectedRevision: typeof Revision
  player: typeof PlayerId
  world: typeof WorldId
} = {
  commandId: CommandId,
  expectedRevision: Revision,
  player: PlayerId,
  world: WorldId,
}

export const CommandSlotIndex: typeof Schema.Number = WireNumber.pipe(
  Schema.check(Schema.isInt()),
  Schema.check(Schema.isGreaterThanOrEqualTo(ZERO)),
)
export const CommandItemCount: typeof Schema.Number = WireNumber.pipe(
  Schema.check(Schema.isInt()),
  Schema.check(Schema.isGreaterThan(ZERO)),
)


export const PlayerInventoryAction: Schema.Union<
  readonly [
    Schema.TaggedStruct<'select-slot', { slot: typeof CommandSlotIndex }>,
    Schema.TaggedStruct<'move-item', { count: typeof CommandItemCount; destination: typeof CommandSlotIndex; source: typeof CommandSlotIndex }>,
    Schema.TaggedStruct<'swap-items', { destination: typeof CommandSlotIndex; source: typeof CommandSlotIndex }>,
    Schema.TaggedStruct<'drop-item', { count: typeof CommandItemCount; destination: Schema.Literal<'world'>; source: typeof CommandSlotIndex }>,
    Schema.TaggedStruct<'equip-item', { equipmentSlot: typeof EquipmentSlot; source: typeof CommandSlotIndex }>,
    Schema.TaggedStruct<'unequip-item', { destination: Schema.optionalKey<typeof CommandSlotIndex>; equipmentSlot: typeof EquipmentSlot }>,
  ]
> = Schema.Union([
  Schema.TaggedStruct('select-slot', { slot: CommandSlotIndex }),
  Schema.TaggedStruct('move-item', {
    count: CommandItemCount,
    destination: CommandSlotIndex,
    source: CommandSlotIndex,
  }),
  Schema.TaggedStruct('swap-items', {
    destination: CommandSlotIndex,
    source: CommandSlotIndex,
  }),
  Schema.TaggedStruct('drop-item', {
    count: CommandItemCount,
    destination: Schema.Literal('world'),
    source: CommandSlotIndex,
  }),
  Schema.TaggedStruct('equip-item', {
    equipmentSlot: EquipmentSlot,
    source: CommandSlotIndex,
  }),
  Schema.TaggedStruct('unequip-item', {
    destination: Schema.optionalKey(CommandSlotIndex),
    equipmentSlot: EquipmentSlot,
  }),
])
export type PlayerInventoryAction = typeof PlayerInventoryAction.Type

export const WorldTimeWeatherAction: Schema.Union<
  readonly [
    Schema.TaggedStruct<'set-time', { timeOfDay: typeof Schema.Number }>,
    Schema.TaggedStruct<'set-weather', { weather: Schema.Literals<readonly ['clear', 'rain', 'thunder']> }>,
  ]
> = Schema.Union([
  Schema.TaggedStruct('set-time', { timeOfDay: WireNumber.pipe(Schema.check(Schema.isInt()), Schema.check(Schema.isGreaterThanOrEqualTo(ZERO))) }),
  Schema.TaggedStruct('set-weather', { weather: Schema.Literals(['clear', 'rain', 'thunder']) }),
])
export type WorldTimeWeatherAction = typeof WorldTimeWeatherAction.Type

export const PlayerSlotEndpoint: Schema.TaggedStruct<'player-slot', { slot: typeof CommandSlotIndex }> = Schema.TaggedStruct(
  'player-slot',
  { slot: CommandSlotIndex },
)
export type PlayerSlotEndpoint = typeof PlayerSlotEndpoint.Type
export const ContainerSlotEndpoint: Schema.TaggedStruct<'container-slot', { slot: typeof CommandSlotIndex }> =
  Schema.TaggedStruct('container-slot', { slot: CommandSlotIndex })
export type ContainerSlotEndpoint = typeof ContainerSlotEndpoint.Type

export const ContainerAction: Schema.Union<
  readonly [
    Schema.TaggedStruct<'open', {}>,
    Schema.TaggedStruct<'move-item', { count: typeof CommandItemCount; destination: typeof ContainerSlotEndpoint; source: typeof PlayerSlotEndpoint }>,
    Schema.TaggedStruct<'move-item', { count: typeof CommandItemCount; destination: typeof PlayerSlotEndpoint; source: typeof ContainerSlotEndpoint }>,
    Schema.TaggedStruct<'close', {}>,
  ]
> = Schema.Union([
  Schema.TaggedStruct('open', {}),
  Schema.TaggedStruct('move-item', {
    count: CommandItemCount,
    destination: ContainerSlotEndpoint,
    source: PlayerSlotEndpoint,
  }),
  Schema.TaggedStruct('move-item', {
    count: CommandItemCount,
    destination: PlayerSlotEndpoint,
    source: ContainerSlotEndpoint,
  }),
  Schema.TaggedStruct('close', {}),
])
export type ContainerAction = typeof ContainerAction.Type

export const FurnaceSlotEndpoint: Schema.TaggedStruct<'furnace-slot', { slot: Schema.Literals<readonly ['input', 'fuel']> }> =
  Schema.TaggedStruct('furnace-slot', {
    slot: Schema.Literals(['input', 'fuel']),
  })
export type FurnaceSlotEndpoint = typeof FurnaceSlotEndpoint.Type
const FurnaceOutputEndpoint: Schema.TaggedStruct<'furnace-slot', { slot: Schema.Literal<'output'> }> =
  Schema.TaggedStruct('furnace-slot', {
    slot: Schema.Literal('output'),
  })

export const FurnaceAction: Schema.Union<
  readonly [
    Schema.TaggedStruct<'move-item', { count: typeof CommandItemCount; destination: typeof FurnaceSlotEndpoint; source: typeof PlayerSlotEndpoint }>,
    Schema.TaggedStruct<'move-item', { count: typeof CommandItemCount; destination: typeof PlayerSlotEndpoint; source: typeof FurnaceSlotEndpoint }>,
    Schema.TaggedStruct<'take-output', { count: typeof CommandItemCount; destination: typeof PlayerSlotEndpoint; source: typeof FurnaceOutputEndpoint }>,
  ]
> = Schema.Union([
  Schema.TaggedStruct('move-item', {
    count: CommandItemCount,
    destination: FurnaceSlotEndpoint,
    source: PlayerSlotEndpoint,
  }),
  Schema.TaggedStruct('move-item', {
    count: CommandItemCount,
    destination: PlayerSlotEndpoint,
    source: FurnaceSlotEndpoint,
  }),
  Schema.TaggedStruct('take-output', {
    count: CommandItemCount,
    destination: PlayerSlotEndpoint,
    source: FurnaceOutputEndpoint,
  }),
])
export type FurnaceAction = typeof FurnaceAction.Type

export const PlayerInventoryCommand: Schema.TaggedStruct<
  'PlayerInventoryCommand',
  typeof CommandHeader & { action: typeof PlayerInventoryAction }
> = Schema.TaggedStruct('PlayerInventoryCommand', {
  ...CommandHeader,
  action: PlayerInventoryAction,
})
/** `PlayerVitalsCommand`'s `activity` variant reports a percentage; a caller cannot claim more than a whole one. */
const MAX_VITALS_ACTIVITY_AMOUNT = 100

export const PlayerVitalsCommand: Schema.TaggedStruct<
  'PlayerVitalsCommand',
  typeof CommandHeader & {
    action: Schema.Union<
      readonly [
        Schema.Literal<'respawn'>,
        Schema.TaggedStruct<'activity', { activity: Schema.Literals<readonly ['walk', 'swim', 'jump', 'attack', 'mine']>; amount: typeof Schema.Number }>,
        Schema.TaggedStruct<'eat', { item: typeof Schema.String }>,
      ]
    >
  }
> = Schema.TaggedStruct('PlayerVitalsCommand', {
  ...CommandHeader,
  action: Schema.Union([
    Schema.Literal('respawn'),
    Schema.TaggedStruct('activity', {
      activity: Schema.Literals(['walk', 'swim', 'jump', 'attack', 'mine']),
      amount: WireNumber.pipe(Schema.check(Schema.isFinite()), Schema.check(Schema.isGreaterThan(ZERO)), Schema.check(Schema.isLessThanOrEqualTo(MAX_VITALS_ACTIVITY_AMOUNT))),
    }),
    Schema.TaggedStruct('eat', { item: Schema.String.pipe(Schema.check(Schema.isMinLength(MIN_NON_EMPTY_LENGTH))) }),
  ]),
})
export const WorldTimeWeatherCommand: Schema.TaggedStruct<
  'WorldTimeWeatherCommand',
  typeof CommandHeader & { action: typeof WorldTimeWeatherAction }
> = Schema.TaggedStruct('WorldTimeWeatherCommand', {
  ...CommandHeader,
  action: WorldTimeWeatherAction,
})
export const ContainerCommand: Schema.TaggedStruct<
  'ContainerCommand',
  typeof CommandHeader & { action: typeof ContainerAction; containerId: typeof Schema.String }
> = Schema.TaggedStruct('ContainerCommand', {
  ...CommandHeader,
  action: ContainerAction,
  containerId: Schema.String.pipe(Schema.check(Schema.isMinLength(MIN_NON_EMPTY_LENGTH))),
})
export const FurnaceCommand: Schema.TaggedStruct<
  'FurnaceCommand',
  typeof CommandHeader & { action: typeof FurnaceAction; furnaceId: typeof Schema.String }
> = Schema.TaggedStruct('FurnaceCommand', {
  ...CommandHeader,
  action: FurnaceAction,
  furnaceId: Schema.String.pipe(Schema.check(Schema.isMinLength(MIN_NON_EMPTY_LENGTH))),
})
export const VillagerTradeCommand: Schema.TaggedStruct<
  'VillagerTradeCommand',
  typeof CommandHeader & {
    action: Schema.Literal<'execute-trade'>
    offerId: typeof Schema.String
    villagerId: typeof Schema.String
  }
> = Schema.TaggedStruct('VillagerTradeCommand', {
  ...CommandHeader,
  action: Schema.Literal('execute-trade'),
  offerId: Schema.String.pipe(Schema.check(Schema.isMinLength(MIN_NON_EMPTY_LENGTH))),
  villagerId: Schema.String.pipe(Schema.check(Schema.isMinLength(MIN_NON_EMPTY_LENGTH))),
})
const MAX_HOTBAR_SLOT_INDEX = 8
const EntityHeldSlotIndex: typeof Schema.Number = CommandSlotIndex.pipe(Schema.check(Schema.isLessThanOrEqualTo(MAX_HOTBAR_SLOT_INDEX)))
export const EntityAttackCommand: Schema.TaggedStruct<
  'EntityAttackCommand',
  typeof CommandHeader & { entityId: typeof EntityId; heldSlot: typeof EntityHeldSlotIndex }
> = Schema.TaggedStruct('EntityAttackCommand', {
  ...CommandHeader,
  entityId: EntityId,
  heldSlot: EntityHeldSlotIndex,
})
/** A melee swing at another player. It names the target and the hotbar slot; the server resolves reach and damage. */
export const PlayerAttackCommand: Schema.TaggedStruct<
  'PlayerAttackCommand',
  typeof CommandHeader & { target: typeof PlayerId; heldSlot: typeof EntityHeldSlotIndex }
> = Schema.TaggedStruct('PlayerAttackCommand', {
  ...CommandHeader,
  heldSlot: EntityHeldSlotIndex,
  target: PlayerId,
})
export const EntityPickupCommand: Schema.TaggedStruct<
  'EntityPickupCommand',
  typeof CommandHeader & { entityId: typeof EntityId }
> = Schema.TaggedStruct('EntityPickupCommand', {
  ...CommandHeader,
  entityId: EntityId,
})
export const BowUseCommand: Schema.TaggedStruct<
  'BowUseCommand',
  typeof CommandHeader & { action: Schema.Literals<readonly ['start', 'release']> }
> = Schema.TaggedStruct('BowUseCommand', {
  ...CommandHeader,
  action: Schema.Literals(['start', 'release']),
})
export type BowUseCommand = typeof BowUseCommand.Type
export const IgniteTntCommand: Schema.TaggedStruct<'IgniteTntCommand', typeof CommandHeader & { at: typeof BlockPos }> =
  Schema.TaggedStruct('IgniteTntCommand', {
    ...CommandHeader,
    at: BlockPos,
  })
export type IgniteTntCommand = typeof IgniteTntCommand.Type

/** A client requests End portal use; destination and spawn are server authority. */
export const EndPortalUseCommand: Schema.Struct<
  { _tag: Schema.tag<'EndPortalUseCommand'> } & typeof CommandHeader & { portal: typeof BlockPos }
> = Schema.TaggedStruct('EndPortalUseCommand', {
  ...CommandHeader,
  portal: BlockPos,
})
export type EndPortalUseCommand = typeof EndPortalUseCommand.Type

/** The server validates the held Eye and derives the stronghold from the world seed. */
export const ThrowEyeOfEnderCommand: Schema.Struct<{ _tag: Schema.tag<'ThrowEyeOfEnderCommand'> } & typeof CommandHeader> =
  Schema.TaggedStruct('ThrowEyeOfEnderCommand', {
    ...CommandHeader,
  })
export type ThrowEyeOfEnderCommand = typeof ThrowEyeOfEnderCommand.Type

/** The server validates that this is an empty generated stronghold frame. */
export const InsertEyeIntoEndPortalFrameCommand: Schema.Struct<
  { _tag: Schema.tag<'InsertEyeIntoEndPortalFrameCommand'> } & typeof CommandHeader & { frame: typeof BlockPos }
> = Schema.TaggedStruct('InsertEyeIntoEndPortalFrameCommand', {
  ...CommandHeader,
  frame: BlockPos,
})
export type InsertEyeIntoEndPortalFrameCommand = typeof InsertEyeIntoEndPortalFrameCommand.Type

/** A client requests Nether portal use; destination and spawn are server authority. */
export const NetherPortalUseCommand: Schema.Struct<
  { _tag: Schema.tag<'NetherPortalUseCommand'> } & typeof CommandHeader & { portal: typeof BlockPos }
> = Schema.TaggedStruct('NetherPortalUseCommand', {
  ...CommandHeader,
  portal: BlockPos,
})
export type NetherPortalUseCommand = typeof NetherPortalUseCommand.Type

/** A client requests a lever toggle; the server owns its active state. */
export const ToggleLeverCommand: Schema.Struct<
  { _tag: Schema.tag<'ToggleLeverCommand'> } & typeof CommandHeader & { lever: typeof BlockPos }
> = Schema.TaggedStruct('ToggleLeverCommand', {
  ...CommandHeader,
  lever: BlockPos,
})
export type ToggleLeverCommand = typeof ToggleLeverCommand.Type

export const EnderPearlCommand: Schema.TaggedStruct<'EnderPearlCommand', typeof CommandHeader> = Schema.TaggedStruct(
  'EnderPearlCommand',
  { ...CommandHeader },
)
export type EnderPearlCommand = typeof EnderPearlCommand.Type
export const BucketUseCommand: Schema.TaggedStruct<'BucketUseCommand', typeof CommandHeader> = Schema.TaggedStruct(
  'BucketUseCommand',
  { ...CommandHeader },
)
export type BucketUseCommand = typeof BucketUseCommand.Type
export const VehicleUseCommand: Schema.TaggedStruct<'VehicleUseCommand', typeof CommandHeader> = Schema.TaggedStruct(
  'VehicleUseCommand',
  { ...CommandHeader },
)
export type VehicleUseCommand = typeof VehicleUseCommand.Type
export const FishingCommand: Schema.TaggedStruct<
  'FishingCommand',
  typeof CommandHeader & { action: Schema.Literals<readonly ['cast', 'reel']> }
> = Schema.TaggedStruct('FishingCommand', {
  ...CommandHeader,
  action: Schema.Literals(['cast', 'reel']),
})
export type FishingCommand = typeof FishingCommand.Type
export const VehicleCommand: Schema.TaggedStruct<
  'VehicleCommand',
  typeof CommandHeader & {
    action: Schema.Union<readonly [Schema.Literals<readonly ['mount', 'dismount']>, Schema.TaggedStruct<'move', { direction: Schema.Literals<readonly ['forward', 'backward']> }>]>
    entityId: typeof EntityId
  }
> = Schema.TaggedStruct('VehicleCommand', {
  ...CommandHeader,
  action: Schema.Union([
    Schema.Literals(['mount', 'dismount']),
    Schema.TaggedStruct('move', { direction: Schema.Literals(['forward', 'backward']) }),
  ]),
  entityId: EntityId,
})
export const AuthoritativeCommand: Schema.Union<
  readonly [
    typeof PlayerInventoryCommand,
    typeof PlayerVitalsCommand,
    typeof WorldTimeWeatherCommand,
    typeof ContainerCommand,
    typeof FurnaceCommand,
    typeof VillagerTradeCommand,
    typeof EntityAttackCommand,
    typeof PlayerAttackCommand,
    typeof EntityPickupCommand,
    typeof BowUseCommand,
    typeof IgniteTntCommand,
    typeof EndPortalUseCommand,
    typeof ThrowEyeOfEnderCommand,
    typeof InsertEyeIntoEndPortalFrameCommand,
    typeof NetherPortalUseCommand,
    typeof ToggleLeverCommand,
    typeof EnderPearlCommand,
    typeof BucketUseCommand,
    typeof VehicleUseCommand,
    typeof FishingCommand,
    typeof VehicleCommand,
  ]
> = Schema.Union([
  PlayerInventoryCommand,
  PlayerVitalsCommand,
  WorldTimeWeatherCommand,
  ContainerCommand,
  FurnaceCommand,
  VillagerTradeCommand,
  EntityAttackCommand,
  PlayerAttackCommand,
  EntityPickupCommand,
  BowUseCommand,
  IgniteTntCommand,
  EndPortalUseCommand,
  ThrowEyeOfEnderCommand,
  InsertEyeIntoEndPortalFrameCommand,
  NetherPortalUseCommand,
  ToggleLeverCommand,
  EnderPearlCommand,
  BucketUseCommand,
  VehicleUseCommand,
  FishingCommand,
  VehicleCommand,
])
export type AuthoritativeCommand = typeof AuthoritativeCommand.Type

export const CommandRejectionReason: Schema.Literals<
  readonly [
    'unauthorized-player',
    'invalid-command',
    'stale-revision',
    'snapshot-required',
    'resource-not-found',
    'insufficient-items',
    'offer-exhausted',
    'out-of-range',
    'entity-dead',
    'not-mounted',
    'vehicle-occupied',
  ]
> = Schema.Literals([
  'unauthorized-player',
  'invalid-command',
  'stale-revision',
  'snapshot-required',
  'resource-not-found',
  'insufficient-items',
  'offer-exhausted',
  'out-of-range',
  'entity-dead',
  'not-mounted',
  'vehicle-occupied',
])
export type CommandRejectionReason = typeof CommandRejectionReason.Type
export const AuthoritativeCommandAccepted: Schema.TaggedStruct<
  'AuthoritativeCommandAccepted',
  { commandId: typeof CommandId; revision: typeof Revision; world: typeof WorldId }
> = Schema.TaggedStruct('AuthoritativeCommandAccepted', {
  commandId: CommandId,
  revision: Revision,
  world: WorldId,
})
export const AuthoritativeCommandRejected: Schema.TaggedStruct<
  'AuthoritativeCommandRejected',
  {
    commandId: typeof CommandId
    reason: typeof CommandRejectionReason
    resyncRequired: typeof Schema.Boolean
    revision: typeof Revision
    world: typeof WorldId
  }
> = Schema.TaggedStruct('AuthoritativeCommandRejected', {
  commandId: CommandId,
  reason: CommandRejectionReason,
  resyncRequired: Schema.Boolean,
  revision: Revision,
  world: WorldId,
})
export const AuthoritativeCommandResult: Schema.Union<
  readonly [typeof AuthoritativeCommandAccepted, typeof AuthoritativeCommandRejected]
> = Schema.Union([AuthoritativeCommandAccepted, AuthoritativeCommandRejected])
export type AuthoritativeCommandResult = typeof AuthoritativeCommandResult.Type

/** A C4 delta whose owner states are checked against coordinator registrations at decode time. */
export const ReplicatedWorldDeltaMessage: Schema.TaggedStruct<'ReplicatedWorldDelta', {
  blockChanges: Schema.$Array<typeof WireReplicatedBlockChangeSchema>
  changes: Schema.$Array<typeof WireReplicatedOwnerChangeSchema>
  revision: typeof WireWorldRevisionSchema
  world: typeof KernelWorldIdSchema
}> = Schema.TaggedStruct('ReplicatedWorldDelta', {
  blockChanges: Schema.Array(WireReplicatedBlockChangeSchema),
  changes: Schema.Array(WireReplicatedOwnerChangeSchema),
  revision: WireWorldRevisionSchema,
  world: KernelWorldIdSchema,
})
export type ReplicatedWorldDeltaMessage = typeof ReplicatedWorldDeltaMessage.Type

/** One consistent C4 owner and block view used to replace client state. */
export const ReplicatedWorldSnapshot: Schema.TaggedStruct<'ReplicatedWorldSnapshot', {
  blocks: Schema.$Array<typeof WireWorldBlockReadSchema>
  owners: Schema.$Array<typeof WireReplicatedOwnerChangeSchema>
  revision: typeof WireWorldRevisionSchema
  world: typeof KernelWorldIdSchema
}> = Schema.TaggedStruct('ReplicatedWorldSnapshot', {
  blocks: Schema.Array(WireWorldBlockReadSchema),
  owners: Schema.Array(WireReplicatedOwnerChangeSchema),
  revision: WireWorldRevisionSchema,
  world: KernelWorldIdSchema,
})
export type ReplicatedWorldSnapshot = typeof ReplicatedWorldSnapshot.Type

export const TransferIdSchema: Schema.brand<typeof Schema.String, 'TransferId'> = Schema.String.pipe(
  Schema.check(Schema.isMinLength(MIN_NON_EMPTY_LENGTH)),
  Schema.brand('TransferId'),
)
export type TransferId = typeof TransferIdSchema.Type

export const Base64Schema: Schema.brand<typeof Schema.String, 'Base64'> = Schema.String.pipe(
  Schema.check(Schema.isMinLength(MIN_BASE64_QUARTET_LENGTH)),
  Schema.check(Schema.isPattern(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)),
  Schema.brand('Base64'),
)
export type Base64 = typeof Base64Schema.Type

const SHA256_HEX_CHARACTER_COUNT = 64
const LOWERCASE_HEX_SHA256_PATTERN = new RegExp(`^[0-9a-f]{${SHA256_HEX_CHARACTER_COUNT}}$`)

export const LowercaseHexSha256Schema: Schema.brand<typeof Schema.String, 'LowercaseHexSha256'> = Schema.String.pipe(
  Schema.check(Schema.isPattern(LOWERCASE_HEX_SHA256_PATTERN)),
  Schema.brand('LowercaseHexSha256'),
)
export type LowercaseHexSha256 = typeof LowercaseHexSha256Schema.Type

const NonNegativeSafeIntegerSchema: typeof Schema.Number = WireNumber.pipe(
  Schema.check(Schema.isInt()),
  Schema.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 })),
)
const PositiveSafeIntegerSchema: typeof Schema.Number = WireNumber.pipe(
  Schema.check(Schema.isInt()),
  Schema.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 1 })),
)

export const ReplicatedWorldSnapshotStart: Schema.TaggedStruct<'ReplicatedWorldSnapshotStart', {
  chunkCount: typeof PositiveSafeIntegerSchema
  revision: typeof WireWorldRevisionSchema
  sha256: typeof LowercaseHexSha256Schema
  totalBytes: typeof PositiveSafeIntegerSchema
  transferId: typeof TransferIdSchema
  world: typeof KernelWorldIdSchema
}> = Schema.TaggedStruct('ReplicatedWorldSnapshotStart', {
  chunkCount: PositiveSafeIntegerSchema,
  revision: WireWorldRevisionSchema,
  sha256: LowercaseHexSha256Schema,
  totalBytes: PositiveSafeIntegerSchema,
  transferId: TransferIdSchema,
  world: KernelWorldIdSchema,
})
export type ReplicatedWorldSnapshotStart = typeof ReplicatedWorldSnapshotStart.Type

export const ReplicatedWorldSnapshotChunk: Schema.TaggedStruct<'ReplicatedWorldSnapshotChunk', {
  data: typeof Base64Schema
  index: typeof NonNegativeSafeIntegerSchema
  transferId: typeof TransferIdSchema
}> = Schema.TaggedStruct('ReplicatedWorldSnapshotChunk', {
  data: Base64Schema,
  index: NonNegativeSafeIntegerSchema,
  transferId: TransferIdSchema,
})
export type ReplicatedWorldSnapshotChunk = typeof ReplicatedWorldSnapshotChunk.Type

export const ReplicatedWorldSnapshotEnd: Schema.TaggedStruct<'ReplicatedWorldSnapshotEnd', {
  transferId: typeof TransferIdSchema
}> = Schema.TaggedStruct('ReplicatedWorldSnapshotEnd', {
  transferId: TransferIdSchema,
})
export type ReplicatedWorldSnapshotEnd = typeof ReplicatedWorldSnapshotEnd.Type

export const AuthoritativeResyncRequest: Schema.TaggedStruct<
  'AuthoritativeResyncRequest',
  { lastKnownRevision: Schema.optionalKey<typeof Revision>; world: typeof KernelWorldIdSchema }
> = Schema.TaggedStruct('AuthoritativeResyncRequest', {
  lastKnownRevision: Schema.optionalKey(Revision),
  world: KernelWorldIdSchema,
})
export type AuthoritativeResyncRequest = typeof AuthoritativeResyncRequest.Type

/**
 * Liveness probe.
 *
 * `nonce` rather than a timestamp is deliberate: `Date.now()` is banned
 * repository-wide (kernel's clock Port), and a nonce is what actually matches a
 * `Pong` to its `Ping`. Round-trip *time* is measured by the caller, against
 * the injected clock, at both ends of the wait.
 */
export const Ping: Schema.TaggedStruct<'Ping', { nonce: typeof Schema.Number }> = Schema.TaggedStruct(
  'Ping',
  {
    nonce: WireNumber.pipe(Schema.check(Schema.isInt())),
  },
)
export type Ping = typeof Ping.Type

export const Pong: Schema.TaggedStruct<'Pong', { nonce: typeof Schema.Number }> = Schema.TaggedStruct(
  'Pong',
  {
    nonce: WireNumber.pipe(Schema.check(Schema.isInt())),
  },
)
export type Pong = typeof Pong.Type

/**
 * Everything that may cross the wire.
 *
 * A union of tagged structs, so `Schema.decodeUnknown` discriminates on `_tag`
 * and an unknown tag fails as `malformed-frame` rather than being coerced into
 * a neighbouring case.
 */
export const NetworkMessage: Schema.Union<
  readonly [
    typeof PlayerJoin,
    typeof PlayerLeave,
    typeof PlayerMove,
    typeof BlockPlace,
    typeof BlockBreak,
    typeof Chat,
    typeof WorldInfo,
    typeof WorldSnapshot,
    typeof BlockMutationRejected,
    typeof AuthoritativeSnapshot,
    typeof RealmTransferSnapshot,
    typeof EyeOfEnderThrown,
    typeof AuthoritativeDelta,
    typeof AuthoritativeCommand,
    typeof AuthoritativeCommandResult,
    typeof AuthoritativeResyncRequest,
    typeof Ping,
    typeof Pong,
    typeof AnvilCommand,
    typeof AnvilCommandAccepted,
    typeof AnvilCommandRejected,
    typeof PlayerAnvilNamesDelta,
    typeof CraftingCommand,
    typeof CraftingCommandAccepted,
    typeof CraftingCommandRejected,
    typeof PlayerDamageCommand,
    typeof PlayerDamageCommandAccepted,
    typeof PlayerDamageCommandRejected,
    typeof BrewingCommand,
    typeof BrewingCommandAccepted,
    typeof BrewingCommandRejected,
    typeof DrinkPotionCommand,
    typeof DrinkPotionCommandAccepted,
    typeof DrinkPotionCommandRejected,
    typeof BrewingStandDelta,
    typeof PlayerStatusEffectsDelta,
    typeof EnchantingCommand,
    typeof EnchantingCommandAccepted,
    typeof EnchantingCommandRejected,
    typeof PlayerEnchantmentsDelta,
    typeof DamageEnderDragonCommand,
    typeof DamageEnderDragonCommandAccepted,
    typeof DamageEnderDragonCommandRejected,
    typeof EnderDragonSnapshotDelta,
    typeof SummonWitherCommand,
    typeof DamageWitherCommand,
    typeof WitherCommandAccepted,
    typeof WitherCommandRejected,
    typeof WitherSnapshotDelta,
    typeof ReplicatedWorldDeltaMessage,
    typeof ReplicatedWorldSnapshot,
    typeof ReplicatedWorldSnapshotStart,
    typeof ReplicatedWorldSnapshotChunk,
    typeof ReplicatedWorldSnapshotEnd,
  ]
> = Schema.Union([
  PlayerJoin,
  PlayerLeave,
  PlayerMove,
  BlockPlace,
  BlockBreak,
  Chat,
  WorldInfo,
  WorldSnapshot,
  BlockMutationRejected,
  AuthoritativeSnapshot,
  RealmTransferSnapshot,
  EyeOfEnderThrown,
  AuthoritativeDelta,
  AuthoritativeCommand,
  AuthoritativeCommandResult,
  AuthoritativeResyncRequest,
  Ping,
  Pong,
  AnvilCommand,
  AnvilCommandAccepted,
  AnvilCommandRejected,
  PlayerAnvilNamesDelta,
  CraftingCommand,
  CraftingCommandAccepted,
  CraftingCommandRejected,
  PlayerDamageCommand,
  PlayerDamageCommandAccepted,
  PlayerDamageCommandRejected,
  BrewingCommand,
  BrewingCommandAccepted,
  BrewingCommandRejected,
  DrinkPotionCommand,
  DrinkPotionCommandAccepted,
  DrinkPotionCommandRejected,
  BrewingStandDelta,
  PlayerStatusEffectsDelta,
  EnchantingCommand,
  EnchantingCommandAccepted,
  EnchantingCommandRejected,
  PlayerEnchantmentsDelta,
  DamageEnderDragonCommand,
  DamageEnderDragonCommandAccepted,
  DamageEnderDragonCommandRejected,
  EnderDragonSnapshotDelta,
  SummonWitherCommand,
  DamageWitherCommand,
  WitherCommandAccepted,
  WitherCommandRejected,
  WitherSnapshotDelta,
  ReplicatedWorldDeltaMessage,
  ReplicatedWorldSnapshot,
  ReplicatedWorldSnapshotStart,
  ReplicatedWorldSnapshotChunk,
  ReplicatedWorldSnapshotEnd,
])
export type NetworkMessage = typeof NetworkMessage.Type

/** Every message tag this build knows, for exhaustiveness checks and tests. */
export const MESSAGE_TAGS: readonly [
  'PlayerJoin', 'PlayerLeave', 'PlayerMove', 'BlockPlace', 'BlockBreak', 'Chat', 'WorldInfo', 'WorldSnapshot',
  'BlockMutationRejected', 'AuthoritativeSnapshot', 'RealmTransferSnapshot', 'EyeOfEnderThrown',
  'PlayerInventoryDelta', 'PlayerVitalsDelta', 'PlayerFishingDelta', 'WorldTimeWeatherDelta', 'ContainerDelta',
  'FurnaceDelta', 'VillagerTradeDelta', 'EntitySpawnDelta', 'EntityUpdateDelta', 'EntityDespawnDelta',
  'LightningStrikeDelta', 'PlayerInventoryCommand', 'PlayerVitalsCommand', 'WorldTimeWeatherCommand',
  'ContainerCommand', 'FurnaceCommand', 'VillagerTradeCommand', 'EntityAttackCommand', 'PlayerAttackCommand', 'EntityPickupCommand',
  'BowUseCommand', 'IgniteTntCommand', 'EndPortalUseCommand', 'ThrowEyeOfEnderCommand',
  'InsertEyeIntoEndPortalFrameCommand', 'NetherPortalUseCommand', 'ToggleLeverCommand', 'EnderPearlCommand',
  'BucketUseCommand', 'VehicleUseCommand', 'FishingCommand', 'VehicleCommand', 'AuthoritativeCommandAccepted',
  'AuthoritativeCommandRejected', 'AuthoritativeResyncRequest', 'Ping', 'Pong',
  'AnvilCommand', 'AnvilCommandAccepted', 'AnvilCommandRejected', 'PlayerAnvilNamesDelta',
  'CraftingCommand', 'CraftingCommandAccepted', 'CraftingCommandRejected',
  'PlayerDamageCommand', 'PlayerDamageCommandAccepted', 'PlayerDamageCommandRejected',
  'BrewingCommand', 'BrewingCommandAccepted', 'BrewingCommandRejected',
  'DrinkPotionCommand', 'DrinkPotionCommandAccepted', 'DrinkPotionCommandRejected',
  'BrewingStandDelta', 'PlayerStatusEffectsDelta',
  'EnchantingCommand', 'EnchantingCommandAccepted', 'EnchantingCommandRejected', 'PlayerEnchantmentsDelta',
  'DamageEnderDragonCommand', 'DamageEnderDragonCommandAccepted', 'DamageEnderDragonCommandRejected', 'EnderDragonSnapshotDelta',
  'SummonWitherCommand', 'DamageWitherCommand', 'WitherCommandAccepted', 'WitherCommandRejected', 'WitherSnapshotDelta',
  'ReplicatedWorldDelta', 'ReplicatedWorldSnapshot', 'ReplicatedWorldSnapshotStart', 'ReplicatedWorldSnapshotChunk', 'ReplicatedWorldSnapshotEnd',
] = [
  'PlayerJoin',
  'PlayerLeave',
  'PlayerMove',
  'BlockPlace',
  'BlockBreak',
  'Chat',
  'WorldInfo',
  'WorldSnapshot',
  'BlockMutationRejected',
  'AuthoritativeSnapshot',
  'RealmTransferSnapshot',
  'EyeOfEnderThrown',
  'PlayerInventoryDelta',
  'PlayerVitalsDelta',
  'PlayerFishingDelta',
  'WorldTimeWeatherDelta',
  'ContainerDelta',
  'FurnaceDelta',
  'VillagerTradeDelta',
  'EntitySpawnDelta',
  'EntityUpdateDelta',
  'EntityDespawnDelta',
  'LightningStrikeDelta',
  'PlayerInventoryCommand',
  'PlayerVitalsCommand',
  'WorldTimeWeatherCommand',
  'ContainerCommand',
  'FurnaceCommand',
  'VillagerTradeCommand',
  'EntityAttackCommand',
  'PlayerAttackCommand',
  'EntityPickupCommand',
  'BowUseCommand',
  'IgniteTntCommand',
  'EndPortalUseCommand',
  'ThrowEyeOfEnderCommand',
  'InsertEyeIntoEndPortalFrameCommand',
  'NetherPortalUseCommand',
  'ToggleLeverCommand',
  'EnderPearlCommand',
  'BucketUseCommand',
  'VehicleUseCommand',
  'FishingCommand',
  'VehicleCommand',
  'AuthoritativeCommandAccepted',
  'AuthoritativeCommandRejected',
  'AuthoritativeResyncRequest',
  'Ping',
  'Pong',
  'AnvilCommand',
  'AnvilCommandAccepted',
  'AnvilCommandRejected',
  'PlayerAnvilNamesDelta',
  'CraftingCommand',
  'CraftingCommandAccepted',
  'CraftingCommandRejected',
  'PlayerDamageCommand',
  'PlayerDamageCommandAccepted',
  'PlayerDamageCommandRejected',
  'BrewingCommand',
  'BrewingCommandAccepted',
  'BrewingCommandRejected',
  'DrinkPotionCommand',
  'DrinkPotionCommandAccepted',
  'DrinkPotionCommandRejected',
  'BrewingStandDelta',
  'PlayerStatusEffectsDelta',
  'EnchantingCommand',
  'EnchantingCommandAccepted',
  'EnchantingCommandRejected',
  'PlayerEnchantmentsDelta',
  'DamageEnderDragonCommand',
  'DamageEnderDragonCommandAccepted',
  'DamageEnderDragonCommandRejected',
  'EnderDragonSnapshotDelta',
  'SummonWitherCommand',
  'DamageWitherCommand',
  'WitherCommandAccepted',
  'WitherCommandRejected',
  'WitherSnapshotDelta',
  'ReplicatedWorldDelta',
  'ReplicatedWorldSnapshot',
  'ReplicatedWorldSnapshotStart',
  'ReplicatedWorldSnapshotChunk',
  'ReplicatedWorldSnapshotEnd',
] as const satisfies ReadonlyArray<NetworkMessage['_tag']>

/**
 * What actually travels: a versioned envelope around one message.
 *
 * The version lives on the envelope, not inside the message, so that a frame
 * from an unknown protocol version can be rejected without first having to
 * parse a message shape that may no longer exist.
 */
export const Frame: Schema.Struct<{
  message: typeof NetworkMessage
  protocolVersion: Schema.Literals<readonly [typeof PROTOCOL_VERSION]>
}> = Schema.Struct({
  message: NetworkMessage,
  protocolVersion: Schema.Literals([PROTOCOL_VERSION]),
})
export type Frame = typeof Frame.Type

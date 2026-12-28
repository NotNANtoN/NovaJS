import { Either } from 'nova_ecs/either';
import * as t from 'io-ts';
import { FUEL_PER_JUMP } from './fuel';
import { mergeCombatPlayerState } from './combat_resources';
import { replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';
import { Errors } from 'io-ts';
import { Component } from 'nova_ecs/component';
import { DeltaResource, patchApplyDelta, patchDeltaType } from 'nova_ecs/plugins/delta_plugin';
import { Patch } from 'nova_ecs/patch';
import { Plugin } from 'nova_ecs/plugin';
import { Resource } from 'nova_ecs/resource';
import {
    resourceId as canonicalResourceId,
    sameResourceId,
} from '../common/resource_id';
import { EncodedEntity } from 'nova_ecs/plugins/serializer_plugin';

export const CombatBalance = new t.Type<number, number, unknown>('CombatBalance',
    (v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0,
    (v, c) => typeof v === 'number' && Number.isFinite(v) && v >= 0
        ? t.success(v) : t.failure(v, c), v => v);
export const CombatCount = new t.Type<number, number, unknown>('CombatCount',
    (v): v is number => CombatBalance.is(v) && Number.isSafeInteger(v),
    (v, c) => CombatBalance.is(v) && Number.isSafeInteger(v)
        ? t.success(v) : t.failure(v, c), v => v);
export const CombatResourcesCodec = t.intersection([
    t.type({
        shipId: t.string,
        fuel: CombatBalance,
        ammo: t.record(t.string, CombatCount),
        revision: CombatCount,
    }),
    t.partial({
        fuelRevision: CombatCount,
    }),
]);
export type CombatResources = t.TypeOf<typeof CombatResourcesCodec>;

export const MAX_MISSION_BITS = 10_000;

export function hasMissionBit(
    bits: readonly boolean[] | ReadonlySet<number> | undefined,
    bit: number,
): boolean {
    if (!bits || !Number.isInteger(bit) || bit < 0 || bit >= MAX_MISSION_BITS) {
        return false;
    }
    return Array.isArray(bits) ? Boolean(bits[bit]) : (bits as ReadonlySet<number>).has(bit);
}

export function setMissionBit(
    bits: boolean[],
    bit: number,
    value: boolean,
): void {
    if (!Number.isInteger(bit) || bit < 0 || bit >= MAX_MISSION_BITS) {
        return;
    }
    if (value) {
        while (bits.length <= bit) {
            bits.push(false);
        }
        bits[bit] = true;
        return;
    }
    if (bit < bits.length) {
        bits[bit] = false;
        while (bits.length > 0 && !bits[bits.length - 1]) {
            bits.pop();
        }
    }
}

export function diffMissionBits(
    before: readonly boolean[],
    after: readonly boolean[],
): Array<readonly [number, boolean]> {
    const len = Math.max(before.length, after.length);
    const changes: Array<readonly [number, boolean]> = [];
    for (let bit = 0; bit < len; bit++) {
        const prev = Boolean(before[bit]);
        const next = Boolean(after[bit]);
        if (prev !== next) {
            changes.push([bit, next]);
        }
    }
    return changes;
}
export const EV_NOVA_START_YEAR = 1177;
export const EV_NOVA_START_MONTH = 10;
export const EV_NOVA_START_DAY = 18;

export const MAX_ACTIVE_MISSIONS = 16;
export const DEFAULT_CARGO_CAPACITY = 10;

export const MissionState = t.union([
    t.literal('active'),
    t.literal('completed'),
    t.literal('failed'),
    t.literal('aborted'),
]);
export type MissionState = t.TypeOf<typeof MissionState>;

export const MissionCargo = t.intersection([
    t.type({
        type: t.number,
        quantity: t.number,
    }),
    t.partial({
        pickupDestination: t.string,
    }),
]);
export type MissionCargo = t.TypeOf<typeof MissionCargo>;

export const CargoHold = t.intersection([
    t.type({
        commodity: t.string,
        tons: t.number,
        isMissionCargo: t.boolean,
    }),
    t.partial({
        /** Planet ID where planetary-harvested cargo originated (cannot be sold at same planet). */
        originPlanetId: t.string,
        /** Star system ID where planetary-harvested cargo originated. */
        originSystemId: t.string,
    }),
]);
export type CargoHold = t.TypeOf<typeof CargoHold>;

const ActiveMission = t.type({
    missionId: t.string,
    state: MissionState,
});
const ActiveMissionDetails = t.intersection([
    ActiveMission,
    t.partial({
        // Optional during decode to keep player files from phase one
        // backward-compatible. New missions always write both fields.
        destination: t.string,
        travelDestination: t.string,
        returnDestination: t.string,
        // Set when the pilot lands at TravelStel. ReturnStel completions
        // require this so a story mission cannot pay out without the visit.
        travelVisited: t.boolean,
        shipSystem: t.string,
        cargo: MissionCargo,
        acceptedDate: t.number,
        missionUuid: t.string,
        shipGoalProgress: t.type({
            goal: t.number,
            total: t.number,
            destroyed: t.number,
            disabled: t.number,
            boarded: t.number,
            observed: t.number,
            lost: t.number,
            completed: t.boolean,
            shipDoneApplied: t.boolean,
        }),
        // Procedural missions do not exist in the mïsn resource catalog. The
        // complete synthetic MissionData record is persisted with the entry.
        missionData: t.any,
    }),
]);
export type ActiveMission = t.TypeOf<typeof ActiveMissionDetails>;

export interface MissionGoalProgress {
    goal: number;
    total: number;
    destroyed: number;
    disabled: number;
    boarded: number;
    observed: number;
    lost: number;
    completed: boolean;
    shipDoneApplied: boolean;
}

export function createMissionGoalProgress(
    goal: number,
    total: number,
): MissionGoalProgress {
    return {
        goal,
        total: Math.max(0, Math.floor(total)),
        destroyed: 0,
        disabled: 0,
        boarded: 0,
        observed: 0,
        lost: 0,
        completed: total <= 0,
        shipDoneApplied: false,
    };
}

/**
 * A boolean array is used instead of a Set so the ECS delta tracker and
 * serializer can diff and send the component between client and server worlds.
 */
/**
 * A standing escort contract. This lives with the persisted state rather than
 * with EscortPlugin so that a hired wing survives a session; the plugin reads
 * the shape from here to keep the two from drifting apart.
 */
export const EscortContractData = t.intersection([
    t.type({
        id: t.string,
        shipId: t.string,
        dailyPay: t.number,
    }),
    t.partial({
        /** Per-escort installed outfits & ammo counts (defaults to stock hull outfits when omitted). */
        outfits: t.record(t.string, CombatCount),
        /** Persisted shield/armor/ionization so escorts never get free dock-undock full heals. */
        shield: CombatBalance,
        armor: CombatBalance,
        ionization: CombatBalance,
        maxShield: CombatBalance,
        maxArmor: CombatBalance,
        /** Optional custom vessel name / callsign (preserved across flagship swaps). */
        shipName: t.string,
        /** Safe hub planet ID where this escort is docked (e.g. after surviving flagship loss). */
        dockedAtPlanetId: t.string,
        /** Wall-clock timestamp (ms) when this escort docked at an inhabited port for gradual repair. */
        dockedAtMs: CombatBalance,
        /** True for owned Fleet Hangar vessels (0 daily pay, sellable); false/omitted for bar mercenaries. */
        owned: t.boolean,
    }),
]);
export type EscortContract = t.TypeOf<typeof EscortContractData>;

export const CronPhase = t.union([
    t.literal('pending'),
    t.literal('active'),
    t.literal('post'),
]);
export type CronPhase = t.TypeOf<typeof CronPhase>;

export const CronStateEntry = t.type({
    id: t.string,
    phase: CronPhase,
    since: t.number,
});
export type CronStateEntry = t.TypeOf<typeof CronStateEntry>;

export function trimTrailingFalseBits(
    bits: readonly (boolean | null | undefined)[],
): boolean[] {
    let end = Math.min(bits.length, MAX_MISSION_BITS);
    while (end > 0 && !bits[end - 1]) {
        end--;
    }
    const trimmed = new Array<boolean>(end);
    for (let i = 0; i < end; i++) {
        trimmed[i] = Boolean(bits[i]);
    }
    return trimmed;
}

export const MissionBitsCodec = new t.Type<boolean[], boolean[], unknown>(
    'MissionBits',
    (value): value is boolean[] => {
        if (!Array.isArray(value) || value.length > MAX_MISSION_BITS) {
            return false;
        }
        for (let i = 0; i < value.length; i++) {
            const entry = value[i];
            if (entry !== undefined && entry !== null && typeof entry !== 'boolean') {
                return false;
            }
        }
        return true;
    },
    (value, context) => {
        if (!Array.isArray(value) || value.length > MAX_MISSION_BITS) {
            return t.failure(value, context);
        }
        for (let i = 0; i < value.length; i++) {
            const entry = value[i];
            if (entry !== undefined && entry !== null && typeof entry !== 'boolean') {
                return t.failure(value, context);
            }
        }
        return t.success(trimTrailingFalseBits(value));
    },
    bits => trimTrailingFalseBits(bits),
);

const PlayerStateFields = t.intersection([
    t.type({
        credits: t.number,
        missionBits: MissionBitsCodec,
        gameDate: t.number,
        activeMissions: t.array(ActiveMissionDetails),
        shipId: t.string,
        currentSystem: t.string,
        lastLandedPlanet: t.string,
        lastLandedSystem: t.string,
        lastLandedPosition: t.tuple([t.number, t.number]),
        cargoCapacity: t.number,
        holds: t.array(CargoHold),
        pilotName: t.string,
        shipName: t.string,
        gender: t.union([t.literal('male'), t.literal('female')]),
        destroyedStellars: t.array(t.string),
        activeRanks: t.array(t.number),
        exploredSystems: t.array(t.string),
    }),
    t.partial({
        registered: t.boolean,
        daysSinceRegistration: t.number,
        /** How many times this pilot has landed; shown on the ship info. */
        landingCount: t.number,
        /** Ships this pilot has destroyed; drives the combat rating. */
        kills: t.number,
        /** Jump fuel in retail units; 100 units is one hyperspace jump. */
        fuel: t.number,
        combatResources: CombatResourcesCodec,
        /**
         * Signed legal record per government resource id. A government with
         * no entry falls back to its own InitialRecord.
         */
        legalRecords: t.record(t.string, t.number),
        /** Escorts under contract, each drawing its daily pay. */
        escorts: t.array(EscortContractData),
        dominatedStellars: t.array(t.string),
        diedAt: t.number,
        /**
         * Crön events this pilot has activated and not yet deactivated
         * (EV Nova Bible, crön): waiting through PreHoldoff, running for
         * Duration, or held for PostHoldoff. `since` is the gameDate the
         * current phase began.
         */
        crons: t.array(CronStateEntry),
        /** Last gameDate whose crön day was processed. */
        cronDate: t.number,
        /**
         * gameDate on which each destroyed stellar regenerates for this
         * pilot (spöb DeadTime). Stellars without an entry never regenerate
         * on their own. Destruction is per pilot: other pilots in the same
         * room still see the stellar.
         */
        stellarRegen: t.record(t.string, t.number),
        /**
         * Co-op Wing identifier shared by pilots flying together. Wingmates
         * in the same star system share combat mission goal progress and
         * route into the same system variant when jumping to a shared fight.
         */
        wingId: t.string,
        /**
         * Selected server realm / game mode ('story' | 'ffa_mega' | 'ffa' | 'conquest').
         */
        gameMode: t.union([
            t.literal('story'),
            t.literal('ffa_mega'),
            t.literal('ffa'),
            t.literal('conquest'),
        ]),
        /**
         * Chosen faction in Galactic Conquest ('federation' | 'auroran').
         */
        conquestFaction: t.union([
            t.literal('federation'),
            t.literal('auroran'),
        ]),
        /**
         * Physical per-planet Hangar Storage for rare/jackpot collectibles
         * (`planetId -> { [commodityName]: tons }`). Server-authoritative in
         * Arena/Conquest modes; used for local Shipyard/Outfitter fabrication
         * discounts or manual sale inside Spaceport Hangar.
         */
        planetHangar: t.record(t.string, t.record(t.string, CombatCount)),
        /**
         * Server-authoritative installed non-ammo outfit counts in Arena modes
         * (weapons, upgrades, Escape Pods, Vell-os licenses) persisted so page
         * reloads and server restarts never wipe purchased outfits.
         */
        installedOutfits: t.record(t.string, CombatCount),
    }),
]);
export type PlanetHangar = Record<string, Record<string, number>>;

export function clonePlanetHangar(hangar: PlanetHangar | undefined): PlanetHangar {
    const out: PlanetHangar = {};
    if (!hangar) return out;
    for (const [planetId, stock] of Object.entries(hangar)) {
        if (!stock || typeof stock !== 'object') continue;
        const cleanStock: Record<string, number> = {};
        let hasAny = false;
        for (const [commodity, tons] of Object.entries(stock)) {
            const cleanTons = typeof tons === 'number' && Number.isFinite(tons) ? Math.floor(tons) : 0;
            if (cleanTons > 0) {
                cleanStock[commodity] = cleanTons;
                hasAny = true;
            }
        }
        if (hasAny) {
            out[planetId] = cleanStock;
        }
    }
    return out;
}

export function planetHangarEqual(a: PlanetHangar | undefined, b: PlanetHangar | undefined): boolean {
    const ca = clonePlanetHangar(a);
    const cb = clonePlanetHangar(b);
    const planetsA = Object.keys(ca);
    const planetsB = Object.keys(cb);
    if (planetsA.length !== planetsB.length) return false;
    for (const pid of planetsA) {
        const sa = ca[pid]!;
        const sb = cb[pid];
        if (!sb) return false;
        const keysA = Object.keys(sa);
        const keysB = Object.keys(sb);
        if (keysA.length !== keysB.length) return false;
        for (const k of keysA) {
            if (sa[k] !== sb[k]) return false;
        }
    }
    return true;
}

type PlayerStateFields = t.TypeOf<typeof PlayerStateFields>;
export type PersistentPlayerState = PlayerStateFields;
export type PlayerState = PlayerStateFields & {
    /** Derived getter; it is intentionally excluded from persisted state. */
    readonly freeSpace: number;
};

/** Strips fields the schema does not declare (store metadata, ship, ...). */
const ExactPlayerStateFields = t.intersection([
    t.exact(PlayerStateFields.types[0]),
    t.exact(PlayerStateFields.types[1]),
]);

function encodePersistentPlayerState(
    state: PersistentPlayerState,
): PersistentPlayerState {
    const encoded = ExactPlayerStateFields.encode(state) as PersistentPlayerState;
    return {
        ...encoded,
        missionBits: trimTrailingFalseBits(encoded.missionBits),
    };
}

/**
 * The sole schema for data retained by PlayerStore and its snapshots.
 *
 * This codec intentionally excludes `freeSpace`, which is a derived runtime
 * getter. Keeping the codec here makes the schema available to browser code
 * without importing the Node filesystem implementation.
 */
export const PersistentPlayerStateCodec =
    new t.Type<PersistentPlayerState>(
    'PersistentPlayerStateCodec',
    (value): value is PersistentPlayerState => PlayerStateFields.is(value),
    (value, context) => PlayerStateFields.validate(value, context),
    encodePersistentPlayerState,
);

export const PlayerStateCodec = new t.Type<
    PlayerState,
    PersistentPlayerState
>(
    'PlayerStateCodec',
    (value): value is PlayerState => PlayerStateFields.is(value),
    (value, context) => {
        const decoded = PersistentPlayerStateCodec.validate(value, context);
        if (decoded._tag === 'Left') {
            return decoded;
        }
        const migrated = migrateDominatedStellars(decoded.right);
        return t.success(withComputedFreeSpace({
            ...migrated,
            missionBits: trimTrailingFalseBits(migrated.missionBits),
        }));
    },
    state => encodePersistentPlayerState(state),
);

/**
 * Domination used to be keyed by the planet's entity uuid
 * (`planet nova:128`, see make_system.ts); it is now the spöb id. Rewrite
 * old entries so they keep matching their planet.
 */
function migrateDominatedStellars<T extends PersistentPlayerState>(state: T): T {
    const list = state.dominatedStellars;
    if (!list?.some(entry => entry.startsWith('planet '))) return state;
    const migrated = [...new Set(list.map(entry => entry.replace(/^planet /, '')))];
    return { ...state, dominatedStellars: migrated };
}

export function decodePlayerState(
    raw: unknown,
): Either<Errors, PlayerState> {
    return PlayerStateCodec.decode(raw);
}

export function toPersistentPlayerState(
    state: PlayerState | PersistentPlayerState,
): PersistentPlayerState {
    const decoded = PersistentPlayerStateCodec.decode(state);
    if (decoded._tag === 'Left') {
        throw new Error('Cannot persist invalid player state');
    }
    // Deep-clone the canonical encoded shape synchronously so async
    // PlayerStore saves never observe subsequent in-flight mutations.
    return structuredClone(encodePersistentPlayerState(decoded.right));
}

/**
 * Clone via the canonical encoded shape rather than another hand-maintained
 * list of state fields.
 */
export function clonePlayerState(
    state: PersistentPlayerState,
): PersistentPlayerState {
    return structuredClone(PersistentPlayerStateCodec.encode(state));
}

/**
 * Deep-clone a live PlayerState into a fresh decoded PlayerState with its
 * computed `freeSpace` getter restored.
 */
export function cloneDecodedPlayerState(
    state: PlayerState,
): PlayerState | undefined {
    const decoded = decodePlayerState(structuredClone(
        encodePersistentPlayerState(state),
    ));
    return decoded._tag === 'Right' ? decoded.right : undefined;
}

export const PlayerStateComponent =
    new Component<PlayerState>('PlayerStateComponent');
export const PlayerStateResource =
    new Resource<PlayerState>('PlayerStateResource');

/**
 * The server-only PlayerStore is provided through this resource without
 * making browser bundles import its Node fs implementation.
 */
export const PlayerStoreResource =
    new Resource<PlayerStorePort>('PlayerStoreResource');
export const LocalPilotIdResource =
    new Resource<string>('LocalPilotIdResource');

export const PlayerSnapshotSummary = t.intersection([
    t.type({
        id: t.string,
        createdAt: t.number,
        reason: t.union([t.literal('landing'), t.literal('manual')]),
    }),
    t.partial({
        pilotName: t.string,
        currentSystem: t.string,
        diedAt: t.number,
    }),
]);
export type PlayerSnapshotSummary = t.TypeOf<typeof PlayerSnapshotSummary>;

export const PlayerSnapshotCodec = t.intersection([
    t.type({
        id: t.string,
        createdAt: t.number,
        reason: t.union([t.literal('landing'), t.literal('manual')]),
        state: PersistentPlayerStateCodec,
    }),
    t.partial({
        ship: EncodedEntity,
    }),
]);
export type PlayerSnapshot = t.TypeOf<typeof PlayerSnapshotCodec>;

/**
 * Shared port implemented by the Node store and consumed by gameplay
 * plugins. Keeping this contract beside the browser-safe codecs prevents
 * each plugin from inventing a slightly different persistence API.
 */
/**
 * Raised when a save is based on state the store has already moved past,
 * which happens when a pilot reconnects while the previous session is still
 * flushing. The newer state wins and the stale write is dropped.
 */
export class PlayerRevisionConflictError extends Error {
    constructor(readonly expected: number, readonly actual: number) {
        super(`Player state revision ${expected} is stale; `
            + `the store is at ${actual}`);
    }
}

/**
 * Why a pilot's saved data is being withheld. `record` is one unreadable
 * pilot; `file` is an unreadable store, which withholds every pilot.
 */
export const PlayerQuarantine = t.union([
    t.literal('none'),
    t.literal('record'),
    t.literal('file'),
]);
export type PlayerQuarantine = t.TypeOf<typeof PlayerQuarantine>;

/** A pilot's persisted state together with the store's own bookkeeping. */
export type StoredPlayerRecord = PersistentPlayerState & {
    readonly savedAt?: number,
    readonly revision?: number,
    readonly ship?: t.TypeOf<typeof EncodedEntity>,
    readonly snapshots?: readonly PlayerSnapshot[],
};

export interface PilotDirectoryEntry {
    pilotId: string;
    pilotName: string;
    shipName: string;
    shipId: string;
    currentSystem: string;
    lastLandedPlanet?: string;
    lastLandedSystem?: string;
    kills: number;
    credits: number;
    savedAt?: number;
    isOnline: boolean;
    gameMode?: 'story' | 'ffa_mega' | 'ffa' | 'conquest';
    wingId?: string;
}

export interface PlayerStorePort {
    readonly ready: Promise<void>;
    /** Server-only balance writes; separate from legacy whole-state saves. */
    saveCombatResources?(
        token: string,
        balance: CombatResources,
        credits?: number,
        holds?: CargoHold[],
        planetHangar?: PlanetHangar,
        gameMode?: PersistentPlayerState['gameMode'],
        escorts?: EscortContract[],
        cargoCapacity?: number,
        gameDate?: number,
        installedOutfits?: Record<string, number>,
        kills?: number,
    ): number | void;
        /** Rebase only over intervening combat writes, preserving their balances. */
        saveFlightState?(token: string, state: PersistentPlayerState, expectedRevision?: number): Promise<number | void>;
    startNewPilot?(
        token: string,
        metadata: Pick<PlayerState, 'pilotName' | 'shipName' | 'gender'> & Partial<Pick<PlayerState, 'gameMode' | 'conquestFaction'>>,
    ): Promise<void>;
    startingState?(): Promise<PersistentPlayerState>;
    listAllPlayers?(): Promise<Array<{ token: string; state: StoredPlayerRecord }>>;
    resetPilotForRound?(
        token: string,
        state: PersistentPlayerState,
        balance: CombatResources,
    ): Promise<number>;
    get(token: string): Promise<StoredPlayerRecord | undefined>;
    getOrCreate(token: string): Promise<PersistentPlayerState>;
    /**
     * Persists a pilot's state, returning the revision the store is now at.
     * Passing `expectedRevision` makes the write conditional so a session
     * that has fallen behind cannot overwrite newer progress.
     */
    save(
        token: string,
        state: PersistentPlayerState,
        ship?: t.TypeOf<typeof EncodedEntity>,
        expectedRevision?: number,
    ): Promise<number | void>;
    /** The revision a conditional save must present. */
    revision?(token: string): Promise<number>;
    /**
     * Whether a pilot's saved data was held back rather than served. A
     * quarantined token refuses every write, so callers must tell the pilot
     * instead of letting them play a session that cannot be saved.
     */
    quarantine?(token: string): Promise<PlayerQuarantine>;
    snapshot(
        token: string,
        state: PersistentPlayerState,
        ship?: t.TypeOf<typeof EncodedEntity>,
        reason?: PlayerSnapshot['reason'],
    ): Promise<PlayerSnapshot>;
    /**
     * Retain pilot state in snapshot history without making it the active save.
     * Used when switching pilots from the main menu.
     */
    archiveSnapshot(
        token: string,
        state: PersistentPlayerState,
        ship?: t.TypeOf<typeof EncodedEntity>,
        reason?: PlayerSnapshot['reason'],
    ): Promise<PlayerSnapshot>;
    getSnapshots(token: string): Promise<PlayerSnapshot[]>;
    restoreSnapshot(
        token: string,
        snapshotId: string,
    ): Promise<StoredPlayerRecord | undefined>;
    getAllPilotsSummary?(gameMode?: string): Promise<PilotDirectoryEntry[]>;
    getPublicPilotId?(token: string): string;
    bindPeer(peerId: string, token: string): void;
    unbindPeer?(peerId: string): void;
    getTokenForPeer(peerId: string): string | undefined;
    flush(): Promise<void>;
}

/**
 * Message sent by the server after the normal communicator UUID handshake.
 * All fields besides uuid are optional so older servers/clients remain
 * compatible with the existing communicator protocol.
 */
export const PlayerData = t.intersection([
    t.type({
        uuid: t.string,
    }),
    t.partial({
        pilotId: t.string,
        system: t.string,
        savedAt: t.number,
        playerState: PlayerStateCodec,
        ship: EncodedEntity,
        snapshots: t.array(PlayerSnapshotSummary),
        /**
         * Set when saved data was withheld rather than served. The pilot must
         * be told, because a session started over it cannot be saved.
         */
        quarantine: PlayerQuarantine,
    }),
]);
export type PlayerData = t.TypeOf<typeof PlayerData>;

export function createInitialPlayerState(): PlayerState {
    return withComputedFreeSpace({
        credits: 10_000,
        missionBits: [],
        gameDate: 0,
        activeMissions: [],
        shipId: 'nova:128',
        currentSystem: 'nova:130',
        lastLandedPlanet: 'nova:128',
        lastLandedSystem: 'nova:130',
        lastLandedPosition: [0, 0],
        cargoCapacity: DEFAULT_CARGO_CAPACITY,
        holds: [],
        pilotName: 'Captain',
        shipName: 'Nova',
        gender: 'male',
        destroyedStellars: [],
        activeRanks: [],
        exploredSystems: [],
        kills: 0,
        dominatedStellars: [],
        // A new pilot's Shuttle carries three jumps.
        fuel: 3 * FUEL_PER_JUMP,
        legalRecords: {},
        // Retail's `P` test asks whether the copy is registered. A full data
        // set is not the demo, and leaving this false hides every ship,
        // outfit and mission behind a `P` gate.
        registered: true,
    });
}

export function withComputedFreeSpace(state: PlayerStateFields): PlayerState {
    Object.defineProperty(state, 'freeSpace', {
        configurable: true,
        enumerable: false,
        get: function(this: PlayerStateFields) {
            return getFreeSpace(this);
        },
    });
    return state as PlayerState;
}

export function cargoTons(state: Pick<PlayerState, 'holds'>): number {
    return state.holds.reduce((total, hold) =>
        total + Math.max(0, Number.isFinite(hold.tons) ? hold.tons : 0), 0);
}

/**
 * Free cargo is derived from the ship's total capacity and current holds.
 * Returning zero for an over-capacity legacy save prevents new cargo from
 * making the discrepancy worse while still allowing missions to complete.
 */
export function getFreeSpace(
    state: Pick<PlayerState, 'cargoCapacity' | 'holds'>,
): number {
    return Math.max(0, Math.floor(
        state.cargoCapacity - cargoTons(state)));
}

/** Short alias matching the terminology used by the EV Nova UI. */
export const freeSpace = getFreeSpace;

export function setCargoCapacity(
    state: PlayerState,
    cargoCapacity: number,
): number {
    if (Number.isFinite(cargoCapacity) && cargoCapacity >= 0) {
        state.cargoCapacity = Math.floor(cargoCapacity);
    }
    return state.cargoCapacity;
}

export function isStellarDestroyed(
    state: Pick<PlayerState, 'destroyedStellars'>,
    id: string | number,
): boolean {
    const resourceId = canonicalResourceId(id);
    return state.destroyedStellars.some(entry =>
        sameResourceId(entry, resourceId));
}

export function destroyStellar(
    state: PlayerState,
    id: string | number,
): void {
    if (!isStellarDestroyed(state, id)) {
        state.destroyedStellars.push(canonicalResourceId(id));
    }
}

export function regenerateStellar(
    state: PlayerState,
    id: string | number,
): void {
    state.destroyedStellars = state.destroyedStellars.filter(entry =>
        !sameResourceId(entry, canonicalResourceId(id)));
}

export function activateRank(state: PlayerState, id: number): void {
    if (!state.activeRanks.includes(id)) {
        state.activeRanks.push(id);
    }
}

export function deactivateRank(state: PlayerState, id: number): void {
    state.activeRanks = state.activeRanks.filter(rank => rank !== id);
}

export function exploreSystem(state: PlayerState, id: string | number): void {
    const systemId = canonicalResourceId(id);
    if (!state.exploredSystems.some(entry =>
        sameResourceId(entry, systemId))) {
        state.exploredSystems.push(systemId);
    }
}

/**
 * Add physical cargo without allowing mission cargo to be traded away.
 * Identical ordinary holds with the same origin planet are coalesced; mission
 * holds remain keyed by mission id so release is exact.
 */
export function allocateCargo(
    state: PlayerState,
    hold: CargoHold,
): boolean {
    if (!Number.isFinite(hold.tons)) {
        return false;
    }
    const tons = Math.floor(hold.tons);
    if (tons <= 0 || getFreeSpace(state) < tons) {
        return false;
    }
    const holdOrigin = hold.originPlanetId || undefined;
    const holdSystem = hold.originSystemId || undefined;
    const existing = state.holds.find(existing =>
        existing.commodity === hold.commodity
        && existing.isMissionCargo === hold.isMissionCargo
        && (existing.originPlanetId || undefined) === holdOrigin
        && (existing.originSystemId || undefined) === holdSystem);
    if (existing) {
        existing.tons += tons;
    } else {
        state.holds.push({
            commodity: hold.commodity,
            tons,
            isMissionCargo: hold.isMissionCargo,
            ...(holdOrigin !== undefined ? { originPlanetId: holdOrigin } : {}),
            ...(holdSystem !== undefined ? { originSystemId: holdSystem } : {}),
        });
    }
    return true;
}

/**
 * Release up to `tons` from matching cargo and return the amount removed.
 * Mission cargo is excluded unless callers explicitly request it.
 * Pass `originPlanetId`:
 * - `undefined`: match any hold regardless of origin (Story Trade Center)
 * - `null`: strictly match holds without an `originPlanetId`
 * - `string`: strictly match holds whose `originPlanetId` matches via `sameResourceId`
 */
export function releaseCargo(
    state: PlayerState,
    commodity: string,
    tons = Infinity,
    isMissionCargo = false,
    originPlanetId?: string | null,
): number {
    let remaining = Number.isFinite(tons) ? Math.max(0, tons) : Infinity;
    let released = 0;
    for (let index = state.holds.length - 1; index >= 0 && remaining > 0; index--) {
        const hold = state.holds[index];
        const originMatches = originPlanetId === undefined
            ? true
            : originPlanetId === null
                ? !hold.originPlanetId
                : Boolean(hold.originPlanetId && sameResourceId(hold.originPlanetId, originPlanetId));
        if (hold.commodity !== commodity
            || hold.isMissionCargo !== isMissionCargo
            || !originMatches) {
            continue;
        }
        const amount = Math.min(hold.tons, remaining);
        hold.tons -= amount;
        released += amount;
        remaining -= amount;
        if (hold.tons <= 0) {
            state.holds.splice(index, 1);
        }
    }
    return released;
}

export function releaseMissionCargo(
    state: PlayerState,
    missionId: string,
): number {
    return releaseCargo(state, missionId, Infinity, true);
}

export function advanceGameDate(state: PlayerState, days = 1): number {
    if (!Number.isInteger(days) || days < 0) {
        throw new Error('Game date can only advance by a non-negative integer');
    }
    state.gameDate += days;
    for (let day = 0; day < days; day++) {
        chargeEscortPayroll(state);
        collectTribute(state);
    }
    return state.gameDate;
}

/** What a day of the pilot's hired wing costs. */
export function escortPayrollDue(
    state: Pick<PlayerState, 'escorts'>,
): number {
    return (state.escorts ?? []).reduce(
        (sum, contract) => sum + Math.max(0, Math.floor(contract.dailyPay)), 0);
}

/**
 * Take a day's escort pay out of the pilot's credits.
 *
 * An escort that cannot be paid does not work for free. Retail gives no rule
 * for who leaves first, so the most recently hired contract is dropped until
 * the remaining wing is affordable, which keeps the escorts a pilot has flown
 * with longest.
 */
export function chargeEscortPayroll(state: PlayerState): {
    paid: number;
    dismissed: EscortContract[];
} {
    const dismissed: EscortContract[] = [];
    let escorts = [...(state.escorts ?? [])];
    while (escorts.length
        && escortPayrollDue({ escorts }) > state.credits) {
        const dropped = escorts.pop();
        if (dropped) {
            dismissed.unshift(dropped);
        }
    }
    const paid = escortPayrollDue({ escorts });
    if (dismissed.length) {
        state.escorts = escorts;
    }
    state.credits -= paid;
    return { paid, dismissed };
}

const MONTH_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
];
const DAY_MS = 24 * 60 * 60 * 1000;
export const START_DATE_MS = Date.UTC(
    EV_NOVA_START_YEAR, EV_NOVA_START_MONTH - 1, EV_NOVA_START_DAY);

export function formatGameDate(gameDate: number): string {
    // Days before the engine epoch are valid: the retail chär starts pilots
    // on 23 Jun 1177, which is before 18 Oct 1177.
    if (!Number.isInteger(gameDate)) {
        throw new Error('Game date must be an integer');
    }
    const date = new Date(START_DATE_MS + gameDate * DAY_MS);
    return `${date.getUTCDate()} ${MONTH_NAMES[date.getUTCMonth()]} `
        + `${date.getUTCFullYear()} NC`;
}

const PUBLIC_OBSERVER_PLAYER_FIELDS = new Set<string>([
    'pilotName',
    'shipName',
    'gender',
    'shipId',
    'currentSystem',
    'lastLandedPlanet',
    'lastLandedSystem',
    'wingId',
    'gameMode',
    'conquestFaction',
    'kills',
    'activeRanks',
]);

const WINGMATE_OBSERVER_PLAYER_FIELDS = new Set<string>([
    ...PUBLIC_OBSERVER_PLAYER_FIELDS,
    'missionBits',
    'activeMissions',
]);

function isWingmateObserver(
    subjectWingId: unknown,
    recipientEntity: { components: Map<any, any> } | undefined,
): boolean {
    if (typeof subjectWingId !== 'string') {
        return false;
    }
    const trimmed = subjectWingId.trim();
    if (!trimmed || !recipientEntity) {
        return false;
    }
    const recipientState = recipientEntity.components.get(PlayerStateComponent) as
        | Pick<PlayerState, 'wingId'>
        | undefined;
    const recipientWing = recipientState?.wingId?.trim();
    return Boolean(recipientWing && recipientWing === trimmed);
}

function stripMissionData(missions: unknown): ActiveMission[] {
    if (!Array.isArray(missions)) return [];
    const out: ActiveMission[] = [];
    for (const entry of missions) {
        if (!entry || typeof entry !== 'object') continue;
        const m = entry as ActiveMission;
        if (m.state !== 'active') continue;
        const { missionData: _omitted, ...slim } = m;
        out.push(slim);
    }
    return out;
}

/**
 * Projects a full encoded PlayerState for a non-owning peer in the same star
 * system, stripping private/large arrays (`exploredSystems`, `legalRecords`,
 * `crons`, `holds`, `combatResources`, `escorts`, `destroyedStellars`, and
 * `missionBits`/`activeMissions` for non-wingmates) while keeping all public
 * identification, conquest faction, and co-op wing fields intact.
 */
export function projectPlayerStateForObserver(
    encodedValue: unknown,
    recipientEntity?: { components: Map<any, any> },
): unknown {
    if (!encodedValue || typeof encodedValue !== 'object') {
        return encodedValue;
    }
    const raw = encodedValue as Record<string, any>;
    const wingmate = isWingmateObserver(raw.wingId, recipientEntity);
    const projected: Record<string, unknown> = {
        credits: 0,
        missionBits: wingmate && Array.isArray(raw.missionBits)
            ? trimTrailingFalseBits(raw.missionBits)
            : [],
        gameDate: 0,
        activeMissions: wingmate ? stripMissionData(raw.activeMissions) : [],
        shipId: raw.shipId ?? 'nova:128',
        currentSystem: raw.currentSystem ?? '',
        lastLandedPlanet: raw.lastLandedPlanet ?? '',
        lastLandedSystem: raw.lastLandedSystem ?? '',
        lastLandedPosition: [0, 0],
        cargoCapacity: 0,
        holds: [],
        pilotName: raw.pilotName ?? 'Captain',
        shipName: raw.shipName ?? 'Nova',
        gender: raw.gender ?? 'male',
        destroyedStellars: [],
        activeRanks: Array.isArray(raw.activeRanks) ? raw.activeRanks : [],
        exploredSystems: [],
    };
    if (typeof raw.kills === 'number') projected.kills = raw.kills;
    if (typeof raw.wingId === 'string') projected.wingId = raw.wingId;
    if (typeof raw.gameMode === 'string') projected.gameMode = raw.gameMode;
    if (typeof raw.conquestFaction === 'string') projected.conquestFaction = raw.conquestFaction;
    return projected;
}

/**
 * Filters a patch delta on PlayerStateComponent before broadcasting it
 * to a non-owning peer. Patches touching only private fields are dropped so
 * fuel burn, exploration, cargo trades, and private missions generate 0 bytes
 * for remote observers.
 */
export function filterPlayerStateDeltaForObserver(
    encodedDelta: unknown,
    subjectWingId: unknown,
    recipientEntity?: { components: Map<any, any> },
    sourceMissionBits?: readonly (boolean | null | undefined)[],
): unknown | undefined {
    if (!Array.isArray(encodedDelta)) {
        return encodedDelta;
    }
    const allowed = isWingmateObserver(subjectWingId, recipientEntity)
        ? WINGMATE_OBSERVER_PLAYER_FIELDS
        : PUBLIC_OBSERVER_PLAYER_FIELDS;
    const kept: unknown[] = [];
    const missionBitsPatches: Array<{ op?: string; path?: unknown[]; value?: unknown }> = [];
    for (const patch of encodedDelta) {
        if (!patch || typeof patch !== 'object') continue;
        const p = patch as { op?: string; path?: unknown[]; value?: unknown };
        if (!Array.isArray(p.path) || p.path.length === 0) continue;
        const root = String(p.path[0]);
        if (!allowed.has(root)) continue;
        if (root === 'missionBits') {
            missionBitsPatches.push(p);
            continue;
        }
        if (root === 'activeMissions' && p.path[2] === 'missionData') {
            continue;
        }
        if (root === 'activeMissions' && p.path.length === 1 && Array.isArray(p.value)) {
            kept.push({ ...p, value: stripMissionData(p.value) });
            continue;
        }
        if (root === 'activeMissions' && p.path.length === 2 && p.value && typeof p.value === 'object') {
            const { missionData: _omitted, ...slim } = p.value as ActiveMission;
            kept.push({ ...p, value: slim });
            continue;
        }
        kept.push(patch);
    }
    if (missionBitsPatches.length > 0) {
        if (sourceMissionBits !== undefined) {
            kept.push({
                op: 'replace',
                path: ['missionBits'],
                value: trimTrailingFalseBits(sourceMissionBits),
            });
        } else {
            const fullReplace = [...missionBitsPatches]
                .reverse()
                .find(p => p.path?.length === 1 && Array.isArray(p.value));
            if (fullReplace && Array.isArray(fullReplace.value)) {
                kept.push({
                    op: 'replace',
                    path: ['missionBits'],
                    value: trimTrailingFalseBits(fullReplace.value as Array<boolean | null | undefined>),
                });
            } else {
                for (const p of missionBitsPatches) {
                    kept.push(p);
                }
            }
        }
    }
    return kept.length > 0 ? kept : undefined;
}

function playerStateGetDelta(
    a: PlayerState,
    b: PlayerState,
    patches: Patch[],
): Patch[] | undefined {
    if (patches.length === 0) {
        return;
    }
    let hasMissionBitsPatch = false;
    for (let i = 0; i < patches.length; i++) {
        if (patches[i].path[0] === 'missionBits') {
            hasMissionBitsPatch = true;
            break;
        }
    }
    if (!hasMissionBitsPatch) {
        return patches;
    }
    const coalesced: Patch[] = [];
    for (let i = 0; i < patches.length; i++) {
        if (patches[i].path[0] !== 'missionBits') {
            coalesced.push(patches[i]);
        }
    }
    for (const [bit, value] of diffMissionBits(a.missionBits, b.missionBits)) {
        coalesced.push({ op: 'replace', path: ['missionBits', bit], value });
    }
    return coalesced.length > 0 ? coalesced : undefined;
}

function playerStateApplyDelta(state: PlayerState, delta: Patch[]): PlayerState {
    const isPlainRecord = (v: unknown): v is PlayerState =>
        Boolean(v) && typeof v === 'object' && !Array.isArray(v);
    if (!delta || delta.length === 0) {
        return isPlainRecord(state) ? withComputedFreeSpace(state) : state;
    }
    let hasMissionBitsPatch = false;
    for (let i = 0; i < delta.length; i++) {
        if (delta[i].path[0] === 'missionBits') {
            hasMissionBitsPatch = true;
            break;
        }
    }
    if (!hasMissionBitsPatch) {
        const applied = patchApplyDelta(state, delta);
        const result = isPlainRecord(applied) ? applied : state;
        return isPlainRecord(result) ? withComputedFreeSpace(result) : result;
    }
    const otherPatches: Patch[] = [];
    const bitPatches: Patch[] = [];
    for (let i = 0; i < delta.length; i++) {
        const patch = delta[i];
        if (patch.path[0] === 'missionBits') {
            bitPatches.push(patch);
        } else {
            otherPatches.push(patch);
        }
    }
    const applied = otherPatches.length > 0 ? patchApplyDelta(state, otherPatches) : state;
    const next = isPlainRecord(applied) ? applied : state;
    if (!isPlainRecord(next)) {
        return next;
    }
    let nextBits = Array.isArray(next.missionBits) ? next.missionBits : [];
    for (let i = 0; i < bitPatches.length; i++) {
        const patch = bitPatches[i];
        if (patch.path.length === 1 && Array.isArray(patch.value)) {
            nextBits = trimTrailingFalseBits(
                patch.value as Array<boolean | null | undefined>,
            );
        } else if (patch.path.length === 2 && typeof patch.path[1] === 'number') {
            setMissionBit(
                nextBits,
                patch.path[1],
                patch.op === 'remove' ? false : Boolean(patch.value),
            );
        }
    }
    next.missionBits = nextBits;
    return withComputedFreeSpace(next);
}

export const PlayerStatePlugin: Plugin = {
    name: 'PlayerStatePlugin',
    build(world) {
        world.addComponent(PlayerStateComponent);
        replicationPolicies.register(PlayerStateComponent, {
            codec: PlayerStateCodec,
            authority: 'entity-owner',
            allowOwnerRemoval: false,
            preserveOwnerLocalDelta: true,
            merge: mergeCombatPlayerState,
            projectStateForPeer: (encoded, context) =>
                projectPlayerStateForObserver(encoded, context.recipientEntity),
            filterDeltaForPeer: (encodedDelta, context) => {
                const sourceState = context.sourceEntity?.components
                    .get(PlayerStateComponent);
                return filterPlayerStateDeltaForObserver(
                    encodedDelta,
                    sourceState?.wingId,
                    context.recipientEntity,
                    sourceState?.missionBits,
                );
            },
        });
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }
        deltaMaker.addComponent(PlayerStateComponent, {
            componentType: PlayerStateCodec,
            deltaType: patchDeltaType,
            getDelta: playerStateGetDelta,
            applyDelta: playerStateApplyDelta,
        });
    },
};


/** Collects daily tribute from dominated planets. */
export function collectTribute(state: PlayerState, tributePerStellar = 1000): number {
    if (!state.dominatedStellars || state.dominatedStellars.length === 0) {
        return 0;
    }
    const totalTribute = state.dominatedStellars.length * tributePerStellar;
    state.credits += totalTribute;
    return totalTribute;
}

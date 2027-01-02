import * as t from 'io-ts';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { OutfitData } from 'novadatainterface/OutfitData';
import { ShipData } from 'novadatainterface/ShipData';
import { AmmoType, ammoOutfitIds } from 'novadatainterface/WeaponData';
import { Component } from 'nova_ecs/component';
import { BOUNDARY } from 'nova_ecs/datatypes/position';
import { Entity } from 'nova_ecs/entity';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { ReplicationMergeContext, replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';
import { assert, assertNever } from '../common/assert';
import { resourceId, sameResourceId } from '../common/resource_id';
import {
    getPersistentPlayerToken,
    normalizePlayerIdentityRealm,
} from '../communication/player_identity';
import {
    buyFuel,
    clampFuel,
    computeOutfitFuelCapacity,
    effectiveFuelCapacity,
    type FuelCapacityHull,
    isInhabitedStellar,
    isVellosHullId,
    refuelsOnLanding,
} from './fuel';
import {
    getVellosOutfitPurchaseRejection,
    hasCreateDartCapability,
    isVellosDartAmmoOutfitId,
    isVellosPersistentLicenseId,
    VELLOS_CREATE_DART_ID,
    VELLOS_CREATE_DART_INITIAL_CHARGES,
    VELLOS_DART_AMMO_OUTFIT_ID,
} from './vellos_disciplines';
import {
    ArmorComponent,
    computeLandedRepairedHealth,
    IonizationComponent,
    ShieldComponent,
} from './health_plugin';
import { NcbOperation, parseSetExpression } from './ncb';
import { applyOutfitPhysics, OutfitsState, OutfitsStateComponent } from './outfit_plugin';
import { makePlayerData, StoredPlayerData } from './player_data_projection';
import {
    type ActiveMission,
    type CargoHold,
    clonePlanetHangar,
    CombatBalance as Nonnegative, CombatCount as Count,
    type CombatResources, CombatResourcesCodec, createInitialPlayerState,
    type EscortContract,
    type PlanetHangar, planetHangarEqual,
    type PlayerState, PlayerStateComponent, type PlayerStorePort,
    PlayerStoreResource, toPersistentPlayerState,
} from './player_state';
import {
    applyEscortGradualRepair,
    barEscortHireTerms,
    type CargoBearingShip,
    type CargoModifyingOutfit,
    cloneEscortOutfits,
    cloneEscorts,
    computeFleetCargoCapacitySync,
    escortsEqual,
    extractMatchingStoredOutfits,
    loadFleetCargoCapacity,
    MAX_BAR_ESCORT_CANDIDATES,
    MAXIMUM_ESCORTS,
    resolveEscortOutfitsRecord,
    selectBarEscortShips,
    trimExcessNonMissionCargo,
} from './escort_terms';
import {
    cargoHoldsEqual,
    cloneCargoHolds,
    hasPendingServerDestruction as hasPendingServerDestructionInStore,
    mergeServerMissionProgress, recordServerHolds, recordServerMissionBits,
    recordServerStellarChanges, ServerReconciliationResource,
    ServerReconciliationStore, type StellarChange,
    takePlayerStateEcho as takePlayerStateEchoInStore,
    withPlayerStateOverrides as withState,
} from './server_reconciliation';
import {
    conquestFactionFromGovt,
    estimateHullCombatTier,
    isArenaMode,
    isConquestMode,
    isFfaMegaMode,
    playerConquestFaction,
} from './conquest_config';
import {
    canonicalMegaStellarKey,
    MEGA_SYSTEM_ID,
    resolveMegaAnyStellarPosition,
    resolveMegaSystemOrbitPositions,
    resolveMegaSystemStellarRoles,
} from './mega_system_layout';
import {
    applyMegaHubPlanetOverrides,
    isMegaHubCustomPlanetId,
    MEGA_HUB_CUSTOM_PLANET_IDS,
} from './mega_system_hubs';
import {
    addPlanetHangarTons,
    computeOutfitHangarDiscount,
    computeShipHangarDiscount,
    conquestStationBonusPercent,
    type ConquestAutoSellReport,
    conquestCommodityInfo,
    effectiveArenaOutfitPrice,
    effectiveArenaOutfitSellRefund,
    evaluateConquestLandingAutoSell,
    type HangarFabricationDiscount,
    isCloakOutfitData,
    isSpaceStationStellar,
    isStellarInhabited,
    isWormholeOrHypergateStellar,
    removePlanetHangarTons,
} from './conquest_cargo';
import {
    advanceConquestContracts,
    type ConquestContractCompletion,
} from './conquest_contracts';
import {
    type ConquestMatchController,
    resolveConquestMatchController,
} from './conquest_match';
import {
    type ArenaRealmMode,
    isArenaRealmMode,
    normalizeRealmMode,
    type RealmGameMode,
} from './realm';
import { ShipComponent, ShipType } from './ship_component';
import { Stat } from './stat';
import { isPlanetInSystem } from './system_variants';

export { type CombatResources, CombatResourcesCodec } from './player_state';

/** Extend the legacy explicit PlayerData whitelist without exposing store metadata. */
export function makePlayerDataWithCombatResources(uuid: string, stored: StoredPlayerData | undefined) {
    const data = makePlayerData(uuid, stored);
    const balance = (stored?.state as { combatResources?: CombatResources } | undefined)?.combatResources;
    if (data.playerState && balance && CombatResourcesCodec.is(balance)) {
        data.playerState.combatResources = copyCombatResources(balance);
    }
    return data;
}

export function copyCombatResources(value: CombatResources): CombatResources {
    return { ...value, ammo: { ...value.ammo } };
}

function evictOldest<K, V>(map: Map<K, V>, maxSize: number): void {
    while (map.size > maxSize) {
        const oldest = map.keys().next();
        if (oldest.done) break;
        map.delete(oldest.value);
    }
}

function projectStat(entity: Entity, component: Component<Stat>, value: number | undefined): void {
    if (value === undefined) return;
    const stat = entity.components.get(component);
    if (stat) stat.current = Math.min(stat.max, Math.max(0, value));
}

function resolveSystemIds(ids: unknown, systemLookup: unknown): readonly string[] {
    if (ids && typeof ids === 'object' && 'System' in ids && Array.isArray(ids.System)) {
        return ids.System as string[];
    }
    if (systemLookup instanceof Map) return [...systemLookup.keys()];
    if (systemLookup && typeof systemLookup === 'object' && 'map' in systemLookup && systemLookup.map instanceof Map) {
        return [...systemLookup.map.keys()];
    }
    return [];
}

// Filled from the weapon catalog, never from an owner's proposed inventory.
const ammoIds = new Set<string>();
export function bindCombatOwner(owner: string, authority: CombatAuthority): void {
    authority.ledger.bindOwner(owner, authority);
}
export function unbindCombatOwner(owner: string, expected?: CombatAuthority): void {
    if (expected === undefined) {
        return;
    }
    expected.ledger.unbindOwner(owner, expected);
}
export function hasCombatOwnerBinding(owner: string, ledger: CombatLedger): boolean {
    return ledger.hasOwnerBinding(owner);
}
export function registerCombatAmmoIds(ids: Iterable<string>): void { for (const id of ids) ammoIds.add(id); }
/** Whether the server ledger (not the owner) holds this outfit's count. */
export function isCombatAmmoId(id: string): boolean { return ammoIds.has(id); }
/** Hull stock for every ledger ammo id (and any stale bay-ammo keys), as a ship purchase or respawn resets it. */
export function resetAmmoToHullDefaults(balance: CombatResources, ship: { outfits: Record<string, number> }): void {
    const keys = new Set<string>([...ammoIds, ...Object.keys(balance.ammo)]);
    for (const id of keys) {
        balance.ammo[id] = Math.max(0, Math.floor(ship.outfits[id] ?? 0));
    }
}
function ownerWrite(context: ReplicationMergeContext): boolean {
    return context.localIsAdmin && !context.peerIsAdmin && context.source === context.owner;
}
function authorityFromWorld(
    world: ReplicationMergeContext['world'],
    owner: string,
): CombatAuthority | undefined {
    const store = world?.resources.get(PlayerStoreResource);
    return store ? ledgers.get(store)?.owners.get(owner) : undefined;
}
function reconciliationForOwner(
    store?: ServerReconciliationStore,
    authority?: CombatAuthority,
): ServerReconciliationStore | undefined {
    return store ?? authority?.ledger.reconciliation;
}
export function noteServerMissionBits(
    owner: string,
    changes: Iterable<readonly [number, boolean]>,
    store?: ServerReconciliationStore,
    authority?: CombatAuthority,
): void {
    recordServerMissionBits(
        owner,
        authority,
        changes,
        reconciliationForOwner(store, authority),
    );
}
export function noteServerStellarChanges(
    owner: string,
    changes: Iterable<StellarChange>,
    store?: ServerReconciliationStore,
    authority?: CombatAuthority,
): void {
    recordServerStellarChanges(
        owner,
        authority,
        changes,
        reconciliationForOwner(store, authority),
    );
}
export function hasPendingServerDestruction(
    owner: string,
    planetId: string,
    store?: ServerReconciliationStore,
    authority?: CombatAuthority,
): boolean {
    return hasPendingServerDestructionInStore(
        owner,
        planetId,
        reconciliationForOwner(store, authority),
    );
}
export function noteServerHolds(
    owner: string,
    holds: readonly CargoHold[],
    store?: ServerReconciliationStore,
    authority?: CombatAuthority,
): void {
    const cloned = cloneCargoHolds(holds);
    let existingRevision: number | undefined;
    if (authority && !authority.retired) {
        authority.state.holds = cloned;
        authority.holdsRevision = authority.balance.revision + 1;
        authority.commit();
        existingRevision = authority.balance.revision;
    }
    recordServerHolds(
        owner,
        authority,
        cloned,
        reconciliationForOwner(store, authority),
        existingRevision,
    );
}
export function takePlayerStateEcho(
    owner: string,
    store?: ServerReconciliationStore,
    authority?: CombatAuthority,
): boolean {
    return takePlayerStateEchoInStore(
        owner,
        reconciliationForOwner(store, authority),
    );
}

function mergeConquestAuthoritativeHolds(
    serverHolds: readonly CargoHold[],
    remoteHolds: readonly CargoHold[] | undefined,
): CargoHold[] {
    const merged = cloneCargoHolds(serverHolds);
    for (const hold of remoteHolds ?? []) {
        if (!hold.isMissionCargo || !Number.isFinite(hold.tons) || hold.tons <= 0) {
            continue;
        }
        const exists = merged.some(existing =>
            existing.isMissionCargo && existing.commodity === hold.commodity);
        if (!exists) {
            merged.push({
                commodity: hold.commodity,
                tons: Math.floor(hold.tons),
                isMissionCargo: true,
            });
        }
    }
    return merged;
}

const MAX_STORY_CLIENT_CREDIT_DELTA = 5_000_000;
const MAX_STORY_CREDITS = 2_000_000_000;

/**
 * Shared credit-authority rule used by both replicated `mergeCombatPlayerState`
 * and HTTP `CombatLedger.transact`:
 * - Arena modes (`conquestAuthoritative`) keep credits strictly server-authoritative.
 * - Story Co-op still settles Trade Center, Bar, and mission payouts client-side,
 *   so client-reported credits are accepted only when non-negative and within a
 *   bounded upward delta/ceiling (and never over a newer server revision/round reset).
 */
function resolveAuthoritativeClientCredits(
    authority: CombatAuthority,
    clientCredits: number,
    conquestAuthoritative: boolean,
    serverHasNewerRevision: boolean,
    serverHasRoundReset: boolean,
): { credits: number; overridden: boolean } {
    if (conquestAuthoritative || serverHasNewerRevision || serverHasRoundReset) {
        return {
            credits: authority.state.credits,
            overridden: clientCredits !== authority.state.credits,
        };
    }
    if (
        !Nonnegative.is(clientCredits)
        || clientCredits > MAX_STORY_CREDITS
        || clientCredits - authority.state.credits > MAX_STORY_CLIENT_CREDIT_DELTA
    ) {
        return {
            credits: authority.state.credits,
            overridden: true,
        };
    }
    return { credits: clientCredits, overridden: false };
}

export function mergeCombatPlayerState(local: PlayerState, remote: PlayerState,
    context: ReplicationMergeContext): PlayerState {
    if (!ownerWrite(context)) {
        // Never let an in-flight older-revision server delta (e.g. a fuel
        // scoop tick sent before landing) roll back a newer server-signed
        // CombatReceipt the owning client has already applied locally.
        const localRev = local.combatResources?.revision;
        const remoteRev = remote.combatResources?.revision;
        if (context.peerIsAdmin && context.localUuid === context.owner
            && localRev !== undefined && (remoteRev === undefined || remoteRev < localRev)) {
            return local;
        }
        return remote;
    }
    const remoteRevision = remote.combatResources?.revision;
    // A decrease is an intent relative to a server-issued fuel basis, consumed
    // once. Absolute min(local, remote) would erase transfers/refills when an
    // older client snapshot arrives; trusting the submitted basis would mint fuel.
    const authority = context.localEntity?.components.get(CombatAuthorityComponent)
        ?? authorityFromWorld(context.world, context.owner);
    const debit = authority ? authority.acceptOwnerFuel(remote) : 0;
    if (authority && debit > 0) {
        authority.balance.fuel = Math.max(0, authority.balance.fuel - debit);
        authority.commit();
    }
    const fuel = authority ? authority.publishedFuel : Math.max(0, (local.fuel ?? 0) - debit);
    const serverHasNewerRevision = Boolean(
        authority && remoteRevision !== undefined && remoteRevision < authority.balance.revision,
    );
    const authoritativeGameMode: RealmGameMode | undefined = authority
        ? normalizeRealmMode(authority.state.gameMode)
        : (local.gameMode !== undefined ? normalizeRealmMode(local.gameMode) : undefined);
    const conquestAuthoritative = Boolean(
        authority && isArenaMode(authoritativeGameMode),
    );
    const serverHasNewerHolds = Boolean(
        authority && authority.holdsRevision >= 0
        && (remoteRevision === undefined || remoteRevision < authority.holdsRevision),
    );
    const serverHasNewerEscorts = Boolean(
        authority && authority.escortsRevision >= 0
        && (remoteRevision === undefined || remoteRevision < authority.escortsRevision),
    );
    const serverHasRoundReset = Boolean(
        authority && authority.roundResetRevision !== undefined
        && (remoteRevision === undefined || remoteRevision < authority.roundResetRevision),
    );
    if (authority) {
        const seen = remoteRevision ?? -1;
        if (authority.lastRemoteRevision === undefined || seen > authority.lastRemoteRevision) {
            authority.lastRemoteRevision = seen;
        }
    }
    const reconciliation = context.world?.resources.get(ServerReconciliationResource)
        ?? authority?.ledger.reconciliation;
    if (authoritativeGameMode !== undefined && normalizeRealmMode(remote.gameMode) !== authoritativeGameMode) {
        reconciliation?.requestPlayerStateEcho(context.owner);
    }
    let authoritativeHolds: CargoHold[] | undefined;
    let authoritativeEscorts: EscortContract[] | undefined;
    let authoritativeCargoCapacity: number | undefined;
    let authoritativeGameDate: number | undefined;
    let authoritativeKills: number | undefined;
    let authoritativeInstalledOutfits: Record<string, number> | undefined;
    if (serverHasRoundReset) {
        authoritativeHolds = cloneCargoHolds(authority!.state.holds);
        authoritativeEscorts = cloneEscorts(authority!.state.escorts);
        authoritativeCargoCapacity = authority!.state.cargoCapacity;
        authoritativeGameDate = authority!.state.gameDate;
        authoritativeKills = authority!.state.kills ?? 0;
        if (isArenaMode(authority!.state)) {
            authoritativeInstalledOutfits = authority!.installedOutfitsRecord();
        }
        reconciliation?.requestPlayerStateEcho(context.owner);
    } else if (conquestAuthoritative) {
        authoritativeHolds = mergeConquestAuthoritativeHolds(authority!.state.holds, remote.holds);
        authoritativeEscorts = cloneEscorts(authority!.state.escorts);
        authoritativeCargoCapacity = authority!.state.cargoCapacity;
        authoritativeGameDate = authority!.state.gameDate;
        authoritativeKills = Math.max(local.kills ?? 0, authority!.state.kills ?? 0);
        authority!.state.kills = authoritativeKills;
        authoritativeInstalledOutfits = authority!.installedOutfitsRecord();
        if (
            !cargoHoldsEqual(remote.holds, authoritativeHolds)
            || !escortsEqual(remote.escorts, authoritativeEscorts)
            || remote.cargoCapacity !== authoritativeCargoCapacity
            || Math.floor(remote.gameDate ?? 0) !== Math.floor(authoritativeGameDate ?? 0)
            || (remote.kills ?? 0) !== authoritativeKills
        ) {
            reconciliation?.requestPlayerStateEcho(context.owner);
        }
    } else {
        if (serverHasNewerHolds) {
            authoritativeHolds = cloneCargoHolds(authority!.state.holds);
            if (!cargoHoldsEqual(remote.holds, authoritativeHolds)) {
                reconciliation?.requestPlayerStateEcho(context.owner);
            }
        }
        if (serverHasNewerEscorts) {
            authoritativeEscorts = cloneEscorts(authority!.state.escorts);
            authoritativeCargoCapacity = authority!.state.cargoCapacity;
            if (
                !escortsEqual(remote.escorts, authoritativeEscorts)
                || remote.cargoCapacity !== authoritativeCargoCapacity
            ) {
                reconciliation?.requestPlayerStateEcho(context.owner);
            }
        }
    }
    const authoritativePlanetHangar = authority
        ? clonePlanetHangar(authority.state.planetHangar)
        : clonePlanetHangar(local.planetHangar);
    if (!planetHangarEqual(remote.planetHangar, authoritativePlanetHangar)) {
        reconciliation?.requestPlayerStateEcho(context.owner);
    }
    let authoritativeCredits: number | undefined;
    if (authority) {
        const resolvedCredits = resolveAuthoritativeClientCredits(
            authority,
            remote.credits,
            conquestAuthoritative,
            serverHasNewerRevision,
            serverHasRoundReset,
        );
        if (resolvedCredits.overridden) {
            authoritativeCredits = resolvedCredits.credits;
            reconciliation?.requestPlayerStateEcho(context.owner);
        } else if (conquestAuthoritative || serverHasNewerRevision || serverHasRoundReset) {
            authoritativeCredits = resolvedCredits.credits;
        }
    } else if (isArenaMode(authoritativeGameMode)) {
        authoritativeCredits = local.credits;
    }
    const authoritativeLegalRecords = authority && (serverHasNewerRevision || serverHasRoundReset)
        ? { ...authority.state.legalRecords }
        : undefined;
    return mergeServerMissionProgress(local, withState(remote, {
        fuel,
        shipId: authority?.balance.shipId ?? local.shipId,
        ...(authoritativeGameMode !== undefined ? { gameMode: authoritativeGameMode } : {}),
        ...(authoritativeCredits !== undefined ? { credits: authoritativeCredits } : {}),
        ...(authoritativeLegalRecords !== undefined ? { legalRecords: authoritativeLegalRecords } : {}),
        ...(authoritativeKills !== undefined ? { kills: authoritativeKills } : {}),
        ...(serverHasRoundReset ? {
            activeMissions: [],
        } : {}),
        ...(authoritativeInstalledOutfits !== undefined ? { installedOutfits: authoritativeInstalledOutfits } : {}),
        ...(authoritativeHolds !== undefined ? { holds: authoritativeHolds } : {}),
        ...(authoritativeEscorts !== undefined ? { escorts: authoritativeEscorts } : {}),
        ...(authoritativeCargoCapacity !== undefined ? { cargoCapacity: authoritativeCargoCapacity } : {}),
        ...(authoritativeGameDate !== undefined ? { gameDate: authoritativeGameDate } : {}),
        planetHangar: authoritativePlanetHangar,
        combatResources: authority?.state.combatResources ?? local.combatResources,
    }), context.owner, remoteRevision, reconciliation);
}

export function mergeCombatOutfits(local: OutfitsState, remote: OutfitsState,
    context: ReplicationMergeContext): OutfitsState {
    if (!ownerWrite(context)) return remote;
    const authority = context.localEntity?.components.get(CombatAuthorityComponent)
        ?? authorityFromWorld(context.world, context.owner);
    if (
        authority?.roundResetRevision !== undefined
        && (authority.lastRemoteRevision === undefined
            || authority.lastRemoteRevision < authority.roundResetRevision)
    ) {
        const reconciliation = context.world?.resources.get(ServerReconciliationResource)
            ?? authority.ledger.reconciliation;
        reconciliation?.requestPlayerStateEcho(context.owner);
        return local;
    }
    if (authority && !authority.retired && isArenaMode(authority.state)) {
        // Arena outfits (weapons, upgrades, shields, cloak, licenses) are strictly
        // server-authoritative — never allow client deltas to inject unowned gear.
        const authOutfits = new Map<string, { count: number }>();
        for (const [id, count] of authority.authoritativeOutfitEntries()) {
            authOutfits.set(id, { count });
        }
        return authOutfits;
    }
    const result = new Map(remote);
    for (const id of ammoIds) {
        const held = local.get(id);
        if (held) result.set(id, { ...held });
        else result.delete(id);
    }
    return result;
}

/** Not serialized: opaque class instances are kept out of ECS patch cloning. */
export class CombatAuthority {
    constructor(readonly ledger: CombatLedger, readonly token: string,
        public balance: CombatResources, public state: PlayerState) {
        this._publishedFuel = balance.fuel;
        this.issuedFuel.set(
            this.fuelBasisKey(balance.revision, balance.fuelRevision ?? 0),
            { fuel: balance.fuel, spent: 0 },
        );
    }
    private _publishedFuel: number;
    get publishedFuel(): number {
        return this._publishedFuel;
    }
    retired = false;
    storeRevision?: number;
    /** Revision of the last server-authoritative cargo holds write, or -1 if none. */
    holdsRevision = -1;
    /** Revision of the last server-authoritative escort roster write, or -1 if none. */
    escortsRevision = -1;
    /** Revision of an admin full-round wipe; overrides stale client state until acknowledged. */
    roundResetRevision?: number;
    /** Server-authoritative counter incremented on landing, hull swap, or respawn to replenish bay counts. */
    bayResetEpoch = 0;
    /** Server-authoritative installed non-ammo outfit counts (prevents forged sells in Arena/Conquest). */
    readonly installedOutfits = new Map<string, number>();
    /** Highest combatResources.revision seen from the owning client's ECS writes. */
    lastRemoteRevision?: number;
    readonly receipts = new Map<string, CombatShopResult>();
    landed?: string;
    landedAt?: number;
    landedCanRepair?: boolean;
    landedMaxShield?: number;
    landedMaxArmor?: number;
    landedMaxIonization?: number;
    landedHullReplaced?: boolean;
    shield?: number;
    armor?: number;
    ionization?: number;
    maxShield?: number;
    maxArmor?: number;
    maxIonization?: number;
    /** Per-stat latches so each partially-repaired stat projects once on attachment without reverting live combat damage. */
    pendingShieldProjection = false;
    pendingArmorProjection = false;
    pendingIonizationProjection = false;
    position?: readonly [number, number];
    system?: string;
    /** Server-authoritative wall-clock expiry timestamps (ms) for planets denying docking due to port hostility. */
    readonly portHostileUntilByPlanet = new Map<string, number>();
    /** Monotonic counter incremented on explicit hostility clears (death, round reset, docking elsewhere). */
    portHostilityResetEpoch = 0;
    private readonly issuedFuel = new Map<string, { fuel: number; spent: number }>();

    private fuelBasisKey(revision: number, fuelRevision = 0): string {
        return `${revision}:${fuelRevision}`;
    }

    clearPortHostility(): void {
        if (this.portHostileUntilByPlanet.size > 0) {
            this.portHostileUntilByPlanet.clear();
        }
        this.portHostilityResetEpoch++;
    }

    clearPortHostilityExcept(keepPlanetId: string): void {
        for (const id of [...this.portHostileUntilByPlanet.keys()]) {
            if (!sameResourceId(id, keepPlanetId)) {
                this.portHostileUntilByPlanet.delete(id);
            }
        }
        // Always advance reset epoch when docking at a peaceful port so per-world
        // warnings and aggro from other planets are pruned on return to flight.
        this.portHostilityResetEpoch++;
    }

    activePortHostilePlanets(nowWallMs = Date.now()): Array<{ planetId: string; remainingMs: number }> {
        const result: Array<{ planetId: string; remainingMs: number }> = [];
        for (const [id, until] of this.portHostileUntilByPlanet) {
            if (until <= nowWallMs) {
                this.portHostileUntilByPlanet.delete(id);
                continue;
            }
            result.push({ planetId: id, remainingMs: until - nowWallMs });
        }
        return result;
    }

    setPortHostilePlanets(
        entries: ReadonlyArray<{ readonly planetId: string; readonly remainingMs: number }>,
        nowWallMs = Date.now(),
        scopedPlanetIds?: readonly string[],
    ): void {
        if (entries.length === 0 && !scopedPlanetIds) {
            if (this.portHostileUntilByPlanet.size > 0) {
                this.portHostileUntilByPlanet.clear();
            }
            return;
        }
        const activeIds: string[] = [];
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i]!;
            if (entry.remainingMs > 0) {
                activeIds.push(entry.planetId);
                this.portHostileUntilByPlanet.set(entry.planetId, nowWallMs + entry.remainingMs);
            }
        }
        for (const [existingId, until] of [...this.portHostileUntilByPlanet.entries()]) {
            if (until <= nowWallMs) {
                this.portHostileUntilByPlanet.delete(existingId);
                continue;
            }
            const inScope = !scopedPlanetIds
                || scopedPlanetIds.some(scopedId => sameResourceId(scopedId, existingId));
            if (inScope && !activeIds.some(activeId => sameResourceId(activeId, existingId))) {
                this.portHostileUntilByPlanet.delete(existingId);
            }
        }
    }

    portHostileRemainingMs(planetId: string, nowWallMs = Date.now()): number {
        let maxRemaining = 0;
        for (const [id, until] of this.portHostileUntilByPlanet) {
            if (until <= nowWallMs) {
                this.portHostileUntilByPlanet.delete(id);
                continue;
            }
            if (sameResourceId(id, planetId)) {
                const rem = until - nowWallMs;
                if (rem > maxRemaining) {
                    maxRemaining = rem;
                }
            }
        }
        return maxRemaining;
    }

    clearLandingState(): void {
        this.landed = undefined;
        this.landedAt = undefined;
        this.landedCanRepair = undefined;
        this.landedMaxShield = undefined;
        this.landedMaxArmor = undefined;
        this.landedMaxIonization = undefined;
        this.landedHullReplaced = false;
    }

    /**
     * When a pilot refreshes or reconnects straight into space while still marked
     * landed, credit the passive spaceport repair earned during the docked window
     * before clearing the landing state.
     */
    applyLandedRepairOnReconnect(nowMs = Date.now()): void {
        if (!this.landed || this.landedAt === undefined || this.landedHullReplaced || this.landedCanRepair === false) {
            return;
        }
        const hasTrackedHealth = this.shield !== undefined
            || this.armor !== undefined
            || this.ionization !== undefined;
        if (!hasTrackedHealth) {
            return;
        }
        const elapsedSec = Math.max(0, (nowMs - this.landedAt) / 1000);
        if (elapsedSec <= 0) {
            return;
        }
        const maxShield = Math.max(0, this.landedMaxShield ?? this.maxShield ?? 0);
        const maxArmor = Math.max(0, this.landedMaxArmor ?? this.maxArmor ?? 0);
        const maxIonization = Math.max(0, this.landedMaxIonization ?? this.maxIonization ?? 0);
        const repaired = computeLandedRepairedHealth({
            shield: this.shield ?? maxShield,
            maxShield,
            armor: this.armor ?? maxArmor,
            maxArmor,
            ionization: this.ionization ?? 0,
            maxIonization,
            elapsedSec,
        });
        if (repaired.complete) {
            delete this.shield;
            delete this.armor;
            delete this.ionization;
            this.clearPendingHealthProjection();
        } else {
            if (this.shield !== undefined) {
                this.shield = repaired.shield;
            }
            if (this.armor !== undefined) {
                this.armor = repaired.armor;
            }
            if (this.ionization !== undefined) {
                this.ionization = repaired.ionization;
            }
            this.armPendingHealthProjection();
        }
    }
    resetInstalledOutfits(
        outfits: Readonly<Record<string, number>> | Iterable<readonly [string, number]>,
    ): void {
        this.installedOutfits.clear();
        const entries = Symbol.iterator in Object(outfits)
            ? (outfits as Iterable<readonly [string, number]>)
            : Object.entries(outfits as Readonly<Record<string, number>>);
        for (const [id, raw] of entries) {
            if (ammoIds.has(id)) continue;
            if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
                this.installedOutfits.set(id, Math.floor(raw));
            }
        }
    }
    /**
     * Authoritative installed outfits + positive ammo counts tracked by this
     * authority. Used in Arena modes so client-writable OutfitsStateComponent
     * or HTTP request.outfits can never mint phantom cargo capacity.
     */
    authoritativeOutfitEntries(): Array<[string, number]> {
        const merged = new Map<string, number>(this.installedOutfits);
        for (const [ammoId, ammoCount] of Object.entries(this.balance.ammo)) {
            if (ammoCount > 0) {
                merged.set(ammoId, ammoCount);
            }
        }
        return [...merged.entries()];
    }
    installedOutfitsRecord(): Record<string, number> {
        const out: Record<string, number> = {};
        for (const [id, count] of this.installedOutfits) {
            if (Number.isSafeInteger(count) && count > 0) {
                out[id] = count;
            }
        }
        return out;
    }
    clearPendingHealthProjection(): void {
        this.pendingShieldProjection = false;
        this.pendingArmorProjection = false;
        this.pendingIonizationProjection = false;
    }
    armPendingHealthProjection(entity?: Entity): void {
        this.pendingShieldProjection = this.shield !== undefined
            && (!entity || !entity.components.has(ShieldComponent));
        this.pendingArmorProjection = this.armor !== undefined
            && (!entity || !entity.components.has(ArmorComponent));
        this.pendingIonizationProjection = this.ionization !== undefined
            && (!entity || !entity.components.has(IonizationComponent));
    }
    syncPendingHealth(entity: Entity): void {
        if (this.pendingShieldProjection && entity.components.has(ShieldComponent)) {
            projectStat(entity, ShieldComponent, this.shield);
            this.pendingShieldProjection = false;
        }
        if (this.pendingArmorProjection && entity.components.has(ArmorComponent)) {
            projectStat(entity, ArmorComponent, this.armor);
            this.pendingArmorProjection = false;
        }
        if (this.pendingIonizationProjection && entity.components.has(IonizationComponent)) {
            projectStat(entity, IonizationComponent, this.ionization);
            this.pendingIonizationProjection = false;
        }
    }

    advancePast(revision: number): void {
        this.issuedFuel.clear();
        this.balance.revision = Math.max(this.balance.revision, revision + 1);
        delete this.balance.fuelRevision;
        this.commit();
    }
    /**
     * Advance continuous in-memory fuel for server `canPay` checks. Never bumps
     * transactional `balance.revision` (so Spaceport transactions, Story Co-op
     * credit merges, and flight saves never see spurious revision mismatches).
     * When `publishBasis` is true (throttled), advances `_publishedFuel`,
     * increments `balance.fuelRevision`, and records a matching `issuedFuel`
     * basis without mutating older bases.
     */
    regenFuel(nextFuel: number, publishBasis = false): boolean {
        if (this.retired || this.landed || !Nonnegative.is(nextFuel) || nextFuel <= this.balance.fuel) {
            return false;
        }
        const prevKey = this.fuelBasisKey(this.balance.revision, this.balance.fuelRevision ?? 0);
        if (!this.issuedFuel.has(prevKey)) {
            this.issuedFuel.set(prevKey, { fuel: this._publishedFuel, spent: 0 });
        }
        this.balance.fuel = nextFuel;
        if (!publishBasis) {
            return false;
        }
        this._publishedFuel = nextFuel;
        this.state.fuel = nextFuel;
        const nextFuelRev = (this.balance.fuelRevision ?? 0) + 1;
        this.balance.fuelRevision = nextFuelRev;
        this.issuedFuel.set(
            this.fuelBasisKey(this.balance.revision, nextFuelRev),
            { fuel: nextFuel, spent: 0 },
        );
        evictOldest(this.issuedFuel, 256);
        this.state.combatResources = copyCombatResources(this.balance);
        return true;
    }
    /**
     * Drain continuous in-memory fuel on the server (e.g. active cloaking)
     * without bumping transactional `balance.revision`. When `publishBasis`
     * is true, advances `_publishedFuel` and `balance.fuelRevision` so clients
     * reconcile fuel smoothly without conflicting with spaceport receipts.
     */
    drainFuel(nextFuel: number, publishBasis = false): boolean {
        if (this.retired || this.landed || !Nonnegative.is(nextFuel) || nextFuel >= this.balance.fuel) {
            return false;
        }
        const prevKey = this.fuelBasisKey(this.balance.revision, this.balance.fuelRevision ?? 0);
        if (!this.issuedFuel.has(prevKey)) {
            this.issuedFuel.set(prevKey, { fuel: this._publishedFuel, spent: 0 });
        }
        this.balance.fuel = nextFuel;
        if (!publishBasis) {
            return false;
        }
        this._publishedFuel = nextFuel;
        this.state.fuel = nextFuel;
        const nextFuelRev = (this.balance.fuelRevision ?? 0) + 1;
        this.balance.fuelRevision = nextFuelRev;
        this.issuedFuel.set(
            this.fuelBasisKey(this.balance.revision, nextFuelRev),
            { fuel: nextFuel, spent: 0 },
        );
        evictOldest(this.issuedFuel, 256);
        this.state.combatResources = copyCombatResources(this.balance);
        return true;
    }
    acceptOwnerFuel(state: PlayerState): number {
        if (!Nonnegative.is(state.fuel)) return 0;
        const rev = state.combatResources?.revision;
        const fuelRev = state.combatResources?.fuelRevision ?? 0;
        const targetRev = rev ?? this.balance.revision;
        const key = this.fuelBasisKey(targetRev, fuelRev);
        if (typeof rev === 'number' && rev < this.balance.revision && !this.issuedFuel.has(key)) return 0;
        if (targetRev === this.balance.revision
            && fuelRev < (this.balance.fuelRevision ?? 0)
            && !this.issuedFuel.has(key)) {
            return 0;
        }
        const basis = this.issuedFuel.get(key);
        const baseFuel = basis?.fuel ?? this._publishedFuel;
        const spent = Math.max(0, baseFuel - state.fuel);
        const debit = Math.max(0, spent - (basis?.spent ?? 0));
        if (basis) basis.spent = Math.max(basis.spent, spent);
        else this.issuedFuel.set(key, { fuel: baseFuel, spent });
        return debit;
    }
    project(entity: Entity): void {
        if (this.retired) return;
        const state = entity.components.get(PlayerStateComponent);
        if (!state) return;
        const authMode = normalizeRealmMode(this.state.gameMode);
        if (state.gameMode !== authMode) {
            state.gameMode = authMode;
        }
        if (state.fuel !== this._publishedFuel) {
            state.fuel = this._publishedFuel;
        }
        if (state.shipId !== this.balance.shipId) {
            state.shipId = this.balance.shipId;
        }
        // A very short landing can be coalesced into an entity replacement
        // rather than a remove/add. Apply the approved hull even in that case.
        if (entity.components.has(ShipComponent)
            && entity.components.get(ShipComponent)?.id !== this.balance.shipId) {
            entity.components.set(ShipComponent, { id: this.balance.shipId });
        }
        const projected = state.combatResources;
        const projectedRev = projected?.revision ?? -1;
        if (!projected || projected.revision !== this.balance.revision
            || (projected.fuelRevision ?? 0) !== (this.balance.fuelRevision ?? 0)
            || projected.shipId !== this.balance.shipId || projected.fuel !== this._publishedFuel
            || Object.keys(projected.ammo).length !== Object.keys(this.balance.ammo).length
            || Object.entries(this.balance.ammo).some(([id, count]) => projected.ammo[id] !== count)) {
            state.combatResources = {
                ...copyCombatResources(this.balance),
                fuel: this._publishedFuel,
            };
            // A newer receipt also owns its credit debit. Do not attach its
            // revision to an old wallet and later persist that wallet as fresh.
            state.credits = this.state.credits;
            if (this.roundResetRevision !== undefined && projectedRev < this.roundResetRevision) {
                state.kills = this.state.kills ?? 0;
                state.activeMissions = [];
            }
            if (this.holdsRevision > projectedRev || isArenaMode(this.state)) {
                state.holds = cloneCargoHolds(this.state.holds);
            }
            if (this.escortsRevision > projectedRev || isArenaMode(this.state)) {
                state.escorts = cloneEscorts(this.state.escorts);
                state.cargoCapacity = this.state.cargoCapacity;
            }
        } else {
            if (isArenaMode(this.state) && !cargoHoldsEqual(state.holds, this.state.holds)) {
                state.holds = cloneCargoHolds(this.state.holds);
            }
            if (isArenaMode(this.state) && !escortsEqual(state.escorts, this.state.escorts)) {
                state.escorts = cloneEscorts(this.state.escorts);
            }
        }
        if ((isArenaMode(this.state) || this.escortsRevision > projectedRev)
            && state.cargoCapacity !== this.state.cargoCapacity) {
            state.cargoCapacity = this.state.cargoCapacity;
        }
        if (isArenaMode(this.state) && state.gameDate !== this.state.gameDate) {
            state.gameDate = this.state.gameDate;
        }
        if (isArenaMode(this.state)) {
            const authKills = Math.max(0, Math.floor(this.state.kills ?? 0));
            if (state.kills !== authKills) {
                state.kills = authKills;
            }
            const curInstalled = state.installedOutfits;
            let installedDiffers = curInstalled === undefined
                || Object.keys(curInstalled).length !== this.installedOutfits.size;
            if (!installedDiffers && curInstalled) {
                for (const [id, count] of this.installedOutfits) {
                    if (curInstalled[id] !== count) {
                        installedDiffers = true;
                        break;
                    }
                }
            }
            if (installedDiffers) {
                state.installedOutfits = this.installedOutfitsRecord();
            }
        }
        const outfits = entity.components.get(OutfitsStateComponent);
        if (outfits) {
            if (isArenaMode(this.state)) {
                const expected = new Map<string, number>(this.authoritativeOutfitEntries());
                let nonAmmoChanged = false;
                for (const [id] of [...outfits.entries()]) {
                    if (!expected.has(id)) {
                        outfits.delete(id);
                        if (!ammoIds.has(id)) {
                            nonAmmoChanged = true;
                        }
                    }
                }
                for (const [id, count] of expected) {
                    if (outfits.get(id)?.count !== count) {
                        outfits.set(id, { count });
                        if (!ammoIds.has(id)) {
                            nonAmmoChanged = true;
                        }
                    }
                }
                // Only replace the OutfitsStateComponent map reference when non-ammo
                // gear changed; ammo-only decrements mutate in place so firing missiles
                // does not trigger reactive ship/weapon providers or full-component relays.
                if (nonAmmoChanged) {
                    entity.components.set(OutfitsStateComponent, new Map(outfits));
                }
            } else {
                for (const [id, count] of Object.entries(this.balance.ammo)) {
                    if (count === 0) outfits.delete(id);
                    else if (outfits.get(id)?.count !== count) outfits.set(id, { count });
                }
            }
        }
        projectStat(entity, ShieldComponent, this.shield);
        if (entity.components.has(ShieldComponent)) this.pendingShieldProjection = false;
        projectStat(entity, ArmorComponent, this.armor);
        if (entity.components.has(ArmorComponent)) this.pendingArmorProjection = false;
        projectStat(entity, IonizationComponent, this.ionization);
        if (entity.components.has(IonizationComponent)) this.pendingIonizationProjection = false;
    }
    /** Observe only already-filtered gameplay state; also captures server
     * assistance/transfer/respawn mutations without retaining an ECS draft. */
    capture(entity: Entity, snapshotPlayer = true): void {
        if (this.retired) return;
        const state = entity.components.get(PlayerStateComponent);
        if (!state) return;
        if (state.currentSystem) {
            this.system = state.currentSystem;
            this.state.currentSystem = state.currentSystem;
        }
        if (state.combatResources?.revision !== this.balance.revision) {
            this.project(entity);
            return;
        }
        let changed = false;
        if (Nonnegative.is(state.fuel) && state.fuel !== this._publishedFuel) {
            this.balance.fuel = state.fuel;
            changed = true;
        }
        if (state.shipId !== this.balance.shipId) {
            // PlayerState merge prevents owner hull changes. Server recovery
            // is allowed to replace hull and its explicit stock inventory.
            this.balance.shipId = state.shipId;
            changed = true;
            const outfits = entity.components.get(OutfitsStateComponent);
            if (outfits) {
                for (const id of ammoIds) {
                    const count = outfits.get(id)?.count ?? 0;
                    if (Count.is(count) && count !== this.balance.ammo[id]) this.balance.ammo[id] = count;
                }
                this.resetInstalledOutfits(
                    [...outfits.entries()].map(([id, val]) => [id, val.count] as const),
                );
            }
        }
        const preservedGameMode = normalizeRealmMode(this.state.gameMode);
        const conquest = isArenaMode(preservedGameMode);
        const preservedHolds = conquest ? cloneCargoHolds(this.state.holds) : undefined;
        const preservedEscorts = conquest ? cloneEscorts(this.state.escorts) : undefined;
        const preservedGameDate = conquest ? this.state.gameDate : undefined;
        const preservedKills = conquest ? Math.max(this.state.kills ?? 0, state.kills ?? 0) : undefined;
        const effectiveEscorts = preservedEscorts ?? state.escorts;
        let preservedCargoCapacity = conquest ? this.state.cargoCapacity : undefined;
        if (conquest) {
            const cachedHull = this.ledger.gameData.data.Ship.getCached?.(this.balance.shipId);
            if (cachedHull) {
                const computed = computeFleetCargoCapacitySync(
                    cachedHull,
                    this.authoritativeOutfitEntries(),
                    effectiveEscorts,
                    id => {
                        const cached = this.ledger.gameData.data.Outfit.getCached?.(id);
                        if (!cached) {
                            void this.ledger.gameData.data.Outfit.get(id).catch(() => {});
                        }
                        return cached;
                    },
                    id => {
                        const cached = this.ledger.gameData.data.Ship.getCached?.(id);
                        if (!cached) {
                            void this.ledger.gameData.data.Ship.get(id).catch(() => {});
                        }
                        return cached;
                    },
                );
                if (computed.complete) {
                    preservedCargoCapacity = computed.total;
                }
            }
        }
        if (snapshotPlayer) {
            this.state = toPersistentPlayerState(state) as PlayerState;
            this.state.gameMode = preservedGameMode;
            this.state.fuel = this._publishedFuel;
            if (preservedHolds !== undefined) {
                this.state.holds = preservedHolds;
            }
            if (preservedEscorts !== undefined) {
                this.state.escorts = preservedEscorts;
            }
            if (preservedCargoCapacity !== undefined) {
                this.state.cargoCapacity = preservedCargoCapacity;
            }
            if (preservedGameDate !== undefined) {
                this.state.gameDate = preservedGameDate;
            }
            if (preservedKills !== undefined) {
                this.state.kills = preservedKills;
            }
            if (conquest) {
                this.state.installedOutfits = this.installedOutfitsRecord();
            }
        } else {
            // Hot combat checks only need scalar balances/context. Revalidating
            // and JSON-cloning every mission bit on every shot can stall ticks.
            this.state.gameMode = preservedGameMode;
            this.state.credits = state.credits;
            this.state.fuel = this._publishedFuel;
            this.state.shipId = state.shipId;
            this.state.currentSystem = state.currentSystem;
            if (preservedCargoCapacity !== undefined) {
                this.state.cargoCapacity = preservedCargoCapacity;
            }
        }
        const movement = entity.components.get(MovementStateComponent);
        if (movement) this.position = [movement.position.x, movement.position.y];
        this.syncPendingHealth(entity);
        const shield = entity.components.get(ShieldComponent);
        if (shield) {
            this.shield = Math.max(0, shield.current);
            this.maxShield = Math.max(0, shield.max);
        }
        const armor = entity.components.get(ArmorComponent);
        if (armor) {
            this.armor = Math.max(0, armor.current);
            this.maxArmor = Math.max(0, armor.max);
        }
        const ionization = entity.components.get(IonizationComponent);
        if (ionization) {
            this.ionization = Math.max(0, ionization.current);
            this.maxIonization = Math.max(0, ionization.max);
        }
        this.system = state.currentSystem;
        if (changed) this.commit();
        this.project(entity);
    }
    /**
     * Atomically replace the authoritative pilot hull (e.g. escape-pod recovery
     * back to the starting Shuttle on death) so subsequent `project()` ticks
     * and client reconciliations never revert `ShipComponent` to the dead hull.
     */
    replaceHull(
        hull: { id: string; fuelCapacity: number; outfits: Record<string, number> },
        nextState: Pick<PlayerState, 'cargoCapacity' | 'holds' | 'fuel' | 'activeMissions'>,
        effectiveFuelCap?: number,
    ): void {
        if (this.retired) return;
        const preservedVellos = isArenaMode(this.state)
            ? [...this.installedOutfits.entries()].filter(
                ([id, count]) => isVellosPersistentLicenseId(id) && count > 0,
            )
            : [];
        this.balance.shipId = hull.id;
        const resolvedFuelCap = effectiveFuelCap ?? effectiveFuelCapacity(hull, undefined, hull.id);
        this.balance.fuel = Math.max(0, nextState.fuel ?? resolvedFuelCap);
        resetAmmoToHullDefaults(this.balance, hull);
        this.resetInstalledOutfits(hull.outfits);
        for (const [id, count] of preservedVellos) {
            this.installedOutfits.set(id, count);
        }
        this.bayResetEpoch++;
        this.clearPortHostility();
        this.state.shipId = hull.id;
        this.state.cargoCapacity = nextState.cargoCapacity;
        this.state.holds = cloneCargoHolds(nextState.holds);
        this.state.activeMissions = structuredClone(nextState.activeMissions);
        this.holdsRevision = this.balance.revision + 1;
        if (isArenaMode(this.state) || (this.state.escorts && this.state.escorts.length > 0)) {
            this.escortsRevision = this.balance.revision + 1;
        }
        this.commit();
    }
    commit(): void {
        this._publishedFuel = this.balance.fuel;
        this.balance.revision++;
        delete this.balance.fuelRevision;
        this.state.fuel = this.balance.fuel;
        this.state.shipId = this.balance.shipId;
        if (isArenaMode(this.state)) {
            this.state.installedOutfits = this.installedOutfitsRecord();
        }
        this.state.combatResources = copyCombatResources(this.balance);
        this.issuedFuel.set(this.fuelBasisKey(this.balance.revision, 0), { fuel: this.balance.fuel, spent: 0 });
        evictOldest(this.issuedFuel, 256);
        this.ledger.persist(this);
    }
}

export const CombatAuthorityComponent = new Component<CombatAuthority>('CombatAuthority');
replicationPolicies.register(CombatAuthorityComponent, {
    codec: t.unknown as t.Type<CombatAuthority>, authority: 'local-only',
});
replicationPolicies.register(ShipComponent, {
    codec: ShipType, authority: 'entity-owner', allowOwnerRemoval: false,
    merge: (local, remote, context) =>
        ownerWrite(context) || local.id === remote.id ? local : remote,
});

/** Paid player shots fail closed until a server ledger is attached. */
export function canPay(entity: Entity, ammoType: AmmoType): boolean {
    const authority = entity.components.get(CombatAuthorityComponent);
    if (!authority || authority.retired || authority.landed) return false;
    authority.capture(entity, false);
    if (ammoType === 'unlimited') return true;
    if (ammoType[0] === 'energy') return Nonnegative.is(ammoType[1]) && authority.balance.fuel >= ammoType[1];
    return ammoOutfitIds(ammoType).some(id => (authority.balance.ammo[id] ?? 0) >= 1);
}
export function consumeShot(entity: Entity, ammoType: AmmoType): boolean {
    if (!canPay(entity, ammoType)) return false;
    const authority = entity.components.get(CombatAuthorityComponent);
    assert(authority, 'CombatAuthorityComponent must exist after canPay');
    if (ammoType === 'unlimited') return true;
    if (ammoType[0] === 'energy') authority.balance.fuel -= ammoType[1];
    else {
        const id = ammoOutfitIds(ammoType).find(ammoId => (authority.balance.ammo[ammoId] ?? 0) >= 1);
        if (id === undefined) return false;
        authority.balance.ammo[id]--;
    }
    authority.commit();
    authority.project(entity);
    return true;
}
/** The callback must be synchronous. Undefined/false means no shot, no debit. */
export function withCost<T>(entity: Entity, ammoType: AmmoType, fire: () => T | undefined): T | undefined {
    if (!canPay(entity, ammoType)) return undefined;
    const fired = fire();
    if (fired !== undefined && fired !== false) consumeShot(entity, ammoType);
    return fired;
}

/** The resource whose control-bit set expression granted a hull. */
export type ShipGrantSource = { kind: 'mission' | 'outfit'; id: string };

export const MAX_SHOP_BATCH_QUANTITY = 10_000;

export type CombatShopAction =
    | 'open' | 'close' | 'refuel' | 'buy' | 'sell' | 'ship' | 'recover' | 'sync' | 'grant' | 'sell_hangar' | 'hire_escort'
    | 'fleet_buy_ship' | 'fleet_sell_ship' | 'fleet_swap_flagship' | 'fleet_buy_outfit' | 'fleet_sell_outfit' | 'fleet_refill_ammo';

type CombatShopRequestBase = { planet: string; revision: number; state: PlayerState };
type FenceShopRequest =
    | (CombatShopRequestBase & { action: 'recover'; item?: string; escortId?: string; quantity?: number; resolveAction?: CombatShopAction })
    | (CombatShopRequestBase & { action: 'sync'; item?: string; escortId?: string; quantity?: number; resolveAction?: CombatShopAction });
type TransactShopRequest =
    | (CombatShopRequestBase & { action: 'open' | 'close' | 'refuel'; outfits?: Array<[string, number]> })
    | (CombatShopRequestBase & { action: 'buy' | 'sell'; item: string; quantity?: number; outfits?: Array<[string, number]> })
    | (CombatShopRequestBase & { action: 'ship' | 'hire_escort' | 'fleet_buy_ship' | 'fleet_sell_ship' | 'fleet_swap_flagship' | 'fleet_refill_ammo'; item: string; outfits?: Array<[string, number]> })
    | (CombatShopRequestBase & { action: 'fleet_buy_outfit' | 'fleet_sell_outfit'; item: string; escortId: string; quantity?: number; outfits?: Array<[string, number]> })
    | (CombatShopRequestBase & { action: 'sell_hangar'; item: string; quantity?: number })
    | (CombatShopRequestBase & { action: 'grant'; item: string; source: ShipGrantSource; outfits?: Array<[string, number]> });

export type CombatShopRequest = FenceShopRequest | TransactShopRequest;

function normalizeReceiptQuantity(
    action: CombatShopAction | undefined,
    quantity: number | undefined,
): number | undefined {
    if (quantity === undefined) return undefined;
    if ((action === 'buy' || action === 'sell' || action === 'fleet_buy_outfit' || action === 'fleet_sell_outfit') && quantity === 1) {
        return undefined;
    }
    return quantity;
}

function makeReceiptKey(
    revision: number,
    action: CombatShopAction,
    planet: string,
    item: string | undefined,
    quantity: number | undefined,
    escortId?: string,
): string {
    const normalizedQty = normalizeReceiptQuantity(action, quantity);
    if (escortId !== undefined) {
        return normalizedQty === undefined
            ? JSON.stringify([revision, action, planet, item, escortId])
            : JSON.stringify([revision, action, planet, item, escortId, normalizedQty]);
    }
    return normalizedQty === undefined
        ? JSON.stringify([revision, action, planet, item])
        : JSON.stringify([revision, action, planet, item, normalizedQty]);
}

export function isShipGrantSource(value: unknown): value is ShipGrantSource {
    const source = value as ShipGrantSource | undefined;
    return typeof source === 'object' && source !== null
        && (source.kind === 'mission' || source.kind === 'outfit')
        && typeof source.id === 'string' && source.id.length > 0 && source.id.length <= 64;
}

type ShipChange = Extract<NcbOperation, { type: 'changeShip' }>;

function findShipChange(operations: readonly NcbOperation[], shipId: string): ShipChange | undefined {
    for (const operation of operations) {
        if (operation.type === 'changeShip' && sameResourceId(resourceId(operation.id), shipId)) return operation;
        if (operation.type === 'randomChoice') {
            for (const choice of operation.choices) {
                const found = findShipChange(choice, shipId);
                if (found) return found;
            }
        }
    }
    return undefined;
}

/**
 * The C/E/H operator in a mission or outfit set expression that changes the
 * player's hull to `shipId` (EV Nova Bible, NCB set expressions), if any.
 */
export function grantedShipChange(expressions: readonly (string | undefined)[], shipId: string): ShipChange | undefined {
    for (const expression of expressions) {
        if (!expression?.trim()) continue;
        let operations: NcbOperation[];
        try { operations = parseSetExpression(expression); } catch { continue; }
        const found = findShipChange(operations, shipId);
        if (found) return found;
    }
    return undefined;
}

/** Apply a validated hull change to a combat balance. */
function applyShipChange(balance: CombatResources,
    ship: { id: string; fuelCapacity: number; outfits: Record<string, number> },
    change: Pick<ShipChange, 'includeDefaults' | 'resetNonPersistent'>,
    fuelCapacity = effectiveFuelCapacity(ship, undefined, ship.id)): void {
    balance.shipId = ship.id;
    balance.fuel = clampFuel(balance.fuel, fuelCapacity);
    if (!change.includeDefaults) return;
    // E adds the hull's default outfits to the current ones; H first clears
    // the non-persistent outfits, so ammunition becomes exactly the defaults.
    const keys = change.resetNonPersistent
        ? new Set<string>([...ammoIds, ...Object.keys(balance.ammo)])
        : ammoIds;
    for (const id of keys) {
        const stock = Math.max(0, Math.floor(ship.outfits[id] ?? 0));
        balance.ammo[id] = change.resetNonPersistent ? stock : (balance.ammo[id] ?? 0) + stock;
    }
}

export interface RepairedHealth {
    shield?: number;
    armor?: number;
    ionization?: number;
    complete?: boolean;
}

export type CombatShopResult = {
    balance: CombatResources;
    credits: number;
    landed?: string | null;
    resolved?: boolean;
    roundReset?: boolean;
    kills?: number;
    holds?: CargoHold[];
    escorts?: EscortContract[];
    cargoCapacity?: number;
    gameDate?: number;
    installedOutfits?: Record<string, number>;
    planetHangar?: PlanetHangar;
    soldHangarCredits?: number;
    appliedDiscount?: HangarFabricationDiscount;
    activeMissions?: ActiveMission[];
    autoSellReport?: ConquestAutoSellReport;
    contractCompletions?: ConquestContractCompletion[];
    repairedHealth?: RepairedHealth;
};

/** One ledger per PlayerStore, shared across rooms and retained while landed. */
export class CombatLedger {
    readonly records = new Map<string, CombatAuthority>();
    readonly owners = new Map<string, CombatAuthority>();
    readonly reconciliation = new ServerReconciliationStore();
    conquestMatchController?: ConquestMatchController;
    readonly arenaMatchControllers = new Map<ArenaRealmMode, ConquestMatchController>();
    private readonly loading = new Map<string, Promise<CombatAuthority>>();
    readonly ready: Promise<void>;
    constructor(readonly store: PlayerStorePort, readonly gameData: GameDataInterface) {
        this.ready = (async () => {
            const ids = await gameData.ids;
            const weapons = await Promise.all(ids.Weapon.map(id => gameData.data.Weapon.get(id)));
            registerCombatAmmoIds(weapons.flatMap(weapon => [...ammoOutfitIds(weapon.ammoType)]));
        })();
    }
    setArenaMatchController(realm: ArenaRealmMode, controller: ConquestMatchController): void {
        this.arenaMatchControllers.set(realm, controller);
        if (realm === 'conquest') {
            this.conquestMatchController = controller;
        }
    }
    resolveMatchController(gameMode?: unknown): ConquestMatchController {
        const mode = normalizeRealmMode(gameMode);
        if (isArenaRealmMode(mode)) {
            const controller = this.arenaMatchControllers.get(mode);
            if (controller) {
                return controller;
            }
        }
        return resolveConquestMatchController(this.conquestMatchController);
    }
    computeCargoCapacitySync(
        hull: CargoBearingShip,
        outfits: Iterable<readonly [string, number]>,
        resolvedOutfits?: ReadonlyMap<string, CargoModifyingOutfit>,
        escorts?: readonly EscortContract[],
        resolvedEscortShips?: ReadonlyMap<string, CargoBearingShip>,
    ): number {
        return computeFleetCargoCapacitySync(
            hull,
            outfits,
            escorts,
            id => resolvedOutfits?.get(id) ?? this.gameData.data.Outfit.getCached?.(id),
            id => resolvedEscortShips?.get(id) ?? this.gameData.data.Ship.getCached?.(id),
        ).total;
    }
    async loadCargoCapacity(
        hull: CargoBearingShip,
        outfits: Iterable<readonly [string, number]>,
        escorts?: readonly EscortContract[],
    ): Promise<number> {
        return loadFleetCargoCapacity(hull, outfits, escorts, this.gameData);
    }
    computeEffectiveFuelCapacitySync(
        hull: FuelCapacityHull,
        outfits: Iterable<readonly [string, number]>,
        resolvedOutfits?: ReadonlyMap<string, OutfitData>,
        enforceMassAndMax = false,
    ): number {
        const loaded: Array<readonly [OutfitData | undefined, number]> = [];
        for (const [id, count] of outfits) {
            if (!Number.isFinite(count) || count <= 0) continue;
            const data = resolvedOutfits?.get(id) ?? this.gameData.data.Outfit.getCached?.(id);
            loaded.push([data, count]);
        }
        return computeOutfitFuelCapacity(hull, loaded, {
            fallbackShipId: hull.id,
            enforceMassAndMax,
        });
    }
    async loadEffectiveFuelCapacity(
        hull: FuelCapacityHull,
        outfits: Iterable<readonly [string, number]>,
        enforceMassAndMax = false,
    ): Promise<number> {
        const entries = [...outfits].filter(([, count]) => Number.isFinite(count) && count > 0);
        const loaded = await Promise.all(entries.map(async ([id, count]) => {
            try {
                const data = await this.gameData.data.Outfit.get(id);
                return [data, count] as const;
            } catch {
                return [undefined, count] as const;
            }
        }));
        return computeOutfitFuelCapacity(hull, loaded, {
            fallbackShipId: hull.id,
            enforceMassAndMax,
        });
    }
    async loadHealthCaps(
        hull: {
            cargoCapacity?: number;
            outfits?: Record<string, number>;
            physics?: {
                shield?: number;
                armor?: number;
                ionization?: number;
                freeMass?: number;
                freeCargo?: number;
            };
        },
        outfits: Iterable<readonly [string, number]>,
    ): Promise<{ shield: number; armor: number; ionization: number }> {
        let shield = Math.max(0, hull.physics?.shield ?? 0);
        let armor = Math.max(0, hull.physics?.armor ?? 0);
        let ionization = Math.max(0, hull.physics?.ionization ?? 0);
        const entries = [...outfits].filter(([, count]) => Number.isFinite(count) && count > 0);
        const loaded = await Promise.all(entries.map(async ([id, count]) => {
            try {
                const outfit = await this.gameData.data.Outfit.get(id);
                return [id, outfit, Math.floor(count)] as const;
            } catch {
                return undefined;
            }
        }));
        const baseFreeMass = Math.max(0, hull.physics?.freeMass ?? 0);
        const maxCargoExpansion = Math.max(0, hull.cargoCapacity ?? hull.physics?.freeCargo ?? 0);
        let expandedMass = 0;
        for (const entry of loaded) {
            if (!entry) continue;
            const [id, outfit, rawCount] = entry;
            const freeMass = outfit.physics.freeMass ?? 0;
            if (!(freeMass < 0)) continue;
            const builtIn = Math.max(0, Math.floor(hull.outfits?.[id] ?? 0));
            const maxAllowed = outfit.max > 0 ? Math.max(outfit.max, builtIn) : Math.max(100, builtIn);
            expandedMass += Math.abs(freeMass) * Math.min(rawCount, maxAllowed);
        }
        let remainingFreeMass = baseFreeMass + Math.min(maxCargoExpansion, expandedMass);
        for (const entry of loaded) {
            if (!entry) continue;
            const [id, outfit, rawCount] = entry;
            const builtIn = Math.max(0, Math.floor(hull.outfits?.[id] ?? 0));
            const maxAllowed = outfit.max > 0 ? Math.max(outfit.max, builtIn) : Math.max(100, builtIn);
            let effectiveCount = Math.min(rawCount, maxAllowed);
            const outfitMass = outfit.physics.freeMass ?? 0;
            if (outfitMass > 0 && effectiveCount > builtIn) {
                const extraRequested = effectiveCount - builtIn;
                const extraAffordable = Math.max(0, Math.floor(remainingFreeMass / outfitMass));
                const extraGranted = Math.min(extraRequested, extraAffordable);
                remainingFreeMass -= extraGranted * outfitMass;
                effectiveCount = builtIn + extraGranted;
            }
            if (typeof outfit.physics.shield === 'number' && Number.isFinite(outfit.physics.shield)) {
                shield += outfit.physics.shield * effectiveCount;
            }
            if (typeof outfit.physics.armor === 'number' && Number.isFinite(outfit.physics.armor)) {
                armor += outfit.physics.armor * effectiveCount;
            }
            if (typeof outfit.physics.ionization === 'number' && Number.isFinite(outfit.physics.ionization)) {
                ionization += outfit.physics.ionization * effectiveCount;
            }
        }
        return {
            shield: Math.max(0, shield),
            armor: Math.max(0, armor),
            ionization: Math.max(0, ionization),
        };
    }
    bindOwner(owner: string, authority: CombatAuthority): void {
        this.owners.set(owner, authority);
    }
    unbindOwner(owner: string, expected: CombatAuthority | undefined): void {
        if (expected === undefined || this.owners.get(owner) !== expected) {
            return;
        }
        this.owners.delete(owner);
    }
    hasOwnerBinding(owner: string): boolean {
        return this.owners.has(owner);
    }
    getSync(token: string): CombatAuthority | undefined { return this.records.get(token); }
    get(token: string, initialRealm?: RealmGameMode): Promise<CombatAuthority> {
        const existing = this.records.get(token);
        if (existing) return Promise.resolve(existing);
        let loading = this.loading.get(token);
        if (!loading) {
            loading = this.initialize(token, initialRealm);
            this.loading.set(token, loading);
            void loading.catch(() => this.loading.delete(token));
        }
        return loading;
    }
    private async initialize(token: string, initialRealm?: RealmGameMode): Promise<CombatAuthority> {
        await this.ready;
        const stored = await this.store.get(token);
        // A pilot with no record yet starts from the server's new-pilot
        // template (the default chär) when the store provides one.
        const starting = (this.store as { startingState?: () => Promise<PlayerState> }).startingState;
        const state = (stored ?? (starting ? await starting.call(this.store) : createInitialPlayerState())) as PlayerState;
        // Server-authoritative realm pinning: any existing pilot record (including
        // legacy Story records with omitted gameMode) locks to normalizeRealmMode(stored.gameMode).
        // Only a brand-new never-persisted token adopts the server room's initialRealm.
        state.gameMode = stored !== undefined
            ? normalizeRealmMode(stored.gameMode)
            : normalizeRealmMode(initialRealm ?? state.gameMode);
        const saved = state.combatResources && CombatResourcesCodec.is(state.combatResources)
            ? state.combatResources
            : undefined;
        if (saved) {
            state.shipId = saved.shipId;
        }
        const hull = await this.gameData.data.Ship.get(state.shipId);
        const stock = new Map(Object.entries(hull.outfits).map(([id, count]) => [id, { count }]));
        const loadedOutfits = new Map<string, { count: number }>();
        const savedInstalledEntries: Array<[string, number]> | undefined =
            isArenaMode(state) && stored?.installedOutfits !== undefined
                ? Object.entries(stored.installedOutfits)
                    .filter(([, count]) => Count.is(count) && count > 0)
                    .map(([id, count]): [string, number] => [id, count])
                : undefined;
        const matchingStoredOutfits = savedInstalledEntries
            ?? extractMatchingStoredOutfits(stored?.ship, state.shipId);
        if (matchingStoredOutfits !== undefined) {
            for (const [id, count] of matchingStoredOutfits) {
                loadedOutfits.set(id, { count });
                if (!saved) {
                    stock.set(id, { count });
                }
            }
            if (isArenaMode(state) || (state.escorts && state.escorts.length > 0)) {
                const initCargoOutfits: Array<[string, number]> = [...matchingStoredOutfits];
                if (savedInstalledEntries !== undefined && saved) {
                    for (const [ammoId, ammoCount] of Object.entries(saved.ammo)) {
                        if (ammoCount > 0) initCargoOutfits.push([ammoId, ammoCount]);
                    }
                }
                state.cargoCapacity = await this.loadCargoCapacity(
                    hull,
                    initCargoOutfits,
                    state.escorts,
                );
            }
        } else if (isArenaMode(state) || (state.escorts && state.escorts.length > 0)) {
            state.cargoCapacity = await this.loadCargoCapacity(hull, Object.entries(hull.outfits), state.escorts);
        }
        let balance: CombatResources;
        if (saved && CombatResourcesCodec.is(saved)) {
            balance = copyCombatResources(saved);
        } else {
            const initFuelOutfits: Array<[string, number]> = matchingStoredOutfits !== undefined
                ? [...matchingStoredOutfits]
                : Object.entries(hull.outfits);
            const initFuelCap = await this.loadEffectiveFuelCapacity(
                hull,
                initFuelOutfits,
                !isArenaMode(state),
            );
            balance = {
                shipId: state.shipId,
                fuel: clampFuel(state.fuel ?? initFuelCap, initFuelCap),
                ammo: {},
                revision: 0,
            };
        }
        for (const id of ammoIds) {
            if (balance.ammo[id] === undefined) balance.ammo[id] = saved ? 0 : Math.max(0, Math.floor(stock.get(id)?.count ?? 0));
        }
        const authority = new CombatAuthority(this, token, balance, toPersistentPlayerState(state) as PlayerState);
        if (matchingStoredOutfits !== undefined) {
            authority.resetInstalledOutfits(matchingStoredOutfits);
        } else {
            authority.resetInstalledOutfits(hull.outfits);
        }
        if (isArenaMode(state)) {
            authority.state.installedOutfits = authority.installedOutfitsRecord();
        }
        if (isArenaMode(state) || state.holds.length > 0) {
            authority.holdsRevision = balance.revision + 1;
        }
        if (isArenaMode(state) || (state.escorts && state.escorts.length > 0)) {
            authority.escortsRevision = balance.revision + 1;
        }
        this.records.set(token, authority);
        authority.commit();
        return authority;
    }
    async startNewPilot(
        token: string,
        metadata: Pick<PlayerState, 'pilotName' | 'shipName' | 'gender'> & Partial<Pick<PlayerState, 'gameMode' | 'conquestFaction'>>,
    ): Promise<void> {
        assert(this.store.startNewPilot, 'Pilot replacement unavailable');
        const old = await this.get(token);
        old.retired = true;
        try { await this.store.startNewPilot(token, metadata); }
        catch (error) { old.retired = false; throw error; }
        this.records.delete(token);
        this.loading.delete(token);
        for (const [owner, authority] of [...this.owners]) {
            if (authority === old) {
                this.reconciliation.clear(owner);
                this.unbindOwner(owner, old);
            }
        }
        const fresh = await this.get(token);
        // Do not reuse old revision numbers: delayed old-pilot fuel intents
        // must not be interpreted against the new pilot's starting tank.
        fresh.advancePast(old.balance.revision);
    }
    persist(authority: CombatAuthority): void {
        if (authority.retired) return;
        const holdsToSave = authority.holdsRevision >= authority.balance.revision
            ? cloneCargoHolds(authority.state.holds)
            : undefined;
        const hangarToSave = isArenaMode(authority.state) || authority.state.planetHangar !== undefined
            ? clonePlanetHangar(authority.state.planetHangar)
            : undefined;
        const saveEscorts = isArenaMode(authority.state) || authority.escortsRevision >= authority.balance.revision;
        const escortsToSave = saveEscorts
            ? cloneEscorts(authority.state.escorts)
            : undefined;
        const cargoCapacityToSave = saveEscorts
            ? authority.state.cargoCapacity
            : undefined;
        const revision = this.store.saveCombatResources?.(
            authority.token,
            copyCombatResources(authority.balance),
            authority.state.credits,
            holdsToSave,
            hangarToSave,
            normalizeRealmMode(authority.state.gameMode),
            escortsToSave,
            cargoCapacityToSave,
            isArenaMode(authority.state) ? authority.state.gameDate : undefined,
            isArenaMode(authority.state) ? authority.installedOutfitsRecord() : undefined,
            isArenaMode(authority.state) ? Math.max(0, Math.floor(authority.state.kills ?? 0)) : undefined,
        );
        if (typeof revision === 'number') authority.storeRevision = revision;
    }
    async transact(token: string, request: CombatShopRequest): Promise<CombatShopResult> {
        // Do not initialize a pilot from an HTTP request or trust its balances.
        const authority = this.records.get(token) ?? await this.loading.get(token);
        assert(authority && !authority.retired && this.records.get(token) === authority, 'Player combat resources are not ready');
        // Recovery/sync is a synchronous fence: once acknowledged, no older open
        // or purchase can resume after an await and change the landing state.
        if (request.action === 'recover' || request.action === 'sync') {
            const fenceQty = normalizeReceiptQuantity(request.resolveAction, request.quantity);
            const fenceKey = fenceQty === undefined
                ? JSON.stringify([request.revision, request.action, request.planet, request.item, request.escortId, request.resolveAction])
                : JSON.stringify([request.revision, request.action, request.planet, request.item, request.escortId, request.resolveAction, fenceQty]);
            const receipt = authority.receipts.get(fenceKey);
            if (receipt) {
                return {
                    ...receipt,
                    balance: copyCombatResources(receipt.balance),
                    ...(receipt.escorts ? { escorts: cloneEscorts(receipt.escorts) } : {}),
                    ...(receipt.repairedHealth ? { repairedHealth: { ...receipt.repairedHealth } } : {}),
                };
            }
            assert(!authority.landed || authority.landed === request.planet, 'Landed elsewhere');
            if (request.action === 'recover') authority.clearLandingState();
            const resolved = request.resolveAction !== undefined && authority.receipts.has(
                makeReceiptKey(request.revision, request.resolveAction, request.planet, request.item, request.quantity, request.escortId));
            const wasRoundReset = authority.roundResetRevision !== undefined
                && request.revision < authority.roundResetRevision;
            authority.commit();
            const result: CombatShopResult = {
                balance: copyCombatResources(authority.balance), credits: authority.state.credits,
                landed: authority.landed ?? null, resolved,
                ...(wasRoundReset ? {
                    roundReset: true,
                    activeMissions: [],
                    kills: authority.state.kills ?? 0,
                } : {}),
                ...(isArenaMode(authority.state) || authority.holdsRevision >= 0
                    ? { holds: cloneCargoHolds(authority.state.holds) }
                    : {}),
                ...(isArenaMode(authority.state) || authority.escortsRevision >= 0
                    ? { escorts: cloneEscorts(authority.state.escorts) }
                    : {}),
                ...(isArenaMode(authority.state) || authority.escortsRevision >= 0
                    ? { cargoCapacity: authority.state.cargoCapacity }
                    : {}),
                ...(isArenaMode(authority.state) ? {
                    gameDate: authority.state.gameDate,
                    installedOutfits: authority.installedOutfitsRecord(),
                } : {}),
                ...(isArenaMode(authority.state) || authority.state.planetHangar !== undefined
                    ? { planetHangar: clonePlanetHangar(authority.state.planetHangar) }
                    : {}),
            };
            authority.receipts.set(fenceKey, result);
            evictOldest(authority.receipts, 128);
            return {
                ...result,
                balance: copyCombatResources(result.balance),
                ...(result.escorts ? { escorts: cloneEscorts(result.escorts) } : {}),
            };
        }

        const originalRevision = authority.balance.revision;
        const sanitizedState = toPersistentPlayerState(request.state) as PlayerState;
        const authoritativeGameMode = normalizeRealmMode(authority.state.gameMode);
        sanitizedState.gameMode = authoritativeGameMode;
        sanitizedState.shipId = authority.balance.shipId;
        const sanitizedOutfits = 'outfits' in request
            ? request.outfits?.map(([id, count]): [string, number] => [id, count]) : undefined;
        const requestItem = 'item' in request ? request.item : undefined;
        const requestEscortId = 'escortId' in request ? request.escortId : undefined;
        const requestQuantity = 'quantity' in request ? request.quantity : undefined;
        const key = makeReceiptKey(request.revision, request.action, request.planet, requestItem, requestQuantity, requestEscortId);
        const previous = authority.receipts.get(key);
        if (previous) {
            return {
                ...previous,
                balance: copyCombatResources(previous.balance),
                ...(previous.escorts ? { escorts: cloneEscorts(previous.escorts) } : {}),
                ...(previous.repairedHealth ? { repairedHealth: { ...previous.repairedHealth } } : {}),
            };
        }

        // Availability imports the mission runtime; load it at transaction
        // time rather than creating an outfit/provider initialization cycle.
        const { hasSpaceportService, isPurchaseAvailable } = await import('./availability_core');
        const { loadPlayerContribute } = await import('./player_contribute');
        const { activeCronIds } = await import('./cron_plugin');

        const isMegaMode = isFfaMegaMode(authoritativeGameMode);
        const rawPlanet = await this.gameData.data.Planet.get(request.planet);
        const planet = isMegaMode ? applyMegaHubPlanetOverrides(rawPlanet) : rawPlanet;
        const hull = await this.gameData.data.Ship.get(authority.balance.shipId);
        const shipItem = (request.action === 'ship' || request.action === 'grant' || request.action === 'fleet_buy_ship') && request.item
            ? await this.gameData.data.Ship.get(request.item) : undefined;

        const conquest = isArenaMode(authoritativeGameMode);
        const teamConquest = isConquestMode(authoritativeGameMode);
        if (conquest) {
            // Clamp Arena gameDate and kills before availability checks so a client
            // cannot spoof gameDate for BuyRandom rolls or reset kills to 0.
            sanitizedState.gameDate = Math.floor(authority.state.gameDate ?? 0);
            sanitizedState.kills = Math.max(0, Math.floor(authority.state.kills ?? 0));
        }
        let grant: ShipChange | undefined;
        if (request.action === 'grant') {
            assert(!conquest, 'Ship grants are unavailable in Arena modes');
            assert(shipItem && isShipGrantSource(request.source), 'Invalid ship grant');
            if (request.source.kind === 'mission') {
                const mission = await this.gameData.data.Mission?.get(request.source.id);
                assert(mission, 'Unknown grant source');
                const active = sanitizedState.activeMissions.some(entry => sameResourceId(entry.missionId, mission.id));
                assert(active || authority.landed, 'Grant source mission is not active');
                grant = grantedShipChange([mission.onAccept, mission.onRefuse, mission.onSuccess,
                    mission.onFailure, mission.onAbort, mission.onShipDone], shipItem.id);
            } else {
                const outfitSource = await this.gameData.data.Outfit.get(request.source.id);
                assert(authority.landed, 'Not landed');
                grant = grantedShipChange([outfitSource.onPurchase], shipItem.id);
            }
            assert(grant, 'Ship not granted by source');
        }

        const outfit = (request.action === 'buy' || request.action === 'sell'
            || request.action === 'fleet_buy_outfit' || request.action === 'fleet_sell_outfit') && request.item
            ? await this.gameData.data.Outfit.get(request.item) : undefined;
        const inventory = new Map<string, number>();
        if (sanitizedOutfits !== undefined) {
            assert(Array.isArray(sanitizedOutfits) && sanitizedOutfits.length <= 1024, 'Invalid shop inventory');
            for (const entry of sanitizedOutfits) {
                assert(Array.isArray(entry) && typeof entry[0] === 'string' && Count.is(entry[1]), 'Invalid shop inventory');
                if (entry[1] > 0) inventory.set(entry[0], entry[1]);
                else inventory.delete(entry[0]);
            }
        }
        for (const [id, count] of Object.entries(authority.balance.ammo)) {
            if (count > 0) inventory.set(id, count);
            else inventory.delete(id);
        }
        // In Arena modes, freeMass / maxGuns / maxTurrets / contribute MUST use
        // authoritative installed outfits + ammo, never untrusted client request.outfits.
        const effectiveShopInventory: ReadonlyArray<readonly [string, number]> = conquest
            ? authority.authoritativeOutfitEntries()
            : [...inventory];
        const installed = outfit ? await Promise.all(effectiveShopInventory.map(async ([id, count]) =>
            [await this.gameData.data.Outfit.get(id), count] as const)) : [];
        // oütf/shïp Require: the current authoritative hull plus the authoritative/reported
        // inventory, ränks and cröns form the Contribute.
        const contribute = shipItem || outfit ? await loadPlayerContribute(this.gameData, {
            shipId: authority.balance.shipId,
            outfits: new Map(effectiveShopInventory.map(([id, count]) => [id, { count }])),
            activeRanks: sanitizedState.activeRanks ?? [],
            activeCrons: activeCronIds({ crons: sanitizedState.crons ?? [] }),
        }) : undefined;
        const hireEscortShip = request.action === 'hire_escort' && request.item
            ? await this.gameData.data.Ship.get(request.item) : undefined;
        const authGameDate = Math.floor(authority.state.gameDate ?? 0);
        const clientGameDate = Math.floor(sanitizedState.gameDate ?? authGameDate);
        // In Arena modes, gameDate is strictly server-authoritative (incremented
        // on authoritative landing 'open' / jump), eliminating Bar reroll spoofing.
        const hireCheckDate = conquest ? authGameDate : clientGameDate;
        const eligibleBarEscortShips = request.action === 'hire_escort'
            ? await selectBarEscortShips(
                this.gameData,
                planet.id,
                { gameDate: hireCheckDate, gameMode: authoritativeGameMode },
                MAX_BAR_ESCORT_CANDIDATES,
                planet,
            )
            : undefined;

        const preloadedOutfits = new Map<string, OutfitData>();
        if (outfit) {
            preloadedOutfits.set(outfit.id, outfit);
        }
        for (const [data] of installed) {
            preloadedOutfits.set(data.id, data);
        }
        const outfitIdsToPreload = new Set<string>();
        for (const id of authority.installedOutfits.keys()) {
            if (!preloadedOutfits.has(id)) outfitIdsToPreload.add(id);
        }
        for (const [ammoId, ammoCount] of Object.entries(authority.balance.ammo)) {
            if (ammoCount > 0 && !preloadedOutfits.has(ammoId)) {
                outfitIdsToPreload.add(ammoId);
            }
        }
        if (!conquest && sanitizedOutfits !== undefined) {
            for (const id of inventory.keys()) {
                if (!preloadedOutfits.has(id)) outfitIdsToPreload.add(id);
            }
        }
        if (shipItem) {
            for (const id of Object.keys(shipItem.outfits)) {
                if (!preloadedOutfits.has(id)) outfitIdsToPreload.add(id);
            }
            if (shipItem.id === 'nova:175') {
                for (const id of ['nova:224', 'nova:336', 'nova:226']) {
                    if (!preloadedOutfits.has(id)) outfitIdsToPreload.add(id);
                }
            }
        }
        const preloadedEscortShips = new Map<string, ShipData>();
        if (hireEscortShip) {
            preloadedEscortShips.set(hireEscortShip.id, hireEscortShip);
        }
        if (shipItem) {
            preloadedEscortShips.set(shipItem.id, shipItem);
        }
        const escortShipIdsToPreload = new Set<string>();
        for (const contract of authority.state.escorts ?? []) {
            if (!preloadedEscortShips.has(contract.shipId)) escortShipIdsToPreload.add(contract.shipId);
            if (contract.outfits) {
                for (const id of Object.keys(contract.outfits)) {
                    if (!preloadedOutfits.has(id)) outfitIdsToPreload.add(id);
                }
            }
        }
        for (const contract of sanitizedState.escorts ?? []) {
            if (!preloadedEscortShips.has(contract.shipId)) escortShipIdsToPreload.add(contract.shipId);
            if (contract.outfits) {
                for (const id of Object.keys(contract.outfits)) {
                    if (!preloadedOutfits.has(id)) outfitIdsToPreload.add(id);
                }
            }
        }
        if (escortShipIdsToPreload.size > 0) {
            await Promise.all(
                [...escortShipIdsToPreload].map(async id => {
                    const data = await this.gameData.data.Ship.get(id).catch(() => undefined);
                    if (data) {
                        preloadedEscortShips.set(id, data);
                        for (const oid of Object.keys(data.outfits)) {
                            if (!preloadedOutfits.has(oid)) outfitIdsToPreload.add(oid);
                        }
                    }
                }),
            );
        }
        if (outfitIdsToPreload.size > 0) {
            // Preload outfit definitions before the atomic transaction fence so
            // post-action fleet cargo capacity and escort physics are synchronous.
            await Promise.all(
                [...outfitIdsToPreload].map(async id => {
                    const data = await this.gameData.data.Outfit.get(id).catch(() => undefined);
                    if (data) preloadedOutfits.set(id, data);
                }),
            );
        }
        // For fleet_refill_ammo, also preload mounted weapons' ammo outfits so refill is synchronous & atomic.
        const preloadedRefillAmmoOutfits = new Map<string, OutfitData>();
        if (request.action === 'fleet_refill_ammo') {
            const targetContract = (authority.state.escorts ?? sanitizedState.escorts ?? [])
                .find(c => c.id === request.item);
            const targetShip = targetContract ? preloadedEscortShips.get(targetContract.shipId) : undefined;
            const escortOutfitsRec = targetContract
                ? resolveEscortOutfitsRecord(targetContract, targetShip)
                : {};
            const weaponIds = new Set<string>();
            for (const [oid, count] of Object.entries(escortOutfitsRec)) {
                if (count <= 0) continue;
                const od = preloadedOutfits.get(oid);
                if (!od?.weapons) continue;
                for (const [wid, wCount] of Object.entries(od.weapons)) {
                    if (wCount > 0) weaponIds.add(wid);
                }
            }
            const weapons = await Promise.all([...weaponIds].map(wid =>
                this.gameData.data.Weapon.get(wid).catch(() => undefined),
            ));
            const ammoToLoad = new Set<string>();
            for (const w of weapons) {
                if (!w) continue;
                for (const aid of ammoOutfitIds(w.ammoType)) {
                    ammoToLoad.add(aid);
                }
            }
            await Promise.all([...ammoToLoad].map(async aid => {
                const od = preloadedOutfits.get(aid)
                    ?? await this.gameData.data.Outfit.get(aid).catch(() => undefined);
                if (od) {
                    preloadedOutfits.set(aid, od);
                    preloadedRefillAmmoOutfits.set(aid, od);
                }
            }));
        }
        // Compute contribute for fleet_buy_ship / fleet_buy_outfit / fleet_refill_ammo availability checks.
        const fleetContribute = (request.action === 'fleet_buy_ship'
            || request.action === 'fleet_buy_outfit'
            || request.action === 'fleet_refill_ammo') && !contribute
            ? await loadPlayerContribute(this.gameData, {
                shipId: authority.balance.shipId,
                outfits: new Map(effectiveShopInventory.map(([id, count]) => [id, { count }])),
                activeRanks: sanitizedState.activeRanks ?? [],
                activeCrons: activeCronIds({ crons: sanitizedState.crons ?? [] }),
            })
            : contribute;

        const outfitHealthCaps = (request.action === 'open' || request.action === 'close' || request.action === 'fleet_swap_flagship')
            && (conquest || sanitizedOutfits !== undefined)
            ? await this.loadHealthCaps(hull, conquest ? authority.authoritativeOutfitEntries() : inventory.entries())
            : undefined;

        const effectiveSystemId = authority.system ?? authority.state.currentSystem ?? sanitizedState.currentSystem;
        const system = (request.action === 'open' || request.action === 'sell_hangar'
            || (request.action === 'close' && isMegaMode))
            ? await this.gameData.data.System.get(effectiveSystemId).catch(() => undefined)
            : undefined;
        const systemIds = resolveSystemIds(await this.gameData.ids, this.gameData.data.System);

        const isMegaPortAction = (request.action === 'open' || request.action === 'sell_hangar' || request.action === 'close')
            && isMegaMode
            && Boolean(system?.planets);
        let megaActivePlanetIds: string[] | undefined;
        let megaResolvedOrbits: Map<string, [number, number]> | undefined;
        let megaResolvedRoles: ReturnType<typeof resolveMegaSystemStellarRoles> | undefined;
        let megaPlanetNames: Map<string, string> | undefined;
        if (isMegaPortAction && system?.planets) {
            const loadedStellars = await Promise.all(
                system.planets.map(async pid => {
                    const pd = sameResourceId(pid, planet.id)
                        ? planet
                        : await this.gameData.data.Planet.get(pid)
                            .then(raw => applyMegaHubPlanetOverrides(raw))
                            .catch(() => undefined);
                    return {
                        id: pid,
                        flags: pd?.flags,
                        flags2: pd?.flags2,
                        canLand: pd?.canLand,
                        inhabited: pd?.inhabited,
                        name: pd?.name,
                    };
                }),
            );
            const filteredStellars = loadedStellars.filter(s => !isWormholeOrHypergateStellar(s));
            const seenIds = new Set(filteredStellars.map(s => s.id));
            const seenKeys = new Set<string>();
            for (const s of filteredStellars) {
                const k = canonicalMegaStellarKey(s.id, s.name);
                if (k) {
                    seenKeys.add(k);
                }
            }
            if (sameResourceId(system.id, MEGA_SYSTEM_ID)) {
                const customHubCandidates = [...MEGA_HUB_CUSTOM_PLANET_IDS, 'conquest:sol_mars'];
                for (const customId of customHubCandidates) {
                    if (seenIds.has(customId)) {
                        continue;
                    }
                    const customPd = sameResourceId(customId, planet.id)
                        ? planet
                        : await this.gameData.data.Planet.get(customId)
                            .then(raw => applyMegaHubPlanetOverrides(raw))
                            .catch(() => undefined);
                    if (!customPd) {
                        continue;
                    }
                    const k = canonicalMegaStellarKey(customId, customPd.name);
                    if (k && seenKeys.has(k)) {
                        continue;
                    }
                    filteredStellars.push({
                        id: customId,
                        flags: customPd.flags,
                        flags2: customPd.flags2,
                        canLand: customPd.canLand,
                        inhabited: customPd.inhabited,
                        name: customPd.name,
                    });
                    seenIds.add(customId);
                    if (k) {
                        seenKeys.add(k);
                    }
                }
            }
            megaActivePlanetIds = filteredStellars.map(s => s.id);
            megaResolvedOrbits = resolveMegaSystemOrbitPositions(filteredStellars);
            megaResolvedRoles = resolveMegaSystemStellarRoles(filteredStellars);
            megaPlanetNames = new Map<string, string>();
            for (const s of filteredStellars) {
                if (s.name) {
                    megaPlanetNames.set(s.id, s.name);
                }
            }
        }
        const planetInSystem = request.action === 'open' && !(isMegaMode && isWormholeOrHypergateStellar(planet))
            ? (await isPlanetInSystem(planet.id, system, this.gameData.data.System, systemIds)
                || Boolean(isMegaMode
                    && system
                    && sameResourceId(system.id, MEGA_SYSTEM_ID)
                    && isMegaHubCustomPlanetId(planet.id)
                    && megaActivePlanetIds?.some(pid => sameResourceId(pid, planet.id))))
            : false;

        // No await is allowed below this point. Recheck after the FINAL catalog
        // read, including System.get: a close/recovery may have run meanwhile.
        assert(!authority.retired && this.records.get(token) === authority, 'Pilot session replaced');
        const completed = authority.receipts.get(key);
        if (completed) {
            return {
                ...completed,
                balance: copyCombatResources(completed.balance),
                ...(completed.escorts ? { escorts: cloneEscorts(completed.escorts) } : {}),
                ...(completed.repairedHealth ? { repairedHealth: { ...completed.repairedHealth } } : {}),
            };
        }
        assert(authority.balance.revision === originalRevision && request.revision === originalRevision, 'Stale combat transaction');

        const clientStateRev = sanitizedState.combatResources?.revision ?? -1;
        const serverHasNewerRevision = clientStateRev < authority.balance.revision;
        const serverHasNewerEscorts = authority.escortsRevision >= 0
            && clientStateRev < authority.escortsRevision;
        const activeEscorts = (conquest || serverHasNewerEscorts)
            ? cloneEscorts(authority.state.escorts)
            : cloneEscorts(sanitizedState.escorts);
        let credits = resolveAuthoritativeClientCredits(
            authority,
            sanitizedState.credits,
            conquest,
            serverHasNewerRevision,
            false,
        ).credits;
        assert(Nonnegative.is(credits), 'Invalid credits');
        const requireLanded = () => assert(authority.landed === planet.id, 'Not landed');
        const authoritativeHangar = clonePlanetHangar(authority.state.planetHangar);
        let autoSellReport: ConquestAutoSellReport | undefined;
        let contractCompletions: ConquestContractCompletion[] | undefined;
        let updatedActiveMissions: ActiveMission[] | undefined;
        let repairedHealth: RepairedHealth | undefined;
        let soldHangarCredits: number | undefined;
        let appliedDiscount: HangarFabricationDiscount | undefined;
        let authoritativeHoldsChanged = false;
        let hangarChanged = false;
        let escortsChanged = false;

        switch (request.action) {
            case 'grant':
                assert(shipItem && grant, 'Invalid ship grant');
                // No credits change: a control-bit hull change is not a sale.
                if (grant.resetNonPersistent) {
                    authority.resetInstalledOutfits(grant.includeDefaults ? shipItem.outfits : {});
                } else if (grant.includeDefaults) {
                    for (const [id, raw] of Object.entries(shipItem.outfits)) {
                        if (ammoIds.has(id)) continue;
                        if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
                            authority.installedOutfits.set(
                                id,
                                (authority.installedOutfits.get(id) ?? 0) + Math.floor(raw),
                            );
                        }
                    }
                }
                applyShipChange(
                    authority.balance,
                    shipItem,
                    grant,
                    this.computeEffectiveFuelCapacitySync(
                        shipItem,
                        authority.authoritativeOutfitEntries(),
                        preloadedOutfits,
                    ),
                );
                authority.bayResetEpoch++;
                delete authority.shield;
                delete authority.armor;
                delete authority.ionization;
                authority.maxShield = undefined;
                authority.maxArmor = undefined;
                authority.maxIonization = undefined;
                authority.clearPendingHealthProjection();
                if (authority.landed) {
                    authority.landedHullReplaced = true;
                }
                break;
            case 'open': {
                // Destruction is per pilot: the owner's own record, plus any
                // destruction the server recorded that it has not seen yet.
                // Check every owner bound to this authority so a dual-connection
                // same-token reconnect never shadows pending destruction.
                let pendingServerDestruction = false;
                for (const [owner, candidate] of this.owners) {
                    if (candidate === authority
                        && hasPendingServerDestruction(owner, planet.id, this.reconciliation, authority)) {
                        pendingServerDestruction = true;
                        break;
                    }
                }
                const destroyed = sanitizedState.destroyedStellars?.some(id => sameResourceId(id, planet.id))
                    || pendingServerDestruction;
                assert(!destroyed, `${planet.name || planet.id} has been destroyed`);
                assert(planet.canLand && planetInSystem,
                    `Not at this spaceport (planet: ${planet.id} (${planet.name || 'unknown'}), current system: ${system?.id} (${system?.name || 'unknown'}))`);
                if (conquest) {
                    const megaInhabited = megaResolvedRoles?.get(planet.id)?.inhabited;
                    const inhabitedForArena = megaInhabited ?? isInhabitedStellar(planet);
                    assert(inhabitedForArena, `${planet.name || planet.id} has no usable spaceport`);
                    const hostileRemainingMs = authority.portHostileRemainingMs(planet.id, Date.now());
                    assert(
                        hostileRemainingMs <= 0,
                        `${planet.name || planet.id} Port Control denies landing — security hostile (${Math.ceil(hostileRemainingMs / 1000)}s)`,
                    );
                }
                if (authority.position && planet.position) {
                    const megaOrbitPos = megaResolvedOrbits?.get(planet.id)
                        ?? (isMegaMode
                            ? resolveMegaAnyStellarPosition(planet.id, megaResolvedOrbits, megaPlanetNames)
                            : undefined);
                    const effectivePlanetPos = megaOrbitPos ?? planet.position;
                    const dx = Math.abs(authority.position[0] - effectivePlanetPos[0]);
                    const dy = Math.abs(authority.position[1] - effectivePlanetPos[1]);
                    assert(Math.hypot(Math.min(dx, BOUNDARY * 2 - dx), Math.min(dy, BOUNDARY * 2 - dy)) <= 750, 'Too far from spaceport');
                }
                const debit = authority.acceptOwnerFuel(sanitizedState);
                authority.balance.fuel = Math.max(0, authority.balance.fuel - debit);
                const openWallMs = Date.now();
                authority.landed = planet.id;
                authority.clearPortHostilityExcept(planet.id);
                authority.landedAt = openWallMs;
                authority.landedCanRepair = megaResolvedRoles?.get(planet.id)?.inhabited ?? isInhabitedStellar(planet);
                authority.landedHullReplaced = false;
                authority.bayResetEpoch++;
                // Anchor every accompanying escort (and refresh any escort already docked at
                // this planet after retreating) so repairs proceed strictly gradually at 25%/s
                // — zero free dock-undock full heals!
                for (const escort of activeEscorts) {
                    const esShip = preloadedEscortShips.get(escort.shipId);
                    const esOutfitsRec = resolveEscortOutfitsRecord(escort, esShip);
                    const esLoaded: Array<readonly [OutfitData, number]> = [];
                    for (const [oid, count] of Object.entries(esOutfitsRec)) {
                        const od = preloadedOutfits.get(oid);
                        if (od && count > 0) esLoaded.push([od, count]);
                    }
                    const esPhys = esShip
                        ? (esLoaded.length > 0 ? applyOutfitPhysics(esShip.physics, esLoaded) : esShip.physics)
                        : undefined;
                    if (!escort.dockedAtPlanetId) {
                        escort.dockedAtPlanetId = planet.id;
                        escort.dockedAtMs = openWallMs;
                        if (esPhys) {
                            escort.maxShield = Math.max(0, escort.maxShield ?? esPhys.shield);
                            escort.maxArmor = Math.max(0, escort.maxArmor ?? esPhys.armor);
                        }
                        escortsChanged = true;
                    } else if (sameResourceId(escort.dockedAtPlanetId, planet.id)) {
                        if (authority.landedCanRepair && escort.dockedAtMs !== undefined && esPhys) {
                            const elapsedSec = Math.max(0, (openWallMs - escort.dockedAtMs) / 1000);
                            applyEscortGradualRepair(escort, esPhys.shield, esPhys.armor, elapsedSec);
                        }
                        escort.dockedAtMs = openWallMs;
                        escortsChanged = true;
                    }
                }
                authority.landedMaxShield = Math.max(
                    0,
                    authority.maxShield ?? outfitHealthCaps?.shield ?? hull.physics?.shield ?? 0,
                );
                authority.landedMaxArmor = Math.max(
                    0,
                    authority.maxArmor ?? outfitHealthCaps?.armor ?? hull.physics?.armor ?? 0,
                );
                authority.landedMaxIonization = Math.max(
                    0,
                    authority.maxIonization ?? outfitHealthCaps?.ionization ?? hull.physics?.ionization ?? 0,
                );
                authority.system = system?.id;
                if (
                    authority.shield !== undefined
                    || authority.armor !== undefined
                    || authority.ionization !== undefined
                ) {
                    repairedHealth = {
                        ...(authority.shield !== undefined ? { shield: authority.shield } : {}),
                        ...(authority.armor !== undefined ? { armor: authority.armor } : {}),
                        ...(authority.ionization !== undefined ? { ionization: authority.ionization } : {}),
                    };
                }

                if (conquest) {
                    // Base Arena landing payout on the server-authoritative wallet
                    // so server-awarded kill bounties or capture bonuses are never lost.
                    credits = authority.state.credits;
                    const faction = teamConquest
                        ? conquestFactionFromGovt(
                            playerConquestFaction(sanitizedState, authority.balance.shipId),
                        )
                        : undefined;
                    let landedIsStation = isSpaceStationStellar(planet);
                    let landedInhabited = isStellarInhabited(planet);
                    if (megaResolvedRoles) {
                        const role = megaResolvedRoles.get(planet.id);
                        if (role) {
                            landedIsStation = role.isStation;
                            landedInhabited = role.inhabited;
                        }
                    }
                    const matchController = this.resolveMatchController(authoritativeGameMode);
                    const inhabitedMegaPorts: string[] = [];
                    if (megaResolvedRoles && megaActivePlanetIds) {
                        for (const pid of megaActivePlanetIds) {
                            const role = megaResolvedRoles.get(pid);
                            if (role && role.inhabited && role.canLand) {
                                inhabitedMegaPorts.push(pid);
                                matchController.registerMarketPort(pid);
                            }
                        }
                    }
                    const nowMs = Date.now();
                    const landedMegaPosition = isMegaMode
                        ? resolveMegaAnyStellarPosition(planet.id, megaResolvedOrbits, megaPlanetNames)
                        : undefined;
                    const evalResult = evaluateConquestLandingAutoSell({
                        holds: authority.state.holds,
                        landedPlanetId: planet.id,
                        landedPlanetName: planet.name,
                        landedSystemId: effectiveSystemId,
                        landedSystemPlanets: megaActivePlanetIds ?? system?.planets,
                        faction,
                        landedIsStation,
                        landedInhabited,
                        isMegaSystem: isMegaMode,
                        landedPosition: landedMegaPosition,
                        resolveOriginPosition: isMegaMode
                            ? (oid) => resolveMegaAnyStellarPosition(oid, megaResolvedOrbits, megaPlanetNames)
                            : undefined,
                        resolveOriginName: isMegaMode
                            ? (oid) => megaPlanetNames?.get(oid)
                            : undefined,
                        storeRaresInHangar: true,
                        marketMultiplierForCommodity: (commodity) =>
                            matchController.getMarketMultiplier(planet.id, commodity, nowMs),
                    });
                    if (evalResult.report.storedHangarItems && evalResult.report.storedHangarItems.length > 0) {
                        for (const stored of evalResult.report.storedHangarItems) {
                            addPlanetHangarTons(authoritativeHangar, planet.id, stored.commodity, stored.tons);
                        }
                        hangarChanged = true;
                    }
                    if (evalResult.report.totalTonsSold > 0) {
                        const competingPorts = (inhabitedMegaPorts.length > 0 ? inhabitedMegaPorts : system?.planets)?.filter(
                            pid => !sameResourceId(pid, planet.id),
                        );
                        for (const soldItem of evalResult.report.soldItems) {
                            if (soldItem.provenanceTier === 'local_oversupply') {
                                continue;
                            }
                            matchController.recordMarketDelivery(
                                planet.id,
                                soldItem.commodity,
                                soldItem.tons,
                                nowMs,
                                competingPorts,
                            );
                        }
                    }
                    credits += evalResult.report.totalCredits;
                    sanitizedState.holds = evalResult.remainingHolds;
                    authoritativeHoldsChanged = true;
                    const deliveredTons = evalResult.report.totalTonsSold + (evalResult.report.totalTonsStored ?? 0);
                    if (teamConquest && deliveredTons > 0) {
                        sanitizedState.credits = credits;
                        const completedContracts = advanceConquestContracts(
                            sanitizedState,
                            { kind: 'ore', tons: deliveredTons },
                            true,
                        );
                        credits = sanitizedState.credits;
                        updatedActiveMissions = structuredClone(sanitizedState.activeMissions);
                        if (completedContracts.length > 0) {
                            contractCompletions = completedContracts;
                            for (const c of completedContracts) {
                                matchController.addWarScore(c.faction, c.warScoreReward, nowMs);
                            }
                        }
                    }
                    if (
                        evalResult.report.soldItems.length > 0
                        || (evalResult.report.storedHangarItems?.length ?? 0) > 0
                        || evalResult.report.heldOriginItems.length > 0
                        || (evalResult.report.uninhabited && authority.state.holds.some(h => !h.isMissionCargo && h.tons > 0))
                    ) {
                        autoSellReport = evalResult.report;
                    }
                }
                break;
            }
            case 'close': {
                assert(authority.landed === planet.id || !authority.landed, 'Not landed');
                const hasTrackedHealth = authority.shield !== undefined
                    || authority.armor !== undefined
                    || authority.ionization !== undefined;
                const canRepairOnClose = megaResolvedRoles?.get(planet.id)?.inhabited ?? isInhabitedStellar(planet);
                if (canRepairOnClose && !authority.landedHullReplaced && authority.landedAt !== undefined && hasTrackedHealth) {
                    const elapsedSec = Math.max(0, (Date.now() - authority.landedAt) / 1000);
                    const landedMaxShield = Math.max(0, authority.landedMaxShield ?? hull.physics?.shield ?? 0);
                    const landedMaxArmor = Math.max(0, authority.landedMaxArmor ?? hull.physics?.armor ?? 0);
                    const landedMaxIonization = Math.max(0, authority.landedMaxIonization ?? hull.physics?.ionization ?? 0);
                    const maxShield = outfitHealthCaps
                        ? Math.min(landedMaxShield, outfitHealthCaps.shield)
                        : landedMaxShield;
                    const maxArmor = outfitHealthCaps
                        ? Math.min(landedMaxArmor, outfitHealthCaps.armor)
                        : landedMaxArmor;
                    const maxIonization = outfitHealthCaps
                        ? Math.min(landedMaxIonization, outfitHealthCaps.ionization)
                        : landedMaxIonization;
                    const repaired = computeLandedRepairedHealth({
                        shield: authority.shield ?? maxShield,
                        maxShield,
                        armor: authority.armor ?? maxArmor,
                        maxArmor,
                        ionization: authority.ionization ?? 0,
                        maxIonization,
                        elapsedSec,
                    });
                    if (repaired.complete) {
                        delete authority.shield;
                        delete authority.armor;
                        delete authority.ionization;
                        authority.clearPendingHealthProjection();
                        repairedHealth = {
                            shield: repaired.shield,
                            armor: repaired.armor,
                            ionization: 0,
                            complete: true,
                        };
                    } else {
                        if (authority.shield !== undefined) {
                            authority.shield = repaired.shield;
                        }
                        if (authority.armor !== undefined) {
                            authority.armor = repaired.armor;
                        }
                        if (authority.ionization !== undefined) {
                            authority.ionization = repaired.ionization;
                        }
                        authority.armPendingHealthProjection();
                        repairedHealth = {
                            ...(authority.shield !== undefined ? { shield: authority.shield } : {}),
                            ...(authority.armor !== undefined ? { armor: authority.armor } : {}),
                            ...(authority.ionization !== undefined ? { ionization: authority.ionization } : {}),
                            complete: false,
                        };
                    }
                }
                const closeWallMs = Date.now();
                for (const escort of activeEscorts) {
                    if (escort.dockedAtPlanetId && sameResourceId(escort.dockedAtPlanetId, planet.id)) {
                        const esShip = preloadedEscortShips.get(escort.shipId);
                        const esOutfitsRec = resolveEscortOutfitsRecord(escort, esShip);
                        const esLoaded: Array<readonly [OutfitData, number]> = [];
                        for (const [oid, count] of Object.entries(esOutfitsRec)) {
                            const od = preloadedOutfits.get(oid);
                            if (od && count > 0) esLoaded.push([od, count]);
                        }
                        const esPhys = esShip
                            ? (esLoaded.length > 0 ? applyOutfitPhysics(esShip.physics, esLoaded) : esShip.physics)
                            : undefined;
                        if (canRepairOnClose && esPhys) {
                            const elapsedSec = Math.max(
                                0,
                                (closeWallMs - (escort.dockedAtMs ?? authority.landedAt ?? closeWallMs)) / 1000,
                            );
                            applyEscortGradualRepair(escort, esPhys.shield, esPhys.armor, elapsedSec);
                        }
                        delete escort.dockedAtPlanetId;
                        delete escort.dockedAtMs;
                        escortsChanged = true;
                    }
                }
                if (outfitHealthCaps) {
                    authority.maxShield = outfitHealthCaps.shield;
                    authority.maxArmor = outfitHealthCaps.armor;
                    authority.maxIonization = outfitHealthCaps.ionization;
                }
                if (conquest || sanitizedOutfits !== undefined) {
                    const closeFuelCap = this.computeEffectiveFuelCapacitySync(
                        hull,
                        conquest ? authority.authoritativeOutfitEntries() : inventory.entries(),
                        preloadedOutfits,
                        !conquest && sanitizedOutfits !== undefined,
                    );
                    authority.balance.fuel = clampFuel(authority.balance.fuel, closeFuelCap);
                }
                authority.clearLandingState();
                break;
            }
            case 'refuel': {
                requireLanded();
                assert(refuelsOnLanding(planet), 'No refuelling here');
                const refuelOutfits: Iterable<readonly [string, number]> = conquest
                    ? authority.authoritativeOutfitEntries()
                    : (sanitizedOutfits !== undefined
                        ? inventory.entries()
                        : authority.authoritativeOutfitEntries());
                const fuelCapacity = this.computeEffectiveFuelCapacitySync(
                    hull,
                    refuelOutfits,
                    preloadedOutfits,
                    !conquest && sanitizedOutfits !== undefined,
                );
                const refueled = buyFuel(authority.balance.fuel, fuelCapacity, credits);
                authority.balance.fuel = refueled.fuel;
                credits = refueled.credits;
                break;
            }
            case 'ship': {
                requireLanded();
                assert(shipItem, 'Invalid combat transaction');
                assert(hasSpaceportService(planet, 'shipyard')
                    && isPurchaseAvailable(
                        shipItem,
                        planet,
                        sanitizedState,
                        conquest ? authority.installedOutfits : inventory,
                        contribute,
                    ), 'Ship unavailable');
                const tradeInValue = Math.floor(hull.cost * 0.8);
                const shipDiscount = conquest
                    ? computeShipHangarDiscount(shipItem, authoritativeHangar, planet.id, tradeInValue)
                    : undefined;
                const effectiveShipCost = shipDiscount ? shipDiscount.discountedPrice : Math.floor(shipItem.cost);
                const price = Math.max(0, effectiveShipCost - tradeInValue);
                assert(credits >= price, 'Insufficient credits');
                credits -= price;
                if (shipDiscount) {
                    const consumed = removePlanetHangarTons(
                        authoritativeHangar,
                        planet.id,
                        shipDiscount.material,
                        shipDiscount.tonsRequired,
                    );
                    assert(consumed === shipDiscount.tonsRequired, 'Insufficient hangar materials');
                    appliedDiscount = shipDiscount;
                    hangarChanged = true;
                }
                const carriedVellos = conquest
                    ? [...authority.installedOutfits.entries()].filter(
                        ([id, count]) => isVellosPersistentLicenseId(id) && count > 0,
                    )
                    : [];
                authority.balance.shipId = shipItem.id;
                authority.resetInstalledOutfits(shipItem.outfits);
                for (const [id, count] of carriedVellos) {
                    authority.installedOutfits.set(id, count);
                }
                authority.bayResetEpoch++;
                resetAmmoToHullDefaults(authority.balance, shipItem);
                if (shipItem.id === 'nova:175') {
                    authority.balance.ammo['nova:226'] = Math.max(authority.balance.ammo['nova:226'] ?? 0, 3);
                    authority.installedOutfits.set('nova:224', Math.max(authority.installedOutfits.get('nova:224') ?? 0, 1));
                    authority.installedOutfits.set('nova:336', Math.max(authority.installedOutfits.get('nova:336') ?? 0, 1));
                    if (!ammoIds.has('nova:226')) {
                        authority.installedOutfits.set('nova:226', Math.max(authority.installedOutfits.get('nova:226') ?? 0, 3));
                    }
                }
                const nextFuelCapacity = this.computeEffectiveFuelCapacitySync(
                    shipItem,
                    authority.authoritativeOutfitEntries(),
                    preloadedOutfits,
                );
                const isVellosOrConquest = conquest
                    || isVellosHullId(shipItem.id);
                authority.balance.fuel = isVellosOrConquest
                    ? Math.max(0, nextFuelCapacity) : clampFuel(authority.balance.fuel, nextFuelCapacity);
                // Brand-new hull starts at 100% health rather than inheriting old hull damage.
                delete authority.shield;
                delete authority.armor;
                delete authority.ionization;
                authority.maxShield = undefined;
                authority.maxArmor = undefined;
                authority.maxIonization = undefined;
                authority.clearPendingHealthProjection();
                authority.landedHullReplaced = true;
                break;
            }
            case 'buy':
            case 'sell': {
                requireLanded();
                const qty = request.quantity ?? 1;
                assert(
                    Number.isSafeInteger(qty) && qty >= 1 && qty <= MAX_SHOP_BATCH_QUANTITY,
                    'Invalid quantity',
                );
                const isAmmoOutfit = Boolean(outfit && ammoIds.has(outfit.id));
                const outfitDiscount = (request.action === 'buy' && conquest && outfit)
                    ? computeOutfitHangarDiscount(outfit, authoritativeHangar, planet.id, { isAmmo: isAmmoOutfit })
                    : undefined;
                assert(
                    outfit && (isAmmoOutfit || conquest || (request.action === 'buy' && Boolean(outfitDiscount))),
                    'Invalid combat transaction',
                );
                assert(
                    planet.hasOutfitter !== false
                    && (hasSpaceportService(planet, 'outfitter')
                        || (!isMegaMode && conquest && Boolean(planet.inhabited))),
                    'No outfitter',
                );
                const held = isAmmoOutfit
                    ? (authority.balance.ammo[outfit.id] ?? 0)
                    : (conquest
                        ? (authority.installedOutfits.get(outfit.id) ?? 0)
                        : (inventory.get(outfit.id) ?? 0));
                if (request.action === 'buy') {
                    const vellosRejection = getVellosOutfitPurchaseRejection({
                        outfitId: outfit.id,
                        hullId: hull.id,
                        hull,
                        installedCounts: effectiveShopInventory,
                        installedDetails: installed.map(([data, count]) => ({
                            id: data.id,
                            count,
                            weapons: data.weapons,
                        })),
                        arenaMode: conquest,
                    });
                    assert(!vellosRejection, vellosRejection ?? 'Outfit unavailable');
                    const flags = outfit.flags ?? 0;
                    assert(
                        qty === 1 || (flags & 0x0010) === 0,
                        'Cannot bulk purchase one-time outfit',
                    );
                    assert(
                        qty === 1 || !isCloakOutfitData(outfit),
                        'Cannot bulk purchase cloaking device',
                    );
                    assert(
                        qty === 1 || !outfitDiscount,
                        'Cannot bulk purchase discounted outfit',
                    );
                    assert(
                        isPurchaseAvailable(
                            outfit,
                            planet,
                            sanitizedState,
                            conquest ? authority.installedOutfits : inventory,
                            contribute,
                        )
                        && !(outfit.max > 0 && held + qty > outfit.max),
                        isAmmoOutfit ? 'Ammo unavailable' : 'Outfit unavailable',
                    );
                    if (!conquest && qty > 1 && held === 0 && outfit.availabilityNCB?.trim()) {
                        // Story Co-op !O<self> NCBs permit owning 1 unit when held === 0
                        // but block purchasing a second unit once owned.
                        const afterFirst = new Map(inventory);
                        afterFirst.set(outfit.id, 1);
                        assert(
                            isPurchaseAvailable(outfit, planet, sanitizedState, afterFirst, contribute),
                            isAmmoOutfit ? 'Ammo unavailable' : 'Outfit unavailable',
                        );
                    }
                    assert(
                        !(isCloakOutfitData(outfit)
                            && installed.some(([data, count]) => count > 0 && isCloakOutfitData(data))),
                        'A cloaking device is already installed',
                    );
                    const usedMass = installed.reduce((sum, [data, count]) => sum + (data.physics.freeMass ?? 0) * count, 0);
                    const unitMass = outfit.physics.freeMass ?? 0;
                    const mounts = (mask: number) => installed.reduce((sum, [data, count]) => sum + (((data.flags ?? 0) & mask) !== 0 ? count : 0), 0);
                    assert(
                        (unitMass <= 0 || unitMass * qty <= Math.max(0, hull.physics.freeMass - usedMass))
                        && !((flags & 1) !== 0 && mounts(1) + qty > hull.maxGuns)
                        && !((flags & 2) !== 0 && mounts(2) + qty > hull.maxTurrets),
                        'No outfit capacity',
                    );
                    const effectivePrice = effectiveArenaOutfitPrice(outfit, conquest);
                    const unitPrice = outfitDiscount
                        ? outfitDiscount.discountedPrice
                        : effectivePrice;
                    const totalPrice = unitPrice * qty;
                    assert(Number.isSafeInteger(totalPrice) && credits >= totalPrice, 'Insufficient credits');
                    credits -= totalPrice;
                    if (outfitDiscount) {
                        const consumed = removePlanetHangarTons(
                            authoritativeHangar,
                            planet.id,
                            outfitDiscount.material,
                            outfitDiscount.tonsRequired,
                        );
                        assert(consumed === outfitDiscount.tonsRequired, 'Insufficient hangar materials');
                        appliedDiscount = outfitDiscount;
                        hangarChanged = true;
                    }
                    if (isAmmoOutfit) {
                        authority.balance.ammo[outfit.id] = (flags & 0x0010) === 0 ? held + qty : held;
                    } else if ((flags & 0x0010) === 0) {
                        const nextCount = (authority.installedOutfits.get(outfit.id) ?? 0) + qty;
                        authority.installedOutfits.set(outfit.id, nextCount);
                        if (isVellosDartAmmoOutfitId(outfit.id)) {
                            authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID] = nextCount;
                            authority.bayResetEpoch++;
                        }
                    }
                    if (isAmmoOutfit && isVellosDartAmmoOutfitId(outfit.id)) {
                        authority.bayResetEpoch++;
                    }
                    if (outfit.id === VELLOS_CREATE_DART_ID && (flags & 0x0010) === 0) {
                        const seededCharges = Math.max(
                            authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID] ?? 0,
                            authority.installedOutfits.get(VELLOS_DART_AMMO_OUTFIT_ID) ?? 0,
                            VELLOS_CREATE_DART_INITIAL_CHARGES,
                        );
                        authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID] = seededCharges;
                        if (!ammoIds.has(VELLOS_DART_AMMO_OUTFIT_ID)) {
                            authority.installedOutfits.set(VELLOS_DART_AMMO_OUTFIT_ID, seededCharges);
                        }
                        authority.bayResetEpoch++;
                    }
                } else {
                    const totalRefund = effectiveArenaOutfitSellRefund(outfit, conquest) * qty;
                    assert(Number.isSafeInteger(totalRefund), 'Invalid refund');
                    if (isAmmoOutfit) {
                        assert(held >= qty && ((outfit.flags ?? 0) & 0x0008) === 0, 'Cannot sell ammo');
                        authority.balance.ammo[outfit.id] = held - qty;
                        if (isVellosDartAmmoOutfitId(outfit.id)) {
                            authority.bayResetEpoch++;
                        }
                    } else {
                        assert(conquest && held >= qty && ((outfit.flags ?? 0) & 0x0008) === 0, 'Cannot sell outfit');
                        if (held - qty <= 0) {
                            authority.installedOutfits.delete(outfit.id);
                        } else {
                            authority.installedOutfits.set(outfit.id, held - qty);
                        }
                        if (isVellosDartAmmoOutfitId(outfit.id)) {
                            authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID] = Math.max(0, held - qty);
                            authority.bayResetEpoch++;
                        }
                        if (
                            outfit.id === VELLOS_CREATE_DART_ID
                            && !hasCreateDartCapability(authority.installedOutfits, hull.id)
                        ) {
                            authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID] = 0;
                            authority.installedOutfits.delete(VELLOS_DART_AMMO_OUTFIT_ID);
                            authority.bayResetEpoch++;
                        }
                        const postSellFuelCap = this.computeEffectiveFuelCapacitySync(
                            hull,
                            authority.authoritativeOutfitEntries(),
                            preloadedOutfits,
                        );
                        authority.balance.fuel = clampFuel(authority.balance.fuel, postSellFuelCap);
                    }
                    credits += totalRefund;
                }
                break;
            }
            case 'hire_escort': {
                requireLanded();
                assert(hireEscortShip, 'Invalid escort ship');
                const hasBar = hasSpaceportService(planet, 'bar')
                    || (conquest && Boolean(planet.inhabited));
                assert(hasBar, 'No spaceport bar');
                assert(
                    Boolean(eligibleBarEscortShips?.some(s => sameResourceId(s.id, hireEscortShip.id))),
                    'Escort unavailable at this spaceport',
                );
                assert(activeEscorts.length < MAXIMUM_ESCORTS, 'Escort fleet is full');
                const terms = barEscortHireTerms(hireEscortShip);
                assert(credits >= terms.hirePrice, 'Insufficient credits');
                credits -= terms.hirePrice;
                const hireShipPhys = hireEscortShip.physics;
                activeEscorts.push({
                    id: `${hireEscortShip.id}:${Date.now()}:${authority.balance.revision}`,
                    shipId: hireEscortShip.id,
                    dailyPay: terms.dailyPay,
                    outfits: cloneEscortOutfits(hireEscortShip.outfits),
                    shield: Math.max(0, hireShipPhys.shield),
                    armor: Math.max(0, hireShipPhys.armor),
                    ionization: 0,
                    maxShield: Math.max(0, hireShipPhys.shield),
                    maxArmor: Math.max(0, hireShipPhys.armor),
                    dockedAtPlanetId: planet.id,
                    dockedAtMs: Date.now(),
                    owned: false,
                });
                escortsChanged = true;
                break;
            }
            case 'fleet_buy_ship': {
                requireLanded();
                assert(shipItem, 'Invalid fleet ship');
                assert(!isVellosHullId(shipItem.id), 'Vell-os psychic projections cannot be purchased as fleet escorts');
                assert(hasSpaceportService(planet, 'shipyard')
                    && isPurchaseAvailable(
                        shipItem,
                        planet,
                        sanitizedState,
                        conquest ? authority.installedOutfits : inventory,
                        fleetContribute,
                    ), 'Ship unavailable at this shipyard');
                assert(activeEscorts.length < MAXIMUM_ESCORTS, 'Escort fleet is full');
                const shipDiscount = conquest
                    ? computeShipHangarDiscount(shipItem, authoritativeHangar, planet.id, 0)
                    : undefined;
                const price = Math.max(0, shipDiscount ? shipDiscount.discountedPrice : Math.floor(shipItem.cost));
                assert(credits >= price, 'Insufficient credits');
                credits -= price;
                if (shipDiscount) {
                    const consumed = removePlanetHangarTons(
                        authoritativeHangar,
                        planet.id,
                        shipDiscount.material,
                        shipDiscount.tonsRequired,
                    );
                    assert(consumed === shipDiscount.tonsRequired, 'Insufficient hangar materials');
                    appliedDiscount = shipDiscount;
                    hangarChanged = true;
                }
                const esLoaded: Array<readonly [OutfitData, number]> = [];
                for (const [oid, count] of Object.entries(shipItem.outfits)) {
                    const od = preloadedOutfits.get(oid);
                    if (od && count > 0) esLoaded.push([od, count]);
                }
                const esPhys = esLoaded.length > 0
                    ? applyOutfitPhysics(shipItem.physics, esLoaded)
                    : shipItem.physics;
                const nowMs = Date.now();
                activeEscorts.push({
                    id: `fleet:${shipItem.id}:${nowMs}:${authority.balance.revision}`,
                    shipId: shipItem.id,
                    dailyPay: 0,
                    outfits: cloneEscortOutfits(shipItem.outfits),
                    shield: Math.max(0, esPhys.shield),
                    armor: Math.max(0, esPhys.armor),
                    ionization: 0,
                    maxShield: Math.max(0, esPhys.shield),
                    maxArmor: Math.max(0, esPhys.armor),
                    shipName: shipItem.name,
                    dockedAtPlanetId: planet.id,
                    dockedAtMs: nowMs,
                    owned: true,
                });
                escortsChanged = true;
                break;
            }
            case 'fleet_sell_ship': {
                requireLanded();
                const idx = activeEscorts.findIndex(c => c.id === request.item);
                assert(idx >= 0, 'Escort not found in fleet');
                const target = activeEscorts[idx]!;
                assert(
                    !target.dockedAtPlanetId || sameResourceId(target.dockedAtPlanetId, planet.id),
                    'Escort must be docked at this spaceport to sell or dismiss',
                );
                if (target.owned) {
                    const targetShip = preloadedEscortShips.get(target.shipId);
                    const refund = targetShip ? Math.floor(Math.max(0, targetShip.cost) * 0.8) : 0;
                    credits += refund;
                }
                activeEscorts.splice(idx, 1);
                escortsChanged = true;
                break;
            }
            case 'fleet_swap_flagship': {
                requireLanded();
                const idx = activeEscorts.findIndex(c => c.id === request.item);
                assert(idx >= 0, 'Escort not found in fleet');
                const target = activeEscorts[idx]!;
                assert(
                    !target.dockedAtPlanetId || sameResourceId(target.dockedAtPlanetId, planet.id),
                    'Escort must be docked at this spaceport to swap flagships',
                );
                const targetShip = preloadedEscortShips.get(target.shipId);
                assert(targetShip, 'Escort ship catalog data unavailable');
                const nowMs = Date.now();
                const canRepairHere = authority.landedCanRepair !== false;

                // 1. Settle gradual landed repair on the current flagship up to nowMs (zero free heals!)
                const curMaxShield = Math.max(0, outfitHealthCaps?.shield ?? authority.landedMaxShield ?? hull.physics.shield);
                const curMaxArmor = Math.max(0, outfitHealthCaps?.armor ?? authority.landedMaxArmor ?? hull.physics.armor);
                const curMaxIon = Math.max(0, outfitHealthCaps?.ionization ?? authority.landedMaxIonization ?? hull.physics.ionization);
                const flagElapsed = canRepairHere && !authority.landedHullReplaced && authority.landedAt !== undefined
                    ? Math.max(0, (nowMs - authority.landedAt) / 1000)
                    : 0;
                const flagRepaired = computeLandedRepairedHealth({
                    shield: authority.shield ?? curMaxShield,
                    maxShield: curMaxShield,
                    armor: authority.armor ?? curMaxArmor,
                    maxArmor: curMaxArmor,
                    ionization: authority.ionization ?? 0,
                    maxIonization: curMaxIon,
                    elapsedSec: flagElapsed,
                });

                // 2. Settle gradual landed repair on the target escort up to nowMs (zero free heals!)
                const targetOutfitsRec = resolveEscortOutfitsRecord(target, targetShip);
                const targetLoaded: Array<readonly [OutfitData, number]> = [];
                for (const [oid, count] of Object.entries(targetOutfitsRec)) {
                    const od = preloadedOutfits.get(oid);
                    if (od && count > 0) targetLoaded.push([od, count]);
                }
                const targetPhys = targetLoaded.length > 0
                    ? applyOutfitPhysics(targetShip.physics, targetLoaded)
                    : targetShip.physics;
                const esElapsed = canRepairHere
                    ? Math.max(0, (nowMs - (target.dockedAtMs ?? authority.landedAt ?? nowMs)) / 1000)
                    : 0;
                applyEscortGradualRepair(target, targetPhys.shield, targetPhys.armor, esElapsed);

                // 3. Preserve permanent pilot Vell-os licenses on the pilot; pack old flagship outfits into escort record.
                const carriedVellos: Array<[string, number]> = conquest
                    ? [...authority.installedOutfits.entries()].filter(
                        ([id, count]) => id.startsWith('conquest:vellos_') && count > 0,
                    )
                    : [];
                const oldFlagshipOutfits: Record<string, number> = {};
                const oldSourceEntries: ReadonlyArray<readonly [string, number]> = conquest
                    ? authority.authoritativeOutfitEntries()
                    : [...inventory.entries()];
                for (const [oid, count] of oldSourceEntries) {
                    if (count > 0 && !oid.startsWith('conquest:vellos_')) {
                        oldFlagshipOutfits[oid] = Math.floor(count);
                    }
                }

                // 4. Move old flagship into escort slot (unless Vell-os psychic projection, which dissipates).
                if (isVellosHullId(hull.id)) {
                    activeEscorts.splice(idx, 1);
                } else {
                    activeEscorts[idx] = {
                        id: `fleet:${hull.id}:${nowMs}:${authority.balance.revision}`,
                        shipId: hull.id,
                        dailyPay: 0,
                        outfits: oldFlagshipOutfits,
                        shield: flagRepaired.shield,
                        armor: flagRepaired.armor,
                        ionization: flagRepaired.ionization,
                        maxShield: curMaxShield,
                        maxArmor: curMaxArmor,
                        shipName: sanitizedState.shipName || hull.name,
                        dockedAtPlanetId: planet.id,
                        dockedAtMs: nowMs,
                        owned: true,
                    };
                }

                // 5. Promote target escort to active flagship with its EXACT outfits, ammo, and health!
                authority.balance.shipId = targetShip.id;
                authority.resetInstalledOutfits(targetOutfitsRec);
                for (const [id, count] of carriedVellos) {
                    authority.installedOutfits.set(id, count);
                }
                for (const id of ammoIds) {
                    authority.balance.ammo[id] = Math.max(0, Math.floor(targetOutfitsRec[id] ?? 0));
                }
                const targetFuelCap = this.computeEffectiveFuelCapacitySync(
                    targetShip,
                    authority.authoritativeOutfitEntries(),
                    preloadedOutfits,
                );
                authority.balance.fuel = clampFuel(authority.balance.fuel, targetFuelCap);
                authority.bayResetEpoch++;
                const newMaxShield = Math.max(0, targetPhys.shield);
                const newMaxArmor = Math.max(0, targetPhys.armor);
                const newMaxIon = Math.max(0, targetPhys.ionization);
                const nextShield = target.shield !== undefined ? Math.min(newMaxShield, Math.max(0, target.shield)) : newMaxShield;
                const nextArmor = target.armor !== undefined ? Math.min(newMaxArmor, Math.max(1, target.armor)) : newMaxArmor;
                const nextIon = target.ionization !== undefined ? Math.min(newMaxIon, Math.max(0, target.ionization)) : 0;
                const isNewFull = (newMaxShield <= 0 || nextShield >= newMaxShield - 1e-6)
                    && (newMaxArmor <= 0 || nextArmor >= newMaxArmor - 1e-6)
                    && nextIon <= 1e-6;
                if (isNewFull) {
                    delete authority.shield;
                    delete authority.armor;
                    delete authority.ionization;
                    authority.clearPendingHealthProjection();
                } else {
                    authority.shield = nextShield;
                    authority.armor = nextArmor;
                    authority.ionization = nextIon;
                    authority.armPendingHealthProjection();
                }
                authority.maxShield = newMaxShield;
                authority.maxArmor = newMaxArmor;
                authority.maxIonization = newMaxIon;
                authority.landedAt = nowMs;
                authority.landedMaxShield = newMaxShield;
                authority.landedMaxArmor = newMaxArmor;
                authority.landedMaxIonization = newMaxIon;
                authority.landedHullReplaced = false;
                repairedHealth = {
                    shield: nextShield,
                    armor: nextArmor,
                    ionization: nextIon,
                    complete: isNewFull,
                };
                if (target.shipName) {
                    sanitizedState.shipName = target.shipName;
                }
                escortsChanged = true;
                break;
            }
            case 'fleet_buy_outfit':
            case 'fleet_sell_outfit': {
                requireLanded();
                assert(outfit, 'Invalid escort outfit');
                assert(
                    planet.hasOutfitter !== false
                    && (hasSpaceportService(planet, 'outfitter')
                        || (!isMegaMode && conquest && Boolean(planet.inhabited))),
                    'No outfitter',
                );
                const qty = request.quantity ?? 1;
                assert(
                    Number.isSafeInteger(qty) && qty >= 1 && qty <= MAX_SHOP_BATCH_QUANTITY,
                    'Invalid quantity',
                );
                const target = activeEscorts.find(c => c.id === request.escortId);
                assert(target, 'Escort not found in fleet');
                assert(
                    !target.dockedAtPlanetId || sameResourceId(target.dockedAtPlanetId, planet.id),
                    'Escort must be docked at this spaceport to modify outfits',
                );
                const targetShip = preloadedEscortShips.get(target.shipId);
                assert(targetShip, 'Escort ship catalog data unavailable');
                const esOutfits = resolveEscortOutfitsRecord(target, targetShip);
                const esInstalled: Array<readonly [OutfitData, number]> = [];
                for (const [oid, count] of Object.entries(esOutfits)) {
                    const od = preloadedOutfits.get(oid);
                    if (od && count > 0) esInstalled.push([od, count]);
                }
                const held = esOutfits[outfit.id] ?? 0;
                const isAmmoOutfit = ammoIds.has(outfit.id);
                if (request.action === 'fleet_buy_outfit') {
                    assert(
                        !outfit.id.startsWith('conquest:vellos_') && outfit.id !== 'nova:188',
                        'Pilot-only licenses and escape pods cannot be installed on escorts',
                    );
                    assert(
                        !isVellosHullId(targetShip.id),
                        'Vell-os psychic projections cannot mount physical ship hardware',
                    );
                    const flags = outfit.flags ?? 0;
                    assert((flags & 0x0010) === 0, 'Cannot install one-time mission outfit on escort');
                    assert(qty === 1 || !isCloakOutfitData(outfit), 'Cannot bulk purchase cloaking device');
                    const outfitDiscount = conquest
                        ? computeOutfitHangarDiscount(outfit, authoritativeHangar, planet.id, { isAmmo: isAmmoOutfit })
                        : undefined;
                    assert(qty === 1 || !outfitDiscount, 'Cannot bulk purchase discounted outfit');
                    const esInvMap = new Map<string, number>(Object.entries(esOutfits));
                    assert(
                        isPurchaseAvailable(outfit, planet, sanitizedState, esInvMap, fleetContribute)
                        && !(outfit.max > 0 && held + qty > outfit.max),
                        isAmmoOutfit ? 'Ammo unavailable' : 'Outfit unavailable',
                    );
                    assert(
                        !(isCloakOutfitData(outfit)
                            && esInstalled.some(([data, count]) => count > 0 && isCloakOutfitData(data))),
                        'A cloaking device is already installed on this escort',
                    );
                    const usedMass = esInstalled.reduce((sum, [data, count]) => sum + (data.physics.freeMass ?? 0) * count, 0);
                    const unitMass = outfit.physics.freeMass ?? 0;
                    const mounts = (mask: number) => esInstalled.reduce((sum, [data, count]) => sum + (((data.flags ?? 0) & mask) !== 0 ? count : 0), 0);
                    assert(
                        (unitMass <= 0 || unitMass * qty <= Math.max(0, targetShip.physics.freeMass - usedMass))
                        && !((flags & 1) !== 0 && mounts(1) + qty > targetShip.maxGuns)
                        && !((flags & 2) !== 0 && mounts(2) + qty > targetShip.maxTurrets),
                        'No outfit capacity on escort',
                    );
                    const unitPrice = outfitDiscount
                        ? outfitDiscount.discountedPrice
                        : effectiveArenaOutfitPrice(outfit, conquest);
                    const totalPrice = unitPrice * qty;
                    assert(Number.isSafeInteger(totalPrice) && credits >= totalPrice, 'Insufficient credits');
                    credits -= totalPrice;
                    if (outfitDiscount) {
                        const consumed = removePlanetHangarTons(
                            authoritativeHangar,
                            planet.id,
                            outfitDiscount.material,
                            outfitDiscount.tonsRequired,
                        );
                        assert(consumed === outfitDiscount.tonsRequired, 'Insufficient hangar materials');
                        appliedDiscount = outfitDiscount;
                        hangarChanged = true;
                    }
                    esOutfits[outfit.id] = held + qty;
                } else {
                    assert(held >= qty && ((outfit.flags ?? 0) & 0x0008) === 0, 'Cannot sell outfit from escort');
                    const totalRefund = effectiveArenaOutfitSellRefund(outfit, conquest) * qty;
                    assert(Number.isSafeInteger(totalRefund), 'Invalid refund');
                    if (held - qty <= 0) {
                        delete esOutfits[outfit.id];
                    } else {
                        esOutfits[outfit.id] = held - qty;
                    }
                    credits += totalRefund;
                }
                target.outfits = esOutfits;
                // Recompute escort maxShield/maxArmor without ever granting a free heal.
                const nextLoaded: Array<readonly [OutfitData, number]> = [];
                for (const [oid, count] of Object.entries(esOutfits)) {
                    const od = preloadedOutfits.get(oid);
                    if (od && count > 0) nextLoaded.push([od, count]);
                }
                const nextPhys = nextLoaded.length > 0
                    ? applyOutfitPhysics(targetShip.physics, nextLoaded)
                    : targetShip.physics;
                target.maxShield = Math.max(0, nextPhys.shield);
                target.maxArmor = Math.max(0, nextPhys.armor);
                if (target.shield !== undefined) {
                    target.shield = Math.min(target.maxShield, target.shield);
                }
                if (target.armor !== undefined) {
                    target.armor = Math.min(target.maxArmor, target.armor);
                }
                escortsChanged = true;
                break;
            }
            case 'fleet_refill_ammo': {
                requireLanded();
                assert(
                    planet.hasOutfitter !== false
                    && (hasSpaceportService(planet, 'outfitter')
                        || (!isMegaMode && conquest && Boolean(planet.inhabited))),
                    'No outfitter',
                );
                const target = activeEscorts.find(c => c.id === request.item);
                assert(target, 'Escort not found in fleet');
                assert(
                    !target.dockedAtPlanetId || sameResourceId(target.dockedAtPlanetId, planet.id),
                    'Escort must be docked at this spaceport to refill ammo',
                );
                const targetShip = preloadedEscortShips.get(target.shipId);
                assert(targetShip, 'Escort ship catalog data unavailable');
                const esOutfits = resolveEscortOutfitsRecord(target, targetShip);
                const esInvMap = new Map<string, number>(Object.entries(esOutfits));
                let usedMass = 0;
                for (const [oid, count] of Object.entries(esOutfits)) {
                    const od = preloadedOutfits.get(oid);
                    if (od && count > 0) {
                        usedMass += (od.physics.freeMass ?? 0) * count;
                    }
                }
                let freeMass = Math.max(0, targetShip.physics.freeMass - usedMass);
                let boughtTotal = 0;
                for (const [ammoId, ammoOutfit] of preloadedRefillAmmoOutfits) {
                    const max = ammoOutfit.max ?? 1;
                    const held = Math.max(0, esOutfits[ammoId] ?? 0);
                    if (max <= 0 || held >= max) continue;
                    if (!isPurchaseAvailable(ammoOutfit, planet, sanitizedState, esInvMap, fleetContribute)) {
                        continue;
                    }
                    const unitPrice = effectiveArenaOutfitPrice(ammoOutfit, conquest);
                    const unitMass = ammoOutfit.physics.freeMass ?? 0;
                    const maxByCredits = unitPrice > 0 ? Math.floor(credits / unitPrice) : max - held;
                    const maxByMass = unitMass > 0 ? Math.floor(freeMass / unitMass) : max - held;
                    const buyQty = Math.min(max - held, maxByCredits, maxByMass);
                    if (buyQty <= 0) continue;
                    credits -= unitPrice * buyQty;
                    freeMass = Math.max(0, freeMass - unitMass * buyQty);
                    esOutfits[ammoId] = held + buyQty;
                    esInvMap.set(ammoId, held + buyQty);
                    boughtTotal += buyQty;
                }
                assert(boughtTotal > 0, 'No refillable ammo needed, available, or affordable for this escort');
                target.outfits = esOutfits;
                escortsChanged = true;
                break;
            }
            case 'sell_hangar': {
                requireLanded();
                assert(conquest, 'Hangar sales are only available in Arena / Conquest modes');
                const spec = conquestCommodityInfo(request.item);
                const wantTons = request.quantity !== undefined ? Math.max(1, Math.floor(request.quantity)) : 999_999;
                const removed = removePlanetHangarTons(authoritativeHangar, planet.id, spec.name, wantTons);
                assert(removed > 0, 'No stored material available in this planet hangar');
                let landedIsStation = isSpaceStationStellar(planet);
                if (megaResolvedRoles) {
                    const role = megaResolvedRoles.get(planet.id);
                    if (role) landedIsStation = role.isStation;
                }
                const matchController = this.resolveMatchController(authoritativeGameMode);
                const nowMs = Date.now();
                const stationBonusPct = conquestStationBonusPercent(isMegaMode);
                const stationMult = landedIsStation ? (1 + stationBonusPct / 100) : 1;
                const rawMult = matchController.getMarketMultiplier(planet.id, spec.name, nowMs);
                const marketMult = Number.isFinite(rawMult)
                    ? Math.max(0.65, Math.min(1.35, Math.round(rawMult * 100) / 100))
                    : 1;
                const payout = Math.round(removed * spec.basePrice * stationMult * marketMult);
                credits = authority.state.credits + payout;
                soldHangarCredits = payout;
                hangarChanged = true;
                const competingPorts = megaActivePlanetIds && megaResolvedRoles
                    ? megaActivePlanetIds.filter(pid => {
                        if (sameResourceId(pid, planet.id)) return false;
                        const r = megaResolvedRoles.get(pid);
                        return Boolean(r && r.inhabited && r.canLand);
                    })
                    : system?.planets?.filter(pid => !sameResourceId(pid, planet.id));
                matchController.recordMarketDelivery(planet.id, spec.name, removed, nowMs, competingPorts);
                break;
            }
            default:
                assertNever(request, 'Unknown combat shop action');
        }

        let authCargoCapacity: number | undefined;
        const swappedNewHull = request.action === 'fleet_swap_flagship'
            ? preloadedEscortShips.get(authority.balance.shipId)
            : undefined;
        const postHull = swappedNewHull
            ?? ((request.action === 'ship' || request.action === 'grant') && shipItem ? shipItem : hull);
        const isHullSwapAction = request.action === 'ship'
            || request.action === 'grant'
            || request.action === 'fleet_swap_flagship';
        const shouldComputeCargoCapacity = conquest
            || escortsChanged
            || serverHasNewerEscorts
            || isHullSwapAction
            || (activeEscorts.length > 0 && sanitizedOutfits !== undefined);
        if (shouldComputeCargoCapacity) {
            let cargoOutfits: Iterable<readonly [string, number]>;
            if (conquest || request.action === 'fleet_swap_flagship') {
                // Arena cargo capacity and flagship swaps are derived strictly from
                // server-authoritative installedOutfits + ammo.
                cargoOutfits = authority.authoritativeOutfitEntries();
            } else if (isHullSwapAction && shipItem) {
                cargoOutfits = Object.entries(shipItem.outfits);
            } else if (sanitizedOutfits !== undefined) {
                cargoOutfits = inventory.entries();
            } else {
                cargoOutfits = authority.authoritativeOutfitEntries();
            }
            authCargoCapacity = this.computeCargoCapacitySync(
                postHull,
                cargoOutfits,
                preloadedOutfits,
                activeEscorts,
                preloadedEscortShips,
            );
            if (request.action === 'fleet_sell_ship' || request.action === 'fleet_swap_flagship') {
                const baseHolds = conquest ? authority.state.holds : sanitizedState.holds;
                const trimmed = trimExcessNonMissionCargo(baseHolds, authCargoCapacity);
                if (trimmed.trimmedTons > 0) {
                    sanitizedState.holds = trimmed.holds;
                    authoritativeHoldsChanged = true;
                }
            }
        }

        if (conquest) {
            // In Arena modes, holds, escorts, cargoCapacity, kills, installedOutfits,
            // and gameDate are strictly server-authoritative across all HTTP spaceport transactions.
            if (!authoritativeHoldsChanged) {
                sanitizedState.holds = cloneCargoHolds(authority.state.holds);
            }
            const nextArenaDate = Math.floor(authority.state.gameDate ?? 0)
                + (request.action === 'open' ? 1 : 0);
            sanitizedState.gameDate = nextArenaDate;
            sanitizedState.kills = Math.max(0, Math.floor(authority.state.kills ?? 0));
            sanitizedState.installedOutfits = authority.installedOutfitsRecord();
        }
        if (conquest || escortsChanged || serverHasNewerEscorts) {
            sanitizedState.escorts = cloneEscorts(activeEscorts);
        }
        if (authCargoCapacity !== undefined) {
            sanitizedState.cargoCapacity = authCargoCapacity;
        }
        if (conquest || hangarChanged || authority.state.planetHangar !== undefined) {
            if (Object.keys(authoritativeHangar).length > 0) {
                sanitizedState.planetHangar = clonePlanetHangar(authoritativeHangar);
            } else {
                delete sanitizedState.planetHangar;
            }
        }

        authority.state = sanitizedState;
        authority.state.credits = credits;
        if (authoritativeHoldsChanged || conquest) {
            authority.holdsRevision = authority.balance.revision + 1;
        }
        if (conquest || escortsChanged) {
            authority.escortsRevision = authority.balance.revision + 1;
        }
        authority.commit();
        if (conquest && (request.action === 'ship' || request.action === 'fleet_swap_flagship')) {
            const publicId = this.store.getPublicPilotId?.(authority.token);
            if (publicId) {
                const matchController = this.resolveMatchController(authoritativeGameMode);
                const nextShipId = authority.balance.shipId;
                const faction = isConquestMode(sanitizedState)
                    ? conquestFactionFromGovt(playerConquestFaction(sanitizedState, nextShipId))
                    : 'federation';
                matchController.syncPilotShip({
                    id: publicId,
                    name: sanitizedState.pilotName || 'Captain',
                    faction,
                    tier: estimateHullCombatTier(nextShipId),
                    shipId: nextShipId,
                    systemId: authority.system
                        || authority.state.currentSystem
                        || sanitizedState.currentSystem
                        || 'nova:130',
                    isBot: false,
                    now: Date.now(),
                });
            }
        }
        if (authoritativeHoldsChanged || conquest) {
            for (const [owner, candidate] of this.owners) {
                if (candidate === authority) {
                    this.reconciliation.recordServerHolds(
                        owner,
                        authority,
                        sanitizedState.holds,
                        authority.balance.revision,
                    );
                }
            }
        }
        const includeEscortsInResult = conquest
            || escortsChanged
            || serverHasNewerEscorts
            || authority.escortsRevision >= 0;
        const result: CombatShopResult = {
            balance: copyCombatResources(authority.balance),
            credits,
            landed: authority.landed ?? null,
            ...(authoritativeHoldsChanged || conquest ? { holds: cloneCargoHolds(sanitizedState.holds) } : {}),
            ...(includeEscortsInResult ? { escorts: cloneEscorts(activeEscorts) } : {}),
            ...(authCargoCapacity !== undefined ? { cargoCapacity: authCargoCapacity } : {}),
            ...(conquest ? {
                gameDate: sanitizedState.gameDate,
                installedOutfits: authority.installedOutfitsRecord(),
            } : {}),
            ...(conquest || hangarChanged || authority.state.planetHangar !== undefined
                ? { planetHangar: clonePlanetHangar(authoritativeHangar) }
                : {}),
            ...(soldHangarCredits !== undefined ? { soldHangarCredits } : {}),
            ...(appliedDiscount ? { appliedDiscount } : {}),
            ...(updatedActiveMissions !== undefined ? { activeMissions: updatedActiveMissions } : {}),
            ...(autoSellReport ? { autoSellReport } : {}),
            ...(contractCompletions ? { contractCompletions } : {}),
            ...(repairedHealth ? { repairedHealth } : {}),
        };
        authority.receipts.set(key, result);
        evictOldest(authority.receipts, 128);
        return {
            ...result,
            balance: copyCombatResources(result.balance),
            ...(result.escorts ? { escorts: cloneEscorts(result.escorts) } : {}),
            ...(result.repairedHealth ? { repairedHealth: { ...result.repairedHealth } } : {}),
        };
    }
}

const ledgers = new WeakMap<PlayerStorePort, CombatLedger>();
export function combatLedger(store: PlayerStorePort, gameData: GameDataInterface): CombatLedger {
    let ledger = ledgers.get(store);
    if (!ledger) { ledger = new CombatLedger(store, gameData); ledgers.set(store, ledger); }
    return ledger;
}

export const COMBAT_SHOP_TIMEOUT_MS = 5_000;
class CombatShopRejected extends Error {}

/** Bounds headers AND body reading, even if a transport ignores abort. */
export async function fetchCombatShop(body: string, timeoutMs = COMBAT_SHOP_TIMEOUT_MS): Promise<CombatShopResult> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new Error('Spaceport request timed out; retry to reconcile with the server.'));
        }, timeoutMs);
    });
    try {
        return await Promise.race([timeout, (async () => {
            const response = await fetch('/player/combat/shop', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: controller.signal,
            });
            if (!response.ok) throw new CombatShopRejected(await response.text());
            const result = await response.json() as CombatShopResult;
            assert(CombatResourcesCodec.is(result.balance) && Nonnegative.is(result.credits)
                && (result.landed === undefined || result.landed === null || typeof result.landed === 'string'),
                'Invalid combat receipt');
            return result;
        })()]);
    } finally { clearTimeout(timer); }
}

export function applyCombatReceipt(state: PlayerState, result: CombatShopResult): void {
    state.combatResources = copyCombatResources(result.balance);
    state.fuel = result.balance.fuel;
    state.credits = result.credits;
    state.shipId = result.balance.shipId;
    if (result.holds !== undefined) {
        state.holds = cloneCargoHolds(result.holds);
    }
    if (result.escorts !== undefined) {
        state.escorts = cloneEscorts(result.escorts);
    }
    if (result.cargoCapacity !== undefined && Number.isFinite(result.cargoCapacity) && result.cargoCapacity >= 0) {
        state.cargoCapacity = Math.floor(result.cargoCapacity);
    }
    if (result.gameDate !== undefined && Number.isSafeInteger(result.gameDate)) {
        state.gameDate = result.gameDate;
    }
    if (result.installedOutfits !== undefined) {
        const clean: Record<string, number> = {};
        for (const [id, count] of Object.entries(result.installedOutfits)) {
            if (typeof count === 'number' && Number.isSafeInteger(count) && count > 0) {
                clean[id] = count;
            }
        }
        state.installedOutfits = clean;
    }
    if (result.planetHangar !== undefined) {
        const clean = clonePlanetHangar(result.planetHangar);
        if (Object.keys(clean).length > 0) {
            state.planetHangar = clean;
        } else {
            delete state.planetHangar;
        }
    }
    if (result.kills !== undefined && Number.isFinite(result.kills) && result.kills >= 0) {
        state.kills = Math.floor(result.kills);
    }
    if (result.activeMissions !== undefined) {
        state.activeMissions = structuredClone(result.activeMissions);
    } else if (result.contractCompletions && result.contractCompletions.length > 0 && state.activeMissions) {
        const completedIds = new Set(result.contractCompletions.map(c => c.missionId));
        state.activeMissions = state.activeMissions.filter(entry => !completedIds.has(entry.missionId));
    }
}

/**
 * Ask the server to apply a hull change made by a mission/outfit control-bit
 * set expression. PlayerState.shipId is server-authoritative, so without this
 * the server's next projection would revert the change. Retries once against
 * a fresh revision when the ledger moved on (e.g. a shot or jump debit).
 */
export async function requestShipGrant(state: PlayerState, shipId: string, source: ShipGrantSource,
    apply: (result: CombatShopResult) => void = result => applyCombatReceipt(state, result)): Promise<CombatShopResult> {
    // Snapshot now: the live state may mutate before the response arrives,
    // and the mission entry that justifies the grant may be removed right
    // after its OnSuccess runs.
    const snapshot = toPersistentPlayerState(state);
    const realm = normalizePlayerIdentityRealm(snapshot.gameMode);
    const send = (revision: number, action: CombatShopAction = 'grant') => fetchCombatShop(JSON.stringify({
        token: getPersistentPlayerToken(undefined, realm), action, planet: snapshot.lastLandedPlanet,
        item: shipId, source, revision, state: snapshot,
        ...(action === 'sync' ? { resolveAction: 'grant' } : {}),
    }));
    const revision = snapshot.combatResources?.revision ?? -1;
    let result: CombatShopResult;
    try {
        result = await send(revision);
    } catch (error) {
        if (!(error instanceof CombatShopRejected)) {
            // The response was lost; the grant may already be committed.
            const sync = await send(revision, 'sync');
            result = sync.resolved ? sync : await send(sync.balance.revision);
        } else if (error.message.includes('Stale combat transaction')) {
            const sync = await send(revision, 'sync');
            result = await send(sync.balance.revision);
        } else {
            throw error;
        }
    }
    apply(result);
    return result;
}

/** Retry one identical request. On an uncertain shop spend, fence pending
 * requests and reconcile its receipt before allowing the dialog to continue. */
export async function combatShopTransaction(state: PlayerState, planet: string,
    action: CombatShopAction, item?: string,
    outfits?: ReadonlyMap<string, number | { count: number }>,
    quantity?: number,
    escortId?: string): Promise<CombatShopResult> {
    const normalizedOutfits: Array<[string, number]> | undefined = outfits
        ? [...outfits].map(([id, val]) => [id, typeof val === 'number' ? val : val.count]) : undefined;
    const realm = normalizePlayerIdentityRealm(state.gameMode);
    const request = {
        token: getPersistentPlayerToken(undefined, realm), action, planet, item,
        ...(escortId !== undefined ? { escortId } : {}),
        ...(quantity !== undefined ? { quantity } : {}),
        outfits: normalizedOutfits,
        revision: state.combatResources?.revision ?? -1, state: toPersistentPlayerState(state),
    };
    const body = JSON.stringify(request);
    try {
        const result = await fetchCombatShop(body).catch(error => {
            if (error instanceof CombatShopRejected) throw error;
            return fetchCombatShop(body);
        });
        applyCombatReceipt(state, result);
        return result;
    } catch (error) {
        if (action === 'open' && error instanceof CombatShopRejected && error.message.includes('Stale combat transaction')) {
            const syncResult = await fetchCombatShop(JSON.stringify({ ...request, action: 'sync' }));
            applyCombatReceipt(state, syncResult);
            const result = await fetchCombatShop(JSON.stringify({
                ...request,
                revision: state.combatResources?.revision ?? syncResult.balance.revision,
                state: toPersistentPlayerState(state),
            }));
            applyCombatReceipt(state, result);
            return result;
        }
        if (action !== 'open' && action !== 'recover' && action !== 'sync') {
            const result = await fetchCombatShop(JSON.stringify({ ...request, action: 'sync', resolveAction: action }));
            applyCombatReceipt(state, result);
            if (result.resolved || (action === 'close' && result.landed === null)) return result;
        }
        throw error;
    }
}

/** Manually sell `quantity` tons (or all when omitted) of a rare material from the docked planet's Hangar. */
export function combatSellHangarItem(
    state: PlayerState,
    planetId: string,
    commodity: string,
    quantity?: number,
): Promise<CombatShopResult> {
    return combatShopTransaction(state, planetId, 'sell_hangar', commodity, undefined, quantity);
}

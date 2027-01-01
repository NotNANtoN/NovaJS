import * as crypto from 'crypto';
import { Entity } from 'nova_ecs/entity';
import { EntityMap } from 'nova_ecs/entity_map';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { PlanetData } from 'novadatainterface/PlanetData';
import { OreComponent } from '../nova_plugin/asteroid_plugin';
import { BayAmmoComponent, BayWeaponIdComponent } from '../nova_plugin/weapon_plugin';
import { CloakStateComponent } from '../nova_plugin/cloaking_plugin';
import {
    CombatAuthority,
    combatLedger,
    CombatResources,
    copyCombatResources,
    isCombatAmmoId,
    resetAmmoToHullDefaults,
} from '../nova_plugin/combat_resources';
import {
    ArenaProtectionComponent,
    ArenaProtectionStateResource,
    clearEntityPortHostility,
    markArenaShipSpawned,
} from '../nova_plugin/arena_protection_component';
import { BoardingNoticeComponent } from '../nova_plugin/boarding_plugin';
import {
    CONQUEST_STARTING_SHIP_ID,
    ensureConquestPocketState,
} from '../nova_plugin/conquest_config';
import {
    DisabledComponent,
    ExplodingComponent,
    PlayerDeathComponent,
} from '../nova_plugin/death_plugin';
import { DestructionStartedComponent } from '../nova_plugin/destruction_state';
import { DisabledLifecycleComponent } from '../nova_plugin/disabled_plugin';
import { clampFuel } from '../nova_plugin/fuel';
import { ArmorComponent, IonizationComponent, ShieldComponent } from '../nova_plugin/health_plugin';
import { JumpStateComponent } from '../nova_plugin/jump_plugin';
import { LandingStateComponent } from '../nova_plugin/landing_state';
import { AlienGuardianComponent } from '../nova_plugin/alien_guardian_component';
import { NcbRuntime, NcbRuntimeResource } from '../nova_plugin/ncb_runtime';
import { OutfitsStateComponent, outfitsStateFromRecord } from '../nova_plugin/outfit_plugin';
import { PlanetComponent } from '../nova_plugin/planet_plugin';
import {
    HarvestBeamStateComponent,
    HarvestRequestComponent,
} from '../nova_plugin/planetary_harvest_plugin';
import { authorServerTeleport } from '../nova_plugin/server_teleport';
import { TargetComponent } from '../nova_plugin/target_component';
import { WeaponsStateComponent } from '../nova_plugin/weapons_state';
import {
    cloneDecodedPlayerState,
    createInitialPlayerState,
    isStellarDestroyed,
    PersistentPlayerState,
    PlayerStateComponent,
    PlayerStorePort,
    toPersistentPlayerState,
    withComputedFreeSpace,
} from '../nova_plugin/player_state';
import {
    ArenaRealmMode,
    isArenaRealmMode,
    normalizeRealmMode,
    RealmModeResource,
} from '../nova_plugin/realm';
import { ArenaRealmHandlesResource, syncFlightRecordRevision } from '../nova_plugin/server_plugin';
import { ShipComponent, ShipDataComponent } from '../nova_plugin/ship_plugin';
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import {
    recordPilotStellarDestruction,
    recordPilotStellarRegeneration,
} from '../nova_plugin/stellar_damage_plugin';
import { SystemComponent } from '../nova_plugin/nova_plugin';
import { HttpApp, HttpContext, jsonResponse, readJsonBody, textResponse } from './http_app';
import { extractClientIp } from './http_limiter';
import { getServerLogs, redactPilotToken } from './server_log_buffer';

/** Environment variable that enables the debug menu. Unset means disabled. */
export const DEBUG_TOKEN_ENV = 'NOVA_DEBUG_TOKEN';

/**
 * The configured debug token, or undefined when debugging is disabled. The
 * environment wins over nova/settings/server.json so deployments can opt in
 * without editing the image. Blank values count as unset.
 */
export function resolveDebugToken(
    env: Readonly<Record<string, string | undefined>>,
    settingsToken?: string,
): string | undefined {
    const fromEnv = env[DEBUG_TOKEN_ENV]?.trim();
    if (fromEnv) return fromEnv;
    const fromSettings = settingsToken?.trim();
    return fromSettings || undefined;
}

/**
 * Constant-time token comparison. Both sides are hashed first so the compare
 * neither short-circuits nor leaks the expected length.
 */
export function debugTokenMatches(expected: string, provided: unknown): boolean {
    if (typeof provided !== 'string' || provided.length === 0 || provided.length > 512) {
        return false;
    }
    const a = crypto.createHash('sha256').update(expected, 'utf8').digest();
    const b = crypto.createHash('sha256').update(provided, 'utf8').digest();
    return crypto.timingSafeEqual(a, b);
}

/** A pilot's live flight entity on the server. */
export interface DebugPilot {
    entities: EntityMap;
    uuid: string;
    entity: Entity;
    ncbRuntime?: NcbRuntime;
}

export type PilotLocator = (playerToken: string) => DebugPilot | undefined;

/** Finds a pilot's ship in whichever star-system room it is flying in. */
export function pilotLocatorForWorld(
    getWorld: () => World | undefined,
    store: Pick<PlayerStorePort, 'getTokenForPeer'>,
): PilotLocator {
    return playerToken => {
        const root = getWorld();
        if (!root) return undefined;
        for (const roomEntity of root.entities.values()) {
            const room = roomEntity.components.get(SystemComponent);
            if (!room) continue;
            for (const [uuid, entity] of room.entities) {
                const owner = entity.components.get(MultiplayerData)?.owner;
                if (!owner || owner === 'server'
                    || !entity.components.has(PlayerStateComponent)) continue;
                if (store.getTokenForPeer(owner) === playerToken) {
                    return {
                        entities: room.entities, uuid, entity,
                        ncbRuntime: room.resources.get(NcbRuntimeResource),
                    };
                }
            }
        }
        return undefined;
    };
}

export interface ArenaAdmin {
    resetBots(realm: ArenaRealmMode, now?: number): Promise<{
        realm: ArenaRealmMode;
        botResetGeneration: number;
        message: string;
    }>;
    startNewRound(realm: ArenaRealmMode, now?: number): Promise<{
        realm: ArenaRealmMode;
        matchNumber: number;
        pilotsReset: number;
        message: string;
    }>;
}

function roomsForArenaRealm(root: World | undefined, realm: ArenaRealmMode): World[] {
    if (!root) return [];
    const rooms: World[] = [];
    for (const roomEntity of root.entities.values()) {
        const room = roomEntity.components.get(SystemComponent);
        if (!room) continue;
        if (room.resources.get(RealmModeResource) === realm) {
            rooms.push(room);
        }
    }
    return rooms;
}

/**
 * Server-authoritative Arena admin controller bound to the root server World,
 * PlayerStore, and CombatLedger. Strictly isolates each realm ('ffa' vs 'conquest')
 * and never touches Story pilots or the other arcade realm.
 */
export function arenaAdminForWorld(
    getWorld: () => World | undefined,
    store: PlayerStorePort,
    gameData: GameDataInterface,
): ArenaAdmin {
    return {
        async resetBots(realm, now = Date.now()) {
            const root = getWorld();
            const handle = root?.resources.get(ArenaRealmHandlesResource)?.[realm];
            if (!handle) {
                throw new DebugActionError(409, `Arena realm '${realm}' is not active on this server`);
            }
            const alert = 'Admin reset arena bots.';
            const { botResetGeneration } = handle.resetBots(now, alert);
            for (const room of roomsForArenaRealm(root, realm)) {
                for (const entity of room.entities.values()) {
                    if (entity.components.has(PlayerStateComponent)) {
                        entity.components.set(BoardingNoticeComponent, { text: alert });
                    }
                }
            }
            return {
                realm,
                botResetGeneration,
                message: `Reset ${realm.toUpperCase()} bots (gen #${botResetGeneration}).`,
            };
        },

        async startNewRound(realm, now = Date.now()) {
            const root = getWorld();
            const handle = root?.resources.get(ArenaRealmHandlesResource)?.[realm];
            if (!handle) {
                throw new DebugActionError(409, `Arena realm '${realm}' is not active on this server`);
            }
            const nextRoundNumber = handle.controller.getState().matchNumber + 1;
            const alert = `ADMIN STARTED ROUND #${nextRoundNumber} — ALL SHIPS RESET!`;
            const { matchNumber } = handle.resetMatch(now, true, alert);

            const starterHull = await gameData.data.Ship.get(CONQUEST_STARTING_SHIP_ID);
            const baseStarting = store.startingState
                ? await store.startingState()
                : createInitialPlayerState();
            const starterCargoCapacity = Math.max(
                0,
                Math.floor(starterHull.cargoCapacity ?? starterHull.physics.freeCargo ?? 0),
            );
            const starterFuel = Math.max(0, Math.floor(starterHull.fuelCapacity));

            const ledger = combatLedger(store, gameData);
            const realmRooms = roomsForArenaRealm(root, realm);
            const liveByToken = new Map<string, { entityUuid: string; entity: Entity; owner: string; systemId?: string; room: World }>();
            for (const room of realmRooms) {
                const roomSystemId = room.resources.get(SystemIdResource);
                for (const [entityUuid, entity] of room.entities) {
                    const owner = entity.components.get(MultiplayerData)?.owner;
                    if (!owner || owner === 'server' || !entity.components.has(PlayerStateComponent)) {
                        continue;
                    }
                    const token = store.getTokenForPeer(owner);
                    if (token) {
                        liveByToken.set(token, { entityUuid, entity, owner, systemId: roomSystemId, room });
                    }
                }
            }

            const existingByToken = new Map<string, PersistentPlayerState>();
            if (store.listAllPlayers) {
                const persisted = await store.listAllPlayers();
                for (const entry of persisted) {
                    if (normalizeRealmMode(entry.state.gameMode) === realm) {
                        existingByToken.set(entry.token, toPersistentPlayerState(entry.state));
                    }
                }
            }
            for (const [token, authority] of ledger.records) {
                if (authority.retired) continue;
                if (normalizeRealmMode(authority.state.gameMode) === realm
                    && !existingByToken.has(token)) {
                    existingByToken.set(token, toPersistentPlayerState(authority.state));
                }
            }
            for (const [token, { entity }] of liveByToken) {
                const state = entity.components.get(PlayerStateComponent);
                if (state && normalizeRealmMode(state.gameMode) === realm
                    && !existingByToken.has(token)) {
                    existingByToken.set(token, toPersistentPlayerState(state));
                }
            }

            let pilotsReset = 0;
            for (const [token, existing] of existingByToken) {
                // Hard realm isolation guard: never mutate Story or the other arena realm.
                if (normalizeRealmMode(existing.gameMode) !== realm) {
                    continue;
                }
                const live = liveByToken.get(token);
                const starterInstalledOutfits: Record<string, number> = {};
                for (const [id, count] of Object.entries(starterHull.outfits)) {
                    if (Number.isSafeInteger(count) && count > 0 && !isCombatAmmoId(id)) {
                        starterInstalledOutfits[id] = count;
                    }
                }
                const freshPersistent: PersistentPlayerState = {
                    ...toPersistentPlayerState(baseStarting),
                    pilotName: existing.pilotName || baseStarting.pilotName,
                    shipName: existing.shipName || baseStarting.shipName,
                    gender: existing.gender ?? baseStarting.gender,
                    gameMode: realm,
                    ...(realm === 'conquest' && existing.conquestFaction
                        ? { conquestFaction: existing.conquestFaction }
                        : {}),
                    shipId: starterHull.id,
                    cargoCapacity: starterCargoCapacity,
                    holds: [],
                    escorts: [],
                    activeMissions: [],
                    kills: 0,
                    fuel: starterFuel,
                    installedOutfits: starterInstalledOutfits,
                };
                delete freshPersistent.diedAt;
                const fresh = withComputedFreeSpace(freshPersistent);
                ensureConquestPocketState(fresh, true);
                // Keep live online pilots anchored in their active room's system so
                // landing in Frontier/Aurora does not fail with HTTP 409; lastLandedSystem
                // and lastLandedPlanet remain reset to homeworld for respawn/menu.
                if (live?.systemId) {
                    fresh.currentSystem = live.systemId;
                }

                const authority = ledger.getSync(token);
                const prevRevision = Math.max(
                    authority?.balance.revision ?? 0,
                    existing.combatResources?.revision ?? 0,
                );
                const nextBalance: CombatResources = {
                    shipId: starterHull.id,
                    fuel: starterFuel,
                    ammo: {},
                    revision: prevRevision + 1,
                };
                resetAmmoToHullDefaults(nextBalance, starterHull);

                let storeRevision: number | undefined;
                if (store.resetPilotForRound) {
                    storeRevision = await store.resetPilotForRound(token, fresh, nextBalance);
                } else if (store.saveCombatResources) {
                    const saved = store.saveCombatResources(token, nextBalance, fresh.credits, []);
                    if (typeof saved === 'number') {
                        storeRevision = saved;
                    }
                }

                const freshWithBalance = withComputedFreeSpace({
                    ...toPersistentPlayerState(fresh),
                    combatResources: copyCombatResources(nextBalance),
                });

                if (authority && !authority.retired) {
                    authority.balance = copyCombatResources(nextBalance);
                    authority.resetInstalledOutfits(starterHull.outfits);
                    authority.bayResetEpoch++;
                    authority.state = freshWithBalance;
                    authority.holdsRevision = nextBalance.revision;
                    authority.escortsRevision = nextBalance.revision;
                    authority.roundResetRevision = nextBalance.revision;
                    authority.lastRemoteRevision = undefined;
                    authority.clearLandingState();
                    authority.clearPortHostility();
                    authority.clearPendingHealthProjection();
                    authority.receipts.clear();
                    if (storeRevision !== undefined) {
                        syncFlightRecordRevision(authority, storeRevision);
                    }
                    authority.shield = starterHull.physics.shield;
                    authority.armor = starterHull.physics.armor;
                    authority.ionization = 0;
                    authority.maxShield = starterHull.physics.shield;
                    authority.maxArmor = starterHull.physics.armor;
                    authority.maxIonization = starterHull.physics.ionization;
                    authority.system = live?.systemId ?? fresh.currentSystem;
                }

                if (live) {
                    const { entityUuid, entity, owner, room } = live;
                    const protState = room.resources.get(ArenaProtectionStateResource);
                    clearEntityPortHostility(protState, entityUuid);
                    if (entity.uuid !== entityUuid) {
                        clearEntityPortHostility(protState, entity.uuid);
                    }
                    entity.components.delete(ArenaProtectionComponent);
                    entity.components.delete(LandingStateComponent);
                    entity.components.delete(HarvestRequestComponent);
                    entity.components.delete(HarvestBeamStateComponent);
                    entity.components.delete(PlayerDeathComponent);
                    entity.components.delete(DestructionStartedComponent);
                    entity.components.delete(ExplodingComponent);
                    entity.components.delete(DisabledComponent);
                    entity.components.delete(DisabledLifecycleComponent);
                    entity.components.delete(JumpStateComponent);
                    entity.components.delete(CloakStateComponent);
                    entity.components.delete(BayAmmoComponent);
                    const targetComp = entity.components.get(TargetComponent);
                    if (targetComp) {
                        targetComp.target = undefined;
                    }
                    const weaponsState = entity.components.get(WeaponsStateComponent);
                    if (weaponsState) {
                        for (const state of weaponsState.values()) {
                            state.firing = false;
                            state.target = undefined;
                        }
                    }
                    const roomNow = room.resources.get(TimeResource)?.time ?? now;
                    const movement = entity.components.get(MovementStateComponent);
                    if (movement) {
                        let spawnX = realm === 'ffa_mega' ? 1450 : 0;
                        let spawnY = 0;
                        const homePlanetId = fresh.lastLandedPlanet;
                        if (homePlanetId) {
                            for (const candidate of room.entities.values()) {
                                const planetComp = candidate.components.get(PlanetComponent);
                                const planetPos = candidate.components.get(MovementStateComponent)?.position;
                                if (planetComp?.id === homePlanetId && planetPos) {
                                    spawnX = planetPos.x;
                                    spawnY = planetPos.y;
                                    break;
                                }
                            }
                        }
                        authorServerTeleport(entity, movement, owner, roomNow, spawnX, spawnY);
                    }
                    if (protState) {
                        markArenaShipSpawned(protState, entityUuid, roomNow);
                    }
                    entity.components.set(ShipDataComponent, starterHull);
                    entity.components.set(ShipComponent, { id: starterHull.id });
                    entity.components.set(
                        OutfitsStateComponent,
                        outfitsStateFromRecord(starterHull.outfits),
                    );
                    const shield = entity.components.get(ShieldComponent);
                    if (shield) {
                        shield.max = starterHull.physics.shield;
                        shield.current = starterHull.physics.shield;
                    }
                    const armor = entity.components.get(ArmorComponent);
                    if (armor) {
                        armor.max = starterHull.physics.armor;
                        armor.current = starterHull.physics.armor;
                    }
                    const ionization = entity.components.get(IonizationComponent);
                    if (ionization) {
                        ionization.current = 0;
                    }
                    entity.components.set(
                        PlayerStateComponent,
                        cloneDecodedPlayerState(freshWithBalance) ?? freshWithBalance,
                    );
                    entity.components.set(BoardingNoticeComponent, { text: alert });
                    if (authority && !authority.retired) {
                        // Pass explicit revision so recordServerHolds does NOT double-commit.
                        ledger.reconciliation.recordServerHolds(
                            owner,
                            authority,
                            [],
                            nextBalance.revision,
                        );
                        authority.project(entity);
                    }
                    ledger.reconciliation.requestPlayerStateEcho(owner);
                }
                pilotsReset++;
            }

            for (const room of realmRooms) {
                for (const [roomEntityId, roomEntity] of [...room.entities]) {
                    if (
                        roomEntity.components.has(BayWeaponIdComponent)
                        || roomEntity.components.has(OreComponent)
                        || roomEntity.components.has(AlienGuardianComponent)
                    ) {
                        room.entities.delete(roomEntityId);
                    }
                }
                const protState = room.resources.get(ArenaProtectionStateResource);
                if (protState) {
                    protState.portAggroByKey.clear();
                    protState.portWarningsByKey.clear();
                    protState.weaponsJammedUntilByUuid.clear();
                    protState.hydratedAuthorityPortsByUuid.clear();
                    protState.seenAuthorityResetEpochByUuid.clear();
                }
            }

            return {
                realm,
                matchNumber,
                pilotsReset,
                message: `Started Round #${matchNumber} in ${realm.toUpperCase()} (${pilotsReset} pilot${pilotsReset === 1 ? '' : 's'} reset).`,
            };
        },
    };
}

export type DebugActionRequest =
    | { action: 'ship'; shipId: string }
    | { action: 'credits'; mode: 'set' | 'add'; amount: number }
    | { action: 'ammo'; outfitId: string; count: number }
    | { action: 'refuel' }
    | { action: 'repair' }
    | { action: 'stellar'; planetId: string; destroyed: boolean }
    | { action: 'resetArenaBots'; realm?: ArenaRealmMode }
    | { action: 'startNewRound'; realm?: ArenaRealmMode }
    /** Client-applied changes (bits, missions, outfits, date, jumps): logged and authorised only. */
    | { action: 'note'; what: string; detail?: string };

export interface DebugActionResult {
    ok: true;
    balance?: CombatResources;
    credits?: number;
    destroyed?: boolean;
    realm?: ArenaRealmMode;
    matchNumber?: number;
    botResetGeneration?: number;
    pilotsReset?: number;
    message?: string;
}

export class DebugActionError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

const MAX_CREDITS = 2_000_000_000;
const MAX_AMMO = 100_000;
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

function isId(value: unknown): value is string {
    return typeof value === 'string' && ID_PATTERN.test(value);
}

/** Validates an untrusted request body. Returns undefined when malformed. */
export function parseDebugAction(body: unknown): DebugActionRequest | undefined {
    const value = body as Record<string, unknown> | undefined;
    if (!value || typeof value !== 'object') return undefined;
    switch (value.action) {
        case 'ship':
            return isId(value.shipId) ? { action: 'ship', shipId: value.shipId } : undefined;
        case 'credits':
            return (value.mode === 'set' || value.mode === 'add')
                && typeof value.amount === 'number' && Number.isSafeInteger(value.amount)
                && Math.abs(value.amount) <= MAX_CREDITS
                ? { action: 'credits', mode: value.mode, amount: value.amount } : undefined;
        case 'ammo':
            return isId(value.outfitId) && typeof value.count === 'number'
                && Number.isSafeInteger(value.count) && value.count >= 0 && value.count <= MAX_AMMO
                ? { action: 'ammo', outfitId: value.outfitId, count: value.count } : undefined;
        case 'refuel':
        case 'repair':
            return { action: value.action };
        case 'stellar':
            return isId(value.planetId) && typeof value.destroyed === 'boolean'
                ? { action: 'stellar', planetId: value.planetId, destroyed: value.destroyed }
                : undefined;
        case 'resetArenaBots':
        case 'startNewRound':
            if (value.realm === undefined) {
                return { action: value.action };
            }
            return isArenaRealmMode(value.realm)
                ? { action: value.action, realm: value.realm }
                : undefined;
        case 'note':
            return typeof value.what === 'string' && value.what.length > 0 && value.what.length <= 64
                && (value.detail === undefined
                    || typeof value.detail === 'string' && value.detail.length <= 2000)
                ? { action: 'note', what: value.what, detail: value.detail as string | undefined }
                : undefined;
        default:
            return undefined;
    }
}

/**
 * Applies debug actions through the same authorities normal play uses: the
 * combat ledger for hull, fuel, ammo and credits, and the server's copy of
 * the pilot's PlayerState for stellar destruction, so the landing check and
 * every later projection agree with what the menu did.
 */
export class DebugActions {
    constructor(
        private readonly gameData: GameDataInterface,
        private readonly store: PlayerStorePort,
        private readonly locatePilot: PilotLocator = () => undefined,
        private readonly arenaAdmin?: ArenaAdmin,
    ) { }

    private authority(playerToken: string): CombatAuthority {
        // Like the combat shop, never initialize a pilot from an HTTP request.
        const authority = combatLedger(this.store, this.gameData).getSync(playerToken);
        if (!authority || authority.retired) {
            throw new DebugActionError(409, 'Pilot is not loaded on the server; enter flight first');
        }
        return authority;
    }

    private pilot(playerToken: string): DebugPilot {
        const pilot = this.locatePilot(playerToken);
        if (!pilot) throw new DebugActionError(409, 'Pilot is not in flight');
        return pilot;
    }

    private receipt(authority: CombatAuthority, extra: Partial<DebugActionResult> = {}): DebugActionResult {
        return { ok: true, balance: copyCombatResources(authority.balance),
            credits: authority.state.credits, ...extra };
    }

    private async resolveArenaRealm(
        playerToken: string,
        requested: ArenaRealmMode | undefined,
    ): Promise<ArenaRealmMode> {
        if (requested) return requested;
        if (playerToken) {
            const liveState = this.locatePilot(playerToken)?.entity.components.get(PlayerStateComponent);
            const liveMode = normalizeRealmMode(liveState?.gameMode);
            if (isArenaRealmMode(liveMode)) return liveMode;
            const auth = combatLedger(this.store, this.gameData).getSync(playerToken);
            const authMode = normalizeRealmMode(auth?.state.gameMode);
            if (isArenaRealmMode(authMode)) return authMode;
            const stored = await this.store.get(playerToken);
            const storedMode = normalizeRealmMode(stored?.gameMode);
            if (isArenaRealmMode(storedMode)) return storedMode;
        }
        throw new DebugActionError(400, 'Specify target arena realm (ffa or conquest)');
    }

    async run(playerToken: string, request: DebugActionRequest): Promise<DebugActionResult> {
        switch (request.action) {
            case 'note':
                return { ok: true };
            case 'ship':
                return this.switchShip(playerToken, request.shipId);
            case 'credits': {
                const authority = this.authority(playerToken);
                const base = request.mode === 'add' ? authority.state.credits : 0;
                const credits = Math.min(MAX_CREDITS, Math.max(0, base + request.amount));
                authority.state.credits = credits;
                const state = this.locatePilot(playerToken)?.entity.components.get(PlayerStateComponent);
                if (state) state.credits = credits;
                authority.commit();
                return this.receipt(authority);
            }
            case 'ammo': {
                const authority = this.authority(playerToken);
                if (!isCombatAmmoId(request.outfitId)) {
                    throw new DebugActionError(400, `${request.outfitId} is not ledger ammunition`);
                }
                authority.balance.ammo[request.outfitId] = request.count;
                authority.commit();
                return this.receipt(authority);
            }
            case 'refuel': {
                const authority = this.authority(playerToken);
                const hull = await this.gameData.data.Ship.get(authority.balance.shipId);
                const fuelCap = await combatLedger(this.store, this.gameData).loadEffectiveFuelCapacity(
                    hull,
                    authority.authoritativeOutfitEntries(),
                );
                authority.balance.fuel = Math.max(0, fuelCap);
                authority.commit();
                return this.receipt(authority);
            }
            case 'repair': {
                const authority = this.authority(playerToken);
                const { entity } = this.pilot(playerToken);
                const shield = entity.components.get(ShieldComponent);
                const armor = entity.components.get(ArmorComponent);
                const ionization = entity.components.get(IonizationComponent);
                if (shield) { shield.current = shield.max; authority.shield = shield.max; }
                if (armor) { armor.current = armor.max; authority.armor = armor.max; }
                if (ionization) { ionization.current = 0; authority.ionization = 0; }
                return this.receipt(authority);
            }
            case 'stellar':
                return this.setStellar(playerToken, request.planetId, request.destroyed);
            case 'resetArenaBots': {
                if (!this.arenaAdmin) {
                    throw new DebugActionError(501, 'Arena admin controls are unavailable');
                }
                const realm = await this.resolveArenaRealm(playerToken, request.realm);
                const result = await this.arenaAdmin.resetBots(realm);
                return {
                    ok: true,
                    realm: result.realm,
                    botResetGeneration: result.botResetGeneration,
                    message: result.message,
                };
            }
            case 'startNewRound': {
                if (!this.arenaAdmin) {
                    throw new DebugActionError(501, 'Arena admin controls are unavailable');
                }
                const realm = await this.resolveArenaRealm(playerToken, request.realm);
                const result = await this.arenaAdmin.startNewRound(realm);
                const callerAuth = playerToken
                    ? combatLedger(this.store, this.gameData).getSync(playerToken)
                    : undefined;
                const callerInWipedRealm = Boolean(
                    callerAuth && !callerAuth.retired
                    && normalizeRealmMode(callerAuth.state.gameMode) === result.realm,
                );
                return {
                    ok: true,
                    realm: result.realm,
                    matchNumber: result.matchNumber,
                    pilotsReset: result.pilotsReset,
                    message: result.message,
                    ...(callerInWipedRealm && callerAuth ? {
                        balance: copyCombatResources(callerAuth.balance),
                        credits: callerAuth.state.credits,
                    } : {}),
                };
            }
        }
    }

    private async switchShip(playerToken: string, shipId: string): Promise<DebugActionResult> {
        const ids = await this.gameData.ids;
        if (!ids.Ship.includes(shipId)) throw new DebugActionError(400, `Unknown ship ${shipId}`);
        const hull = await this.gameData.data.Ship.get(shipId);
        const preAuthority = this.authority(playerToken);
        const ledger = combatLedger(this.store, this.gameData);
        const nextCargoCapacity = await ledger.loadCargoCapacity(
            hull,
            Object.entries(hull.outfits),
            preAuthority.state.escorts,
        );
        const nextFuelCapacity = await ledger.loadEffectiveFuelCapacity(
            hull,
            Object.entries(hull.outfits),
        );
        // Re-read after the await: the pilot may have landed or left.
        const authority = this.authority(playerToken);
        if (authority.landed) throw new DebugActionError(409, 'Take off before switching ships');
        authority.balance.shipId = hull.id;
        authority.balance.fuel = clampFuel(authority.balance.fuel, nextFuelCapacity);
        resetAmmoToHullDefaults(authority.balance, hull);
        authority.resetInstalledOutfits(hull.outfits);
        authority.state.cargoCapacity = nextCargoCapacity;
        authority.bayResetEpoch++;
        authority.commit();
        const entity = this.locatePilot(playerToken)?.entity;
        if (entity) {
            // Hull data first, so providers keyed on Ship see the new hull,
            // then the hull's stock outfits (server-side weapons follow them).
            entity.components.set(ShipDataComponent, hull);
            entity.components.set(ShipComponent, { id: hull.id });
            entity.components.set(OutfitsStateComponent, new Map(
                Object.entries(hull.outfits).map(([id, count]) => [id, { count }])));
            authority.project(entity);
        }
        return this.receipt(authority);
    }

    private async setStellar(playerToken: string, planetId: string,
        destroyed: boolean): Promise<DebugActionResult> {
        const ids = await this.gameData.ids;
        if (!ids.Planet.includes(planetId)) throw new DebugActionError(400, `Unknown stellar ${planetId}`);
        const planet: PlanetData = await this.gameData.data.Planet.get(planetId);
        const pilot = this.pilot(playerToken);
        const reconciliation = combatLedger(this.store, this.gameData).reconciliation;
        const changed = destroyed
            ? recordPilotStellarDestruction(pilot.entities, pilot.uuid, planet,
                this.gameData, pilot.ncbRuntime, reconciliation)
            : recordPilotStellarRegeneration(pilot.entities, pilot.uuid, planet,
                this.gameData, pilot.ncbRuntime, reconciliation);
        const state = pilot.entities.get(pilot.uuid)?.components.get(PlayerStateComponent);
        return {
            ok: true,
            destroyed: state ? isStellarDestroyed(state, planetId) : destroyed,
            message: changed ? undefined : `Already ${destroyed ? 'destroyed' : 'intact'}`,
        };
    }
}

export interface DebugRouteOptions {
    /** Undefined disables the debug routes (they answer 404). */
    token?: string;
    locatePilot?: PilotLocator;
    arenaAdmin?: ArenaAdmin;
    log?: (message: string) => void;
    /** Failed token checks per client before it is throttled. */
    maxFailures?: number;
    failureWindowMs?: number;
}

/**
 * Mounts `/debug/*`. Must run before the index.html catch-all, which would
 * otherwise answer every unknown path with 200.
 */
export function setupDebugRoutes(
    app: HttpApp,
    gameData: GameDataInterface,
    store: PlayerStorePort | undefined,
    options: DebugRouteOptions,
    maxBodyBytes = 64 * 1024,
): void {
    const token = options.token?.trim();
    if (!token || !store) {
        app.use('/debug', () => textResponse('Not found', 404));
        return;
    }
    const log = options.log ?? (message => console.log(message));
    const actions = new DebugActions(gameData, store, options.locatePilot, options.arenaAdmin);
    const maxFailures = options.maxFailures ?? 20;
    const windowMs = options.failureWindowMs ?? 10 * 60_000;
    const failures = new Map<string, { count: number; resetAt: number }>();

    const checkAuthorized = (ctx: HttpContext, provided: unknown): Response | undefined => {
        const key = extractClientIp(ctx);
        const now = Date.now();
        const entry = failures.get(key);
        if (entry && entry.resetAt <= now) failures.delete(key);
        const current = failures.get(key);
        if (current && current.count >= maxFailures) {
            return textResponse('Too many failed debug attempts', 429, { 'Cache-Control': 'no-store' });
        }
        if (debugTokenMatches(token, provided)) return undefined;
        failures.set(key, {
            count: (current?.count ?? 0) + 1,
            resetAt: current?.resetAt ?? now + windowMs,
        });
        if (failures.size > 4096) failures.delete(failures.keys().next().value!);
        log(`[DEBUG] Rejected debug token from ${key} (${ctx.method} ${ctx.path})`);
        return textResponse('Forbidden', 403, { 'Cache-Control': 'no-store' });
    };

    app.get('/debug/status', ctx => {
        const denied = checkAuthorized(ctx, ctx.url.searchParams.get('token'));
        if (denied) return denied;
        return jsonResponse({ ok: true }, 200, { 'Cache-Control': 'no-store' });
    });

    app.get('/debug/logs', ctx => {
        const denied = checkAuthorized(ctx, ctx.url.searchParams.get('token'));
        if (denied) return denied;
        const rawLimit = ctx.url.searchParams.get('limit');
        const parsedLimit = rawLimit !== null ? Number(rawLimit) : undefined;
        const limit = parsedLimit !== undefined && Number.isFinite(parsedLimit)
            ? Math.max(1, Math.min(200, Math.floor(parsedLimit)))
            : 200;
        return jsonResponse({ ok: true, entries: getServerLogs(limit) }, 200, { 'Cache-Control': 'no-store' });
    });

    app.post('/debug/action', async ctx => {
        const rawBody = await readJsonBody(ctx.req, maxBodyBytes);
        const body = (rawBody && typeof rawBody === 'object')
            ? rawBody as Record<string, unknown>
            : undefined;
        const denied = checkAuthorized(ctx, body?.token);
        if (denied) return denied;
        const request = parseDebugAction(body);
        if (!request) {
            return textResponse('Invalid debug action', 400, { 'Cache-Control': 'no-store' });
        }
        const rawPlayerToken = body?.playerToken;
        const playerTokenOptional = (request.action === 'resetArenaBots'
            || request.action === 'startNewRound') && request.realm !== undefined;
        let playerToken = '';
        if (typeof rawPlayerToken === 'string' && rawPlayerToken.length > 0 && rawPlayerToken.length <= 128) {
            playerToken = rawPlayerToken;
        } else if (!playerTokenOptional) {
            return textResponse('Missing player token', 400, { 'Cache-Control': 'no-store' });
        }
        const { action, ...details } = request;
        const pilotTag = playerToken ? `[${redactPilotToken(playerToken)}]` : '[admin]';
        try {
            const result = await actions.run(playerToken, request);
            log(`[DEBUG] ${pilotTag} ${action} ${JSON.stringify(details)} ok (from ${extractClientIp(ctx)})`);
            return jsonResponse(result, 200, { 'Cache-Control': 'no-store' });
        } catch (error) {
            const status = error instanceof DebugActionError ? error.status : 500;
            const message = error instanceof Error ? error.message : String(error);
            log(`[DEBUG] ${pilotTag} ${action} ${JSON.stringify(details)} failed: ${message}`);
            return textResponse(message, status, { 'Cache-Control': 'no-store' });
        }
    });

    app.use('/debug', () => textResponse('Not found', 404));
}

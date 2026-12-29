import * as t from 'io-ts';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { WeaponData, ammoOutfitIds } from 'novadatainterface/WeaponData';
import { Emit, Entities, GetEntity, UUID } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { Entity } from 'nova_ecs/entity';
import { EntityMap } from 'nova_ecs/entity_map';
import { EcsEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import {
    CommunicatorResource,
    excludeFromStateHash,
    InboundMultiplayerPhase,
    MultiplayerData,
    replicationPolicies,
    ServerClockOffsetResource,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { Time, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { NetworkTimingResource } from 'nova_ecs/plugins/network_timing';
import { MovementStateComponent, MovementSystem, RemoteMovementPresentationSystem } from 'nova_ecs/plugins/movement_plugin';
import { Provide } from 'nova_ecs/provide';
import { System } from 'nova_ecs/system';
import { mod } from '../util/mod';
import { ControlStateEvent } from './control_state_event';
import {
    FiredShot,
    isPointDefenseGuidance,
    SourceComponent,
    WeaponEntries,
    WeaponEntry,
    WeaponLocalState,
    WeaponsComponent,
    WeaponsLocalState,
} from './fire_weapon_plugin';
import {
    applyPortDefenseResponseToWorld,
    ArenaProtectionState,
    ArenaProtectionStateResource,
    BeamDischargeSegment,
    evaluatePortDefenseOnWeaponDischarge,
    isShipProtectedByEntity,
    isShipWeaponsJammed,
    resolveConquestEntityFaction,
    stripProtectedTargetForAttacker,
} from './arena_protection_component';
import {
    AppliedDamageEvent,
    LastAttackerComponent,
    ZeroArmorEvent,
} from './damage_events';
import { BoardingNoticeComponent } from './boarding_notice';
import { CloakStateComponent } from './cloak_state';
import { SoundEvent } from './sound_event';

const EMP_JAM_SOUND_COOLDOWN_MS = 600;
const lastEmpJamBuzzAt = new WeakMap<Entity, number>();
import { ConquestBotComponent, isBotRogue, isConquestMode } from './conquest_config';
import { areSameFleet, resolveFleetRootUuid } from './fleet_lineage';
import {
    FireIntent,
    FireIntentComponent,
    FireIntentShot,
    FireLog,
    FireLogComponent,
    FireSyncLocalState,
    FireSyncPlugin,
    getFireSyncLocalState,
    fireLogSequence,
    newFireLogsAfter,
    rememberSpawnedShot,
    loggedShotEntityId,
    makeFireLogShot,
    newShotsAfter,
    pushShot,
    recordRejectedShot,
} from './fire_sync';
import { GameDataResource } from './game_data_resource';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { WeaponsState, WeaponsStateComponent, WeaponState } from './weapons_state';
import { ArmorComponent } from './health_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { randomShotSeed } from './shot_rng';
import { OutfitsState, OutfitsStateComponent } from './outfit_plugin';
import {
    FireCadence,
    FireCadenceShotContext,
    resolveEffectiveReloadMs,
} from './fire_cadence';
import { DisabledComponent, PlayerDeathComponent } from './death_plugin';
import { JumpStateComponent } from './jump_plugin';
import { LandingStateComponent } from './landing_state';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import { isVellosHullId } from './fuel_regen_plugin';
import {
    VELLOS_CREATE_DART_ID,
    VELLOS_CREATE_DART_INITIAL_CHARGES,
    VELLOS_NATIVE_CREATE_DART_OUTFIT_ID,
} from './vellos_disciplines';
import { canPay, withCost, CombatAuthority, CombatAuthorityComponent } from './combat_resources';
import { PlayerState, PlayerStateComponent } from './player_state';
import { SystemIdResource } from './system_id_resource';
import { RealmGameMode, RealmModeResource } from './realm';
import { TargetComponent } from './target_component';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { clampLagMs, LagCompensationComponent, MAX_LAG_COMPENSATION_MS } from './lag_compensation';
import { CreateTime } from './create_time';
import {
    CombatTelemetryResource,
    CombatTelemetryState,
    recordServerBayLaunchTelemetry,
    recordServerShotIntentTelemetry,
} from './combat_telemetry';

// Keep payment data on the entity, not keyed by revocable Immer draft identity.
// Local cadence owns burst boundaries; replay and submunitions bypass this state.
export const WeaponBurstPaymentsComponent =
    new Component<Map<string, Set<number>>>('WeaponBurstPaymentsComponent');

export const NpcWeaponFuelComponent = new Component<{ current: number }>('NpcWeaponFuel');
export const NpcWeaponAmmoComponent = new Component<Map<string, number>>('NpcWeaponAmmo');
const PlayerBurstPaymentsComponent = new Component<Map<string, { token: number; copies: Set<number> }>>('PlayerBurstPayments');

export const BAY_WEAPON_FIGHTER_OUTFIT: Readonly<Record<string, string>> = {
    'nova:149': 'nova:158', // Viper Bay -> Viper
    'nova:150': 'nova:160', // Anaconda Bay -> Anaconda
    'nova:151': 'nova:162', // Firebird Bay -> Firebird
    'nova:152': 'nova:164', // Phoenix Bay -> Phoenix
    'nova:153': 'nova:166', // Thunderhead Bay -> Thunderhead
    'nova:154': 'nova:168', // Manta Bay -> Manta
    'nova:169': 'nova:219', // Pirate Viper Bay -> Pirate Viper
    'nova:176': 'nova:285', // Pirate Thunderhead Bay -> Pirate Thunderhead
    'nova:192': 'nova:299', // Rebel Viper Bay -> Rebel Viper
    'nova:175': 'nova:226', // Create Dart (retail weapon ID) -> Dart
    'nova:207': 'nova:226', // Create Dart (legacy fixture ID) -> Dart
};

export const BayWeaponIdComponent = new Component<string>('BayWeaponId');
export const BayAmmoState = t.record(t.string, t.number);
export type BayAmmoState = t.TypeOf<typeof BayAmmoState>;
export const BayAmmoComponent = new Component<BayAmmoState>('BayAmmoComponent');
replicationPolicies.register(BayAmmoComponent, {
    codec: BayAmmoState,
    authority: 'server',
});
excludeFromStateHash(BayAmmoComponent.name);

const WEAPON_NOTICE_COOLDOWN_MS = 2_000;
const lastWeaponNotice = new WeakMap<Entity, { key: string; at: number }>();

function postThrottledWeaponNotice(
    entity: Entity,
    key: string,
    text: string,
    nowMs: number,
): void {
    if (entity.components.has(BoardingNoticeComponent)) {
        return;
    }
    const prev = lastWeaponNotice.get(entity);
    if (prev && prev.key === key && nowMs >= prev.at && nowMs - prev.at < WEAPON_NOTICE_COOLDOWN_MS) {
        return;
    }
    lastWeaponNotice.set(entity, { key, at: nowMs });
    entity.components.set(BoardingNoticeComponent, { text });
}

function getBayMaxCapacityFromState(
    weaponId: string,
    outfits?: OutfitsState,
    playerState?: PlayerState,
): number {
    const isCreateDart = weaponId === 'nova:175' || weaponId === 'nova:207';
    const hasFocusCreateDart = isCreateDart
        && (outfits?.get(VELLOS_CREATE_DART_ID)?.count ?? 0) > 0
        && (outfits?.get(VELLOS_NATIVE_CREATE_DART_OUTFIT_ID)?.count ?? 0) <= 0;
    const defaultCap = isCreateDart
        ? (hasFocusCreateDart ? VELLOS_CREATE_DART_INITIAL_CHARGES : 3)
        : 4;
    const maxCapLimit = isCreateDart ? 6 : 12;
    const fighterOutfitId = BAY_WEAPON_FIGHTER_OUTFIT[weaponId];
    if (!fighterOutfitId) {
        return defaultCap;
    }
    const playerAmmo = playerState?.combatResources?.ammo;
    const outfitCount = outfits?.get(fighterOutfitId)?.count ?? 0;
    const ledgerCount = playerAmmo && Object.prototype.hasOwnProperty.call(playerAmmo, fighterOutfitId)
        ? playerAmmo[fighterOutfitId]
        : 0;
    const installed = Math.max(outfitCount, ledgerCount);
    if (Number.isFinite(installed) && installed > 0) {
        return Math.min(maxCapLimit, Math.max(defaultCap, Math.floor(installed)));
    }
    return defaultCap;
}

export function countActiveBayFighters(
    entities: EntityMap,
    carrierUuid: string,
    weaponId: string,
): number {
    let active = 0;
    for (const ent of entities.values()) {
        if (
            ent.components.get(SourceComponent) === carrierUuid
            && ent.components.get(BayWeaponIdComponent) === weaponId
        ) {
            active++;
        }
    }
    return active;
}

export function getBayMaxCapacity(entity: Entity, weaponId: string): number {
    return getBayMaxCapacityFromState(
        weaponId,
        entity.components.get(OutfitsStateComponent),
        entity.components.get(PlayerStateComponent),
    );
}

export function getNpcBayMaxCapacity(entity: Entity, weaponId: string): number {
    return getBayMaxCapacity(entity, weaponId);
}

export function getBayRemainingCount(entity: Entity, weaponId: string): number {
    const bayAmmo = entity.components.get(BayAmmoComponent);
    if (bayAmmo && Object.prototype.hasOwnProperty.call(bayAmmo, weaponId)) {
        const val = bayAmmo[weaponId];
        return Number.isFinite(val) ? Math.max(0, Math.floor(val)) : 0;
    }
    return getBayMaxCapacity(entity, weaponId);
}

export function getWeaponOutfitAmmoCount(
    weapon: WeaponData,
    outfits?: OutfitsState,
    playerState?: PlayerState,
): number | undefined {
    if (weapon.ammoType === 'unlimited' || weapon.ammoType[0] === 'energy') {
        return undefined;
    }
    const ids = ammoOutfitIds(weapon.ammoType);
    if (ids.length === 0) {
        return undefined;
    }
    const combatAmmo = playerState?.combatResources?.ammo;
    let total = 0;
    for (const id of ids) {
        const raw = combatAmmo && Object.prototype.hasOwnProperty.call(combatAmmo, id)
            ? combatAmmo[id]
            : outfits?.get(id)?.count ?? 0;
        if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
            total += Math.floor(raw);
        }
    }
    return total;
}

export function getSecondaryWeaponAmmoCount(
    weapon: WeaponData,
    outfits?: OutfitsState,
    playerState?: PlayerState,
    bayAmmo?: BayAmmoState,
): number | undefined {
    if (weapon.type === 'BayWeaponData') {
        if (bayAmmo && Object.prototype.hasOwnProperty.call(bayAmmo, weapon.id)) {
            const val = bayAmmo[weapon.id];
            return Number.isFinite(val) ? Math.max(0, Math.floor(val)) : 0;
        }
        return getBayMaxCapacityFromState(weapon.id, outfits, playerState);
    }
    return getWeaponOutfitAmmoCount(weapon, outfits, playerState);
}

function resolveValidBrowserBayTarget(
    carrierUuid: string,
    carrier: Entity,
    rawTarget: string | undefined,
    entities: EntityMap,
    nowMs = 0,
): { target?: string; missingTarget: boolean } {
    if (!rawTarget || rawTarget === carrierUuid || areSameFleet(carrierUuid, rawTarget, entities)) {
        return { missingTarget: true };
    }
    const targetEnt = entities.get(rawTarget);
    if (
        !targetEnt
        || !targetEnt.components.has(ShipComponent)
        || targetEnt.components.has(DestructionStartedComponent)
        || targetEnt.components.has(PlayerDeathComponent)
        || targetEnt.components.get(DisabledComponent) === true
    ) {
        return { missingTarget: true };
    }
    const targetCloak = targetEnt.components.get(CloakStateComponent);
    if (targetCloak?.cloaked && (targetCloak.alpha ?? 1) < 0.5) {
        return { missingTarget: true };
    }
    const carrierRootUuid = resolveFleetRootUuid(carrierUuid, entities, carrier);
    const targetRootUuid = resolveFleetRootUuid(rawTarget, entities, targetEnt);
    const carrierRootEnt = entities.get(carrierRootUuid) ?? carrier;
    const targetRootEnt = entities.get(targetRootUuid) ?? targetEnt;
    const carrierPlayer = carrierRootEnt.components.get(PlayerStateComponent);
    const targetPlayer = targetRootEnt.components.get(PlayerStateComponent)
        ?? targetEnt.components.get(PlayerStateComponent);
    const isConquestFactionWar = Boolean(
        (carrierPlayer && isConquestMode(carrierPlayer))
        || (targetPlayer && isConquestMode(targetPlayer)),
    );
    if (isConquestFactionWar) {
        const attackerGovt = resolveConquestEntityFaction(carrierRootEnt, entities);
        const victimGovt = resolveConquestEntityFaction(targetRootEnt, entities);
        const targetBot = targetRootEnt.components.get(ConquestBotComponent)
            ?? targetEnt.components.get(ConquestBotComponent);
        if (
            attackerGovt !== undefined
            && victimGovt !== undefined
            && attackerGovt === victimGovt
            && !isBotRogue(targetBot, nowMs)
        ) {
            return { missingTarget: true };
        }
    }
    const allowedTarget = stripProtectedTargetForAttacker(rawTarget, entities, carrier, false);
    if (!allowedTarget) {
        return { missingTarget: false };
    }
    return { target: allowedTarget, missingTarget: false };
}

export function getNpcDefaultAmmoCapacity(weapon: WeaponData): number {
    if (!('damage' in weapon) || !weapon.damage) {
        return 14;
    }
    const damage = (weapon.damage.shield ?? 0) + (weapon.damage.armor ?? 0);
    if (damage >= 65) {
        return 6;
    }
    if (damage >= 30) {
        return 10;
    }
    return 14;
}

function fireWithCost(
    entity: Entity,
    weapon: WeaponData,
    platform: 'node' | 'browser',
    owner: string,
    fire: () => FiredShot | undefined,
    paidCopies?: Set<number>,
    copy = 0,
    telemetry?: CombatTelemetryState,
    nowMs = 0,
    predictedInStep = 0,
): FiredShot | undefined {
    if (weapon.ammoType === 'unlimited') {
        if (weapon.type === 'BayWeaponData' && platform === 'node' && owner === 'server') {
            let npcAmmo = entity.components.get(NpcWeaponAmmoComponent);
            if (!npcAmmo) {
                npcAmmo = new Map();
                entity.components.set(NpcWeaponAmmoComponent, npcAmmo);
            }
            const maxCap = getNpcBayMaxCapacity(entity, weapon.id);
            const remaining = npcAmmo.get(weapon.id) ?? maxCap;
            if (remaining <= 0) {
                return undefined;
            }
            const fired = fire();
            if (fired) {
                npcAmmo.set(weapon.id, remaining - 1);
                paidCopies?.add(copy);
                recordServerBayLaunchTelemetry(undefined, telemetry);
            }
            return fired;
        }
        return fire();
    }
    // Prediction/replay never changes authoritative resource balances,
    // but must still respect empty fuel/energy and finite outfit ammo so client
    // weapons do not fire vanishing ghost shots.
    if (platform !== 'node' || owner !== 'server') {
        if (paidCopies?.has(copy)) {
            return fire();
        }
        if (weapon.ammoType[0] === 'energy') {
            const cost = weapon.ammoType[1];
            const state = entity.components.get(PlayerStateComponent);
            const availableFuel = state ? (state.combatResources?.fuel ?? state.fuel ?? 0) : 0;
            if (state && Number.isFinite(cost) && cost > 0 && availableFuel < cost) {
                return undefined;
            }
        } else {
            const outfits = entity.components.get(OutfitsStateComponent);
            const state = entity.components.get(PlayerStateComponent);
            if (outfits !== undefined || state?.combatResources !== undefined) {
                const remaining = getWeaponOutfitAmmoCount(weapon, outfits, state) ?? 0;
                if (remaining - predictedInStep < 1) {
                    if (platform === 'browser' && entity.components.has(PlayerShipSelector)) {
                        postThrottledWeaponNotice(
                            entity,
                            `ammo:${weapon.id}`,
                            `Out of ammo: ${weapon.name}`,
                            nowMs,
                        );
                    }
                    return undefined;
                }
            }
        }
        const fired = fire();
        if (fired) {
            paidCopies?.add(copy);
        }
        return fired;
    }
    if (paidCopies?.has(copy)) return fire();
    if (weapon.ammoType[0] === 'energy') {
        const cost = weapon.ammoType[1];
        const state = entity.components.get(PlayerStateComponent);
        let tank = entity.components.get(NpcWeaponFuelComponent);
        if (!tank) {
            tank = { current: state?.fuel ?? entity.components.get(ShipDataComponent)?.fuelCapacity ?? 0 };
            entity.components.set(NpcWeaponFuelComponent, tank);
        }
        const fuel = state?.fuel ?? tank.current;
        if (!Number.isFinite(cost) || cost < 0 || !Number.isFinite(fuel) || fuel < cost) return undefined;
        const fired = fire();
        if (fired) {
            tank.current = fuel - cost;
            if (state) state.fuel = tank.current;
            paidCopies?.add(copy);
        }
        return fired;
    }
    const outfits = entity.components.get(OutfitsStateComponent);
    if (!outfits) {
        return undefined;
    }

    const matchingAmmoIds = ammoOutfitIds(weapon.ammoType);
    const hasExplicitAmmoOutfit = matchingAmmoIds.some(id => outfits.has(id));

    // If the entity has an explicit ammo outfit (player inventory or explicit test setup),
    // strictly enforce inventory counts.
    if (hasExplicitAmmoOutfit || entity.components.has(PlayerStateComponent)) {
        const ammoId = matchingAmmoIds.find(id => {
            const count = outfits.get(id)?.count;
            return Number.isSafeInteger(count) && count! >= 1;
        });
        const ammo = ammoId === undefined ? undefined : outfits.get(ammoId);
        if (ammoId === undefined || !ammo || !Number.isSafeInteger(ammo.count) || ammo.count < 1) {
            return undefined;
        }
        const fired = fire();
        if (fired) {
            const guidance = 'guidance' in weapon ? weapon.guidance : undefined;
            const isSecondaryOrMissile = weapon.fireGroup === 'secondary'
                || guidance === 'guided'
                || guidance === 'rocket'
                || guidance === 'freefallBomb';
            const isPersistentCombatNpc = !entity.components.has(PlayerStateComponent)
                && !isSecondaryOrMissile
                && (entity.components.has(ConquestBotComponent)
                    || entity.components.has(SourceComponent));
            const nextCount = isPersistentCombatNpc
                ? Math.max(1, ammo.count - 1)
                : ammo.count - 1;
            if (nextCount !== ammo.count) {
                outfits.set(ammoId, { ...ammo, count: nextCount });
                // Only notify OutfitsStateComponent change listeners on player ships;
                // mutating the map in-place on NPCs avoids re-running ProvideAsync
                // (OutfitWeaponProvider & ShipPhysicsProvider) on every chaingun/missile round.
                if (entity.components.has(PlayerStateComponent)) {
                    entity.components.set(OutfitsStateComponent, outfits);
                }
            }
            paidCopies?.add(copy);
        }
        return fired;
    }

    // Otherwise, this is a retail NPC ship with a launcher outfit but no separate ammo item.
    // Give it an NPC combat magazine so it can fire its secondary weapons in combat.
    let npcAmmo = entity.components.get(NpcWeaponAmmoComponent);
    if (!npcAmmo) {
        npcAmmo = new Map();
        entity.components.set(NpcWeaponAmmoComponent, npcAmmo);
    }
    const currentCount = npcAmmo.get(weapon.id) ?? getNpcDefaultAmmoCapacity(weapon);
    if (currentCount <= 0) {
        return undefined;
    }
    const fired = fire();
    if (fired) {
        npcAmmo.set(weapon.id, currentCount - 1);
        paidCopies?.add(copy);
    }
    return fired;
}

/**
 * Avoid an accidental large projectile burst after a stalled tab or server.
 * Simultaneous weapons still fire a complete salvo, so the limit is approximate
 * when a single salvo contains more than this many projectiles.
 */
export const MAX_WEAPON_PROJECTILES_PER_STEP = 16;

export function worldOwnsWeaponCadence(
    platform: 'node' | 'browser',
    owner: string,
    communicatorUuid: string | undefined,
): boolean {
    return platform === 'node'
        ? owner === 'server'
        : communicatorUuid !== undefined && owner === communicatorUuid;
}

/** Client clock facts needed to stamp a predicted shot for the server. */
export interface ShotClock {
    /** Local minus server time. */
    serverOffset: number;
    /** How far in the past remote entities are presented. */
    viewDelayMs: number;
}

function recordOwnedShot(
    entity: Entity,
    platform: 'node' | 'browser',
    weaponId: string,
    seed: number,
    exitIndex: number,
    fired: Omit<FiredShot, 'entity'>,
    time: Time,
    sync: FireSyncLocalState,
    intent: FireIntent | undefined,
    log: FireLog | undefined,
    shotClock?: ShotClock,
): { intent: FireIntent | undefined, log: FireLog | undefined } {
    const seq = sync.nextSeq++;
    rememberSpawnedShot(sync, seq, platform === 'browser');
    const event: FireIntentShot = { seq, weaponId, seed, exitIndex };
    if (fired.target !== undefined) {
        event.target = fired.target;
    }
    if (platform === 'browser' && shotClock && fired.position
        && fired.rotation && fired.sourceVelocity
        && Number.isFinite(fired.inaccuracy)) {
        // Let the server fire from exactly what this client predicted.
        event.at = time.time - shotClock.serverOffset;
        event.position = Position.fromVectorLike(fired.position);
        event.rotation = Angle.fromAngleLike(fired.rotation);
        event.sourceVelocity = new Vector(
            fired.sourceVelocity.x, fired.sourceVelocity.y);
        event.inaccuracy = fired.inaccuracy;
        event.viewDelayMs = shotClock.viewDelayMs;
    }
    if (platform === 'browser') {
        if (intent) {
            pushShot(intent.shots, event);
            entity.components.set(FireIntentComponent, intent);
        } else {
            intent = { shots: [event] };
            entity.components.set(FireIntentComponent, intent);
        }
    } else {
        const logSeq = sync.nextLogSeq++;
        const logged = makeFireLogShot(
            event, time.time, fired.position, fired.rotation, {
                logSeq,
                sourceVelocity: fired.sourceVelocity,
                target: fired.target,
                inaccuracy: fired.inaccuracy,
            });
        sync.highestLogSeq = Math.max(sync.highestLogSeq, logSeq);
        sync.spawnedSeqs.delete(seq);
        if (log) {
            pushShot(log.shots, logged);
        } else {
            log = { shots: [logged] };
            entity.components.set(FireLogComponent, log);
        }
    }
    return { intent, log };
}

function fireEventEntityId(
    weapon: { syncAsFireEvent: boolean },
    source: string,
    seq: number,
): { entityId: string } | undefined {
    if (weapon.syncAsFireEvent === false) {
        return undefined;
    }
    return { entityId: loggedShotEntityId(source, seq) };
}

export function clearWeaponFiringState(
    weaponsState: WeaponsState,
    weaponsLocalState: WeaponsLocalState,
): void {
    for (const [id, state] of weaponsState) {
        state.firing = false;
        const localState = weaponsLocalState.get(id);
        localState.shotsOwed = 0;
        localState.burstCount = 0;
        localState.reloadingBurst = false;
        localState.wasFiring = false;
        localState.pressObserved = false;
        localState.releaseAfterStep = false;
    }
}

function getWeaponCount(state: WeaponState) {
    return Math.max(0, Math.floor(state.count));
}

function getBurstLimit(weapon: WeaponData, count: number) {
    if (weapon.burstCount <= 0) {
        return Infinity;
    }

    // A simultaneous firing opportunity is one salvo. Otherwise, every
    // installed copy contributes its own shot to the burst.
    return weapon.burstCount * (weapon.fireSimultaneously ? 1 : count);
}

function addShotsOwed(weapon: WeaponData, state: WeaponState,
    localState: WeaponLocalState, time: Time, reloadingBurst: boolean,
    maxFireCalls: number) {
    const count = getWeaponCount(state);
    const baseReload = resolveEffectiveReloadMs(weapon);
    const reloadTime = reloadingBurst ? weapon.burstReload : baseReload;
    const callsPerReload = reloadingBurst || weapon.fireSimultaneously ? 1 : count;
    const deltaMs = Math.max(0, time.delta_ms);
    const added = reloadTime > 0
        ? callsPerReload * deltaMs / reloadTime
        : maxFireCalls;

    // While the trigger is released, retain at most one ready shot. This
    // preserves the old cooldown behavior without accumulating a backlog that
    // fires all at once when the trigger is pressed again.
    const maxOwed = state.firing
        || weapon.guidance === 'pointDefense'
        || weapon.guidance === 'pointDefenseBeam'
        ? maxFireCalls : 1;
    localState.shotsOwed = Math.min(maxOwed,
        Math.max(0, localState.shotsOwed ?? 1) + added);
}

function computeBeamDischargeSegment(
    weaponData: WeaponData,
    shot: FiredShot,
): BeamDischargeSegment | undefined {
    if (weaponData.type !== 'BeamWeaponData') {
        return undefined;
    }
    const len = weaponData.beamAnimation?.length ?? 0;
    if (!Number.isFinite(len) || len <= 0) {
        return undefined;
    }
    const dir = shot.rotation.getUnitVector();
    return {
        startX: shot.position.x,
        startY: shot.position.y,
        endX: shot.position.x + dir.x * len,
        endY: shot.position.y + dir.y * len,
    };
}

function handleArenaPortWeaponDischarge(params: {
    protectionState: ArenaProtectionState | undefined;
    uuid: string;
    entity: Entity;
    entities: EntityMap | undefined;
    time: Time;
    emit: (event: any, data: any, entities?: string[]) => void;
    realmMode?: RealmGameMode;
    targetUuid?: string;
    beamSegment?: BeamDischargeSegment;
}): boolean {
    const {
        protectionState,
        uuid,
        entity,
        entities,
        time,
        emit,
        realmMode,
        targetUuid,
        beamSegment,
    } = params;
    if (!protectionState || protectionState.inhabitedPorts.length === 0 || !entities) {
        return false;
    }
    const mov = entity.components.get(MovementStateComponent);
    if (!mov) {
        return false;
    }
    const rootUuid = resolveFleetRootUuid(uuid, entities, entity);
    const rootEnt = entities.get(rootUuid) ?? entity;
    const playerState = rootEnt.components.get(PlayerStateComponent)
        ?? entity.components.get(PlayerStateComponent);
    const isConquestFactionWar = realmMode === 'conquest'
        || Boolean(playerState && isConquestMode(playerState));
    const shooterGovt = isConquestFactionWar
        ? resolveConquestEntityFaction(rootEnt, entities)
        : undefined;
    const targetEnt = targetUuid ? entities.get(targetUuid) : undefined;
    const targetProtected = targetUuid && targetEnt
        ? isShipProtectedByEntity(protectionState, targetEnt, targetUuid, time.time)
        : false;

    const outcome = evaluatePortDefenseOnWeaponDischarge(
        protectionState,
        uuid,
        mov.position.x,
        mov.position.y,
        time.time,
        protectionState.inhabitedPorts,
        {
            isConquestFactionWar,
            shooterGovt,
            targetUuid,
            targetProtected,
            pairShooterUuid: rootUuid !== uuid ? rootUuid : undefined,
            beamSegment,
        },
    );
    if (outcome.kind === 'none') {
        return false;
    }
    const authority = entity.components.get(CombatAuthorityComponent);
    applyPortDefenseResponseToWorld(
        protectionState,
        outcome,
        uuid,
        entity,
        time.time,
        mov.position,
        {
            onZeroArmor: ({ offenderUuid, planetId }) => {
                entity.components.set(LastAttackerComponent, `port:${planetId}`);
                emit(ZeroArmorEvent, time, [offenderUuid]);
            },
            onAppliedDamage: ({ offenderUuid, planetId, shield, armor }) => {
                emit(AppliedDamageEvent, {
                    shield,
                    armor,
                    damager: `port:${planetId}`,
                    fromExplosion: false,
                }, [offenderUuid]);
            },
        },
        authority,
    );
    return true;
}

export const WeaponsSystem = new System({
    name: 'WeaponsSystem',
    after: [InboundMultiplayerPhase, MovementSystem, RemoteMovementPresentationSystem],
    args: [WeaponsStateComponent, WeaponsComponent,
        TimeResource, UUID, WeaponEntries,
        Optional(DestructionStartedComponent),
        Optional(ArmorComponent), MultiplayerData, PlatformResource,
        // Only the client worlds have a communicator; the server world and the
        // single-player world run without one.
        Optional(CommunicatorResource), GetEntity,
        Optional(FireIntentComponent), Optional(FireLogComponent),
        Optional(NetworkTimingResource),
        Optional(ServerClockOffsetResource),
        Optional(CombatTelemetryResource),
        Optional(ArenaProtectionStateResource),
        Optional(TargetComponent),
        Optional(MovementStateComponent),
        Optional(RealmModeResource),
        Emit] as const,
    step(weaponsState, weaponsLocalState, time, uuid, weaponEntries,
        destructionStarted, armor, multiplayer, platform, communicator, entity,
        intent, log, network, serverClockOffset, telemetry, protectionState,
        targetComp, movement, realmMode, emit) {
        if (!worldOwnsWeaponCadence(
            platform, multiplayer.owner, communicator?.uuid)) {
            return;
        }
        const serverClock = network?.clocks.get(network.serverPeer);
        const shotClock: ShotClock | undefined = platform === 'browser'
            ? {
                serverOffset: serverClock?.offset
                    ?? serverClockOffset?.offset ?? 0,
                viewDelayMs: network?.presentationDelay(time.time) ?? 0,
            }
            : undefined;
        if (destructionStarted !== undefined || armor && armor.current <= 0) {
            clearWeaponFiringState(weaponsState, weaponsLocalState);
            return;
        }
        const sync = getFireSyncLocalState(entity, intent, log);
        for (const [id, state] of weaponsState) {
            const localState = weaponsLocalState.get(id);
            if (state.firing) {
                localState.pressObserved = true;
            }

            const weapon = weaponEntries.getCached(id);
            if (!weapon) {
                continue;
            }

            const count = getWeaponCount(state);
            if (count === 0) {
                continue;
            }

            const isPointDefense = isPointDefenseGuidance(weapon.data.guidance);
            const shouldFire = state.firing || isPointDefense;
            const burstLimit = getBurstLimit(weapon.data, count);
            const reloadingBurst = burstLimit !== Infinity
                && localState.burstCount >= burstLimit;
            localState.reloadingBurst = reloadingBurst;

            // For independent copies, count/reload is the firing rate. A
            // simultaneous weapon instead produces one count-sized salvo at
            // each reload interval.
            const maxFireCalls = weapon.data.fireSimultaneously
                ? Math.max(1, Math.floor(
                    MAX_WEAPON_PROJECTILES_PER_STEP / count))
                : MAX_WEAPON_PROJECTILES_PER_STEP;
            addShotsOwed(weapon.data, state, localState, time,
                reloadingBurst, maxFireCalls);

            if (!shouldFire) {
                continue;
            }
            if (!isPointDefense && isShipWeaponsJammed(protectionState, entity, uuid, time.time, platform)) {
                localState.shotsOwed = Math.min(localState.shotsOwed ?? 0, 1);
                if (platform === 'browser' && state.firing && entity.components.has(PlayerShipSelector)) {
                    const lastBuzz = lastEmpJamBuzzAt.get(entity) ?? -Infinity;
                    if (time.time < lastBuzz || time.time - lastBuzz >= EMP_JAM_SOUND_COOLDOWN_MS) {
                        lastEmpJamBuzzAt.set(entity, time.time);
                        emit(SoundEvent, { id: 'nova:153' });
                    }
                }
                continue;
            }

            // A burst reload completes as soon as one firing opportunity is
            // owed. Any owed calls after that point belong to the new burst.
            if (reloadingBurst && (localState.shotsOwed ?? 0) >= 1) {
                localState.burstCount = 0;
                localState.reloadingBurst = false;
            }

            let shotsToFire = Math.min(
                Math.floor(localState.shotsOwed ?? 0), maxFireCalls);
            if (burstLimit !== Infinity && !localState.reloadingBurst) {
                shotsToFire = Math.min(shotsToFire,
                    burstLimit - localState.burstCount);
            }

            let firedCalls = 0;
            let fireUnavailable = false;
            let jammedByPort = false;
            let predictedOutfitShots = 0;
            let bayLaunchedInStep = 0;
            for (let i = 0; i < shotsToFire; i++) {
                let fired = false;
                let firedTarget: string | undefined = targetComp?.target;
                if (platform === 'browser' && weapon.data.type === 'BayWeaponData') {
                    if (isShipWeaponsJammed(protectionState, entity, uuid, time.time, platform)) {
                        fireUnavailable = true;
                        break;
                    }
                    const remainingBay = getBayRemainingCount(entity, id) - bayLaunchedInStep;
                    if (remainingBay <= 0) {
                        if (entity.components.has(PlayerShipSelector)) {
                            postThrottledWeaponNotice(
                                entity,
                                `bay-empty:${id}`,
                                `Bay empty: ${weapon.data.name}`,
                                time.time,
                            );
                        }
                        fireUnavailable = true;
                        break;
                    }
                    const resolved = resolveValidBrowserBayTarget(
                        uuid, entity, targetComp?.target, weapon.getEntityMap(), time.time,
                    );
                    if (!resolved.target) {
                        if (resolved.missingTarget && entity.components.has(PlayerShipSelector)) {
                            postThrottledWeaponNotice(
                                entity,
                                `bay-target:${id}`,
                                'Target required to launch fighters',
                                time.time,
                            );
                        }
                        fireUnavailable = true;
                        break;
                    }
                    const copies = weapon.data.fireSimultaneously ? Math.min(count, remainingBay) : 1;
                    for (let copy = 0; copy < copies; copy++) {
                        const seed = randomShotSeed();
                        const bayPose: Omit<FiredShot, 'entity'> = {
                            position: movement
                                ? Position.fromVectorLike(movement.position)
                                : new Position(0, 0),
                            rotation: movement
                                ? Angle.fromAngleLike(movement.rotation)
                                : new Angle(0),
                            sourceVelocity: movement
                                ? new Vector(movement.velocity.x, movement.velocity.y)
                                : new Vector(0, 0),
                            target: resolved.target,
                            inaccuracy: 0,
                        };
                        ({ intent, log } = recordOwnedShot(
                            entity, platform, id, seed,
                            localState.exitIndex, bayPose, time,
                            sync, intent, log, shotClock));
                        bayLaunchedInStep++;
                        fired = true;
                    }
                } else {
                    let paidCopies: Set<number> | undefined;
                    if (((platform === 'node' && multiplayer.owner === 'server') || platform === 'browser')
                        && weapon.data.ammoType !== 'unlimited'
                        && 'oneAmmoPerBurst' in weapon.data
                        && weapon.data.oneAmmoPerBurst && weapon.data.burstCount > 0) {
                        let payments = entity.components.get(WeaponBurstPaymentsComponent);
                        if (!payments) {
                            payments = new Map();
                            entity.components.set(WeaponBurstPaymentsComponent, payments);
                        }
                        if (localState.burstCount === 0 || !payments.has(id)) {
                            payments.set(id, new Set());
                        }
                        paidCopies = payments.get(id);
                    }
                    if (weapon.data.fireSimultaneously) {
                        for (let copy = 0; copy < count; copy++) {
                            if (
                                copy > 0
                                && !isPointDefenseGuidance(weapon.data.guidance)
                                && isShipWeaponsJammed(protectionState, entity, uuid, time.time, platform)
                            ) {
                                jammedByPort = true;
                                break;
                            }
                            const seed = randomShotSeed();
                            const alreadyPaidCopy = Boolean(paidCopies?.has(copy));
                            const shot = fireWithCost(entity, weapon.data,
                                platform, multiplayer.owner,
                                () => weapon.fireFromEntityDetailed(
                                    uuid, seed, true, undefined,
                                    fireEventEntityId(weapon, uuid, sync.nextSeq),
                                ), paidCopies, copy, telemetry, time.time, predictedOutfitShots);
                            if (shot) {
                                fired = true;
                                firedTarget = shot.target ?? firedTarget;
                                if (!alreadyPaidCopy && weapon.data.ammoType !== 'unlimited' && weapon.data.ammoType[0] !== 'energy') {
                                    predictedOutfitShots++;
                                }
                                if (weapon.syncAsFireEvent !== false) {
                                    ({ intent, log } = recordOwnedShot(
                                        entity, platform, id, seed,
                                        localState.exitIndex, shot, time,
                                        sync, intent, log, shotClock));
                                }
                                if (
                                    platform === 'node'
                                    && protectionState
                                    && protectionState.inhabitedPorts.length > 0
                                    && !isPointDefense
                                ) {
                                    handleArenaPortWeaponDischarge({
                                        protectionState,
                                        uuid,
                                        entity,
                                        entities: typeof weapon.getEntityMap === 'function'
                                            ? weapon.getEntityMap()
                                            : undefined,
                                        time,
                                        emit,
                                        realmMode,
                                        targetUuid: firedTarget,
                                        beamSegment: computeBeamDischargeSegment(weapon.data, shot),
                                    });
                                    if (isShipWeaponsJammed(protectionState, entity, uuid, time.time, platform)) {
                                        jammedByPort = true;
                                        break;
                                    }
                                }
                            }
                        }
                    } else {
                        const seed = randomShotSeed();
                        const copy = localState.burstCount % count;
                        const alreadyPaidCopy = Boolean(paidCopies?.has(copy));
                        const shot = fireWithCost(entity, weapon.data,
                            platform, multiplayer.owner,
                            () => weapon.fireFromEntityDetailed(
                                uuid, seed, true, undefined,
                                fireEventEntityId(weapon, uuid, sync.nextSeq),
                            ), paidCopies, copy, telemetry, time.time, predictedOutfitShots);
                        if (shot) {
                            fired = true;
                            firedTarget = shot.target ?? firedTarget;
                            if (!alreadyPaidCopy && weapon.data.ammoType !== 'unlimited' && weapon.data.ammoType[0] !== 'energy') {
                                predictedOutfitShots++;
                            }
                            if (weapon.syncAsFireEvent !== false) {
                                ({ intent, log } = recordOwnedShot(
                                    entity, platform, id, seed,
                                    localState.exitIndex, shot, time,
                                    sync, intent, log, shotClock));
                            }
                            if (
                                platform === 'node'
                                && protectionState
                                && protectionState.inhabitedPorts.length > 0
                                && !isPointDefense
                            ) {
                                handleArenaPortWeaponDischarge({
                                    protectionState,
                                    uuid,
                                    entity,
                                    entities: typeof weapon.getEntityMap === 'function'
                                        ? weapon.getEntityMap()
                                        : undefined,
                                    time,
                                    emit,
                                    realmMode,
                                    targetUuid: firedTarget,
                                    beamSegment: computeBeamDischargeSegment(weapon.data, shot),
                                });
                                if (isShipWeaponsJammed(protectionState, entity, uuid, time.time, platform)) {
                                    jammedByPort = true;
                                }
                            }
                        }
                    }
                }

                // Guidance can make a weapon unavailable (for example, a
                // turret without a target). Keep the owed shot for a later
                // step rather than treating it as fired.
                if (!fired) {
                    fireUnavailable = true;
                    break;
                }

                firedCalls++;
                if (weapon.data.burstCount) {
                    localState.burstCount++;
                }
                if (jammedByPort) {
                    break;
                }
            }
            if (burstLimit !== Infinity && localState.burstCount >= burstLimit
                && !localState.reloadingBurst) {
                // Remaining normal-reload credit cannot carry through the
                // burst pause.
                localState.shotsOwed = 0;
            } else {
                localState.shotsOwed = Math.max(0,
                    (localState.shotsOwed ?? 0) - firedCalls);
                if (fireUnavailable) {
                    // Do not build a multi-shot backlog while guidance or a
                    // projectile queue temporarily makes the weapon unusable.
                    // Keep a whole ready opportunity: using 1 - EPSILON here
                    // makes floor() return zero forever when a blocked weapon
                    // becomes available without another positive time step
                    // (for example while a paused client is being resumed).
                    localState.shotsOwed = Math.min(localState.shotsOwed, 1);
                }
            }
        }
    }
});

// Retained for callers displaying an abuse ceiling. Authoritative intent firing
// uses FireCadence below, not arrival-time rate/spacing rejection.
export function weaponShotRateCeiling(
    weapon: WeaponData,
    installedCount: number,
): number {
    const count = Math.max(1, Math.floor(installedCount));
    const reload = Math.max(1, resolveEffectiveReloadMs(weapon));
    const sustained = Math.ceil(1000 / reload) * count;
    const burst = weapon.burstCount > 0
        ? weapon.burstCount * count : count;
    return Math.min(240, Math.max(count, sustained + burst));
}


function validFireIntent(shot: FireIntentShot): boolean {
    return Number.isSafeInteger(shot.seq) && shot.seq > 0
        && Number.isInteger(shot.seed)
        && shot.seed >= 0 && shot.seed <= 0xffff_ffff
        && Number.isSafeInteger(shot.exitIndex) && shot.exitIndex >= 0
        && typeof shot.weaponId === 'string'
        && (shot.target === undefined || typeof shot.target === 'string');
}

/** Non-draftable, non-replicated state survives wire buffer removal and world transfer. */
export class ServerFireCadenceState {
    now = -Infinity;
    readonly rejectedSeqs: number[] = [];
    readonly cadence = new FireCadence<FireIntentShot>(() => this.now, {
        onDiscard: shot => this.rejectedSeqs.push(shot.seq),
    });
    hasBoundary = false;
    boundaryOwner: string | undefined;
    boundaryShipId: string | undefined;
    boundaryPlayerShipId: string | undefined;
    boundaryCurrentSystem: string | undefined;
    boundaryDiedAt: number | undefined;
    boundaryLandingCount: number | undefined;
    boundarySystemId: string | undefined;
    boundaryRoundResetRevision: number | undefined;
    boundaryAuthorityShipId: string | undefined;
    boundaryBayResetEpoch: number | undefined;
    blocked = false;
    hadIntent = false;
    invalidated = false;
    activeWeapons = new Set<string>();
    highestIntentSeq = 0;
    nextLogSeq = 1;
    waitingForWeapon?: { id: string; since: number };
    lastRejectWarnAt = -Infinity;
    pendingSeqReset = false;
}

// The token-scoped authority outlives room entities and reconnects. Recreating
// an entity must not reset its firing debt or reaccept the old intent buffer.
const pilotCadences = new WeakMap<CombatAuthority, ServerFireCadenceState>();

export const ServerFireCadenceComponent =
    new Component<ServerFireCadenceState>('ServerFireCadenceComponent');

function watchFireCadenceLifecycle(entity: Entity, state: ServerFireCadenceState): void {
    // Latch even transient add/remove transitions between server ticks. Callbacks
    // retain only the non-draftable local state, never component values or Time.
    entity.components.events.add.subscribe(([component]) => {
        if (component === DestructionStartedComponent || component === PlayerDeathComponent
            || component === JumpStateComponent || component === DisabledComponent) {
            state.invalidated = true;
        }
    });
    entity.components.events.delete.subscribe(deleted => {
        for (const [component] of deleted) {
            if (component === FireIntentComponent || component === WeaponsStateComponent
                || component === ShipComponent || component === MultiplayerData
                || component === DestructionStartedComponent || component === PlayerDeathComponent
                || component === JumpStateComponent || component === DisabledComponent) {
                state.invalidated = true;
            }
        }
    });
}

/**
 * Integration point for authoritative player costs. The scheduler supplies stable
 * per-copy burst context, and debits cadence only if this returns a FiredShot.
 * Keep payments keyed by weapon ID + context.burstToken + context.copy; do not use
 * firstInBurst alone (a copy's first shot can be unavailable). NPC fireWithCost is
 * intentionally separate and unchanged.
 */
/**
 * How far a client's reported muzzle may be from the server's copy of its
 * ship. Owner movement arrives every 33 ms; this covers RTT jitter at combat
 * speed without letting a pose from across the system through.
 */
export const MAX_CLIENT_MUZZLE_DRIFT = 400;

function fireIntentShot(
    weapon: WeaponEntry, source: string, shot: FireIntentShot, now: number,
    systemId?: string, telemetry?: CombatTelemetryState,
): FiredShot | undefined {
    const entityId = loggedShotEntityId(source, shot.seq);
    if (weapon.data.type === 'BayWeaponData') {
        return weapon.fireFromEntityDetailed(source, shot.seed, true, shot.exitIndex, {
            entityId, target: shot.target,
        });
    }
    if (shot.at !== undefined && shot.position && shot.rotation
        && shot.sourceVelocity && shot.inaccuracy !== undefined
        && typeof weapon.fireFromPose === 'function') {
        const maxAge = MAX_LAG_COMPENSATION_MS + 750;
        const fired = weapon.fireFromPose(source, {
            seed: shot.seed,
            exitIndex: shot.exitIndex,
            at: shot.at,
            position: shot.position,
            rotation: shot.rotation,
            sourceVelocity: shot.sourceVelocity,
            inaccuracy: shot.inaccuracy,
            entityId,
            target: shot.target,
        }, now, maxAge, MAX_CLIENT_MUZZLE_DRIFT);
        if (fired) {
            recordServerShotIntentTelemetry(
                systemId,
                'pose-accepted',
                Math.max(0, now - shot.at),
                shot.viewDelayMs ?? 0,
                0,
                telemetry,
            );
            return fired;
        }
        const age = now - shot.at;
        recordServerShotIntentTelemetry(
            systemId,
            (!Number.isFinite(age) || age < -maxAge || age > maxAge)
                ? 'pose-rejected-age'
                : 'pose-rejected-drift',
            age,
            shot.viewDelayMs ?? 0,
            MAX_CLIENT_MUZZLE_DRIFT,
            telemetry,
        );
    } else {
        recordServerShotIntentTelemetry(systemId, 'entity-fallback', 0, 0, 0, telemetry);
    }
    return weapon.fireFromEntityDetailed(source, shot.seed, true, shot.exitIndex, {
        entityId, target: shot.target,
    });
}

export function fireScheduledIntent(
    entity: Entity, weapon: WeaponEntry, source: string, shot: FireIntentShot,
    context: FireCadenceShotContext, now = -Infinity, systemId?: string,
    telemetry?: CombatTelemetryState,
): FiredShot | undefined {
    // Even a prepaid burst requires a live flight authority (not a landed or
    // retired pilot). Unlimited also gates asynchronous ledger initialization.
    if (!canPay(entity, 'unlimited')) return undefined;
    const fire = () => {
        const fired = fireIntentShot(weapon, source, shot, now, systemId, telemetry);
        const viewDelayMs = clampLagMs(shot.viewDelayMs);
        const isTrackedBeam = weapon.data.type === 'BeamWeaponData'
            && (weapon.data.guidance === 'beamTurret'
                || weapon.data.guidance === 'pointDefenseBeam')
            && Boolean(fired?.target);
        if (fired && viewDelayMs > 0 && !isTrackedBeam && weapon.data.type !== 'BayWeaponData') {
            fired.entity.components.set(LagCompensationComponent, { viewDelayMs });
        }
        return fired;
    };
    const data = weapon.data;
    if (data.type === 'BayWeaponData') {
        const maxCap = getBayMaxCapacity(entity, data.id);
        const activeCount = countActiveBayFighters(weapon.getEntityMap(), source, data.id);
        const remaining = Math.min(
            getBayRemainingCount(entity, data.id),
            Math.max(0, maxCap - activeCount),
        );
        if (remaining <= 0) {
            return undefined;
        }
        const fired = fire();
        if (fired) {
            const prevBayAmmo = entity.components.get(BayAmmoComponent);
            entity.components.set(BayAmmoComponent, {
                ...(prevBayAmmo ?? {}),
                [data.id]: remaining - 1,
            });
            recordServerBayLaunchTelemetry(systemId, telemetry);
        }
        return fired;
    }
    if (!('oneAmmoPerBurst' in data) || !data.oneAmmoPerBurst || data.burstCount <= 0) {
        return withCost(entity, data.ammoType, fire);
    }
    let payments = entity.components.get(PlayerBurstPaymentsComponent);
    if (!payments) {
        payments = new Map();
        entity.components.set(PlayerBurstPaymentsComponent, payments);
    }
    let payment = payments.get(data.id);
    if (!payment || payment.token !== context.burstToken) {
        payment = { token: context.burstToken, copies: new Set() };
        payments.set(data.id, payment);
    }
    if (payment.copies.has(context.copy)) return fire();
    // Reserve on the first successful shot, rather than retail's end-of-burst
    // debit. Partial bursts cannot become free through cancellation/reconnect.
    const fired = withCost(entity, data.ammoType, fire);
    if (fired) payment.copies.add(context.copy);
    return fired;
}

export const ServerFireIntentSystem = new System({
    name: 'ServerFireIntentSystem',
    after: [WeaponsSystem],
    args: [
        Optional(FireIntentComponent),
        Optional(WeaponsStateComponent),
        MultiplayerData,
        PlatformResource,
        WeaponEntries,
        TimeResource,
        UUID,
        GetEntity,
        Optional(FireLogComponent),
        Optional(SystemIdResource),
        Optional(CombatTelemetryResource),
        Optional(ArenaProtectionStateResource),
        Optional(TargetComponent),
        Optional(RealmModeResource),
        Emit,
    ] as const,
    step(intent, weapons, multiplayer, platform, weaponEntries, time, uuid,
        entity, log, systemId, telemetry, protectionState, targetComp,
        realmMode, emit) {
        if (platform !== 'node') return;
        let local = entity.components.get(ServerFireCadenceComponent);
        if (multiplayer.owner === 'server' && !local) return;
        const authority = entity.components.get(CombatAuthorityComponent);
        const shared = authority && pilotCadences.get(authority);
        if (!local && !weapons) return;
        if (shared && shared !== local) {
            local = shared;
            local.invalidated = true;
            entity.components.set(ServerFireCadenceComponent, local);
            watchFireCadenceLifecycle(entity, local);
        } else if (!local) {
            local = new ServerFireCadenceState();
            entity.components.set(ServerFireCadenceComponent, local);
            watchFireCadenceLifecycle(entity, local);
        }
        if (authority && !shared) pilotCadences.set(authority, local);
        // Store only a primitive clock reading. Time/GetWorld/component drafts
        // must never escape this synchronous step through a scheduler closure.
        if (!Number.isFinite(time.time)) {
            local.cadence.clearPending();
            return;
        }
        local.now = Math.max(local.now, time.time);
        const sync = getFireSyncLocalState(entity, intent, log);
        sync.highestIntentSeq = Math.max(sync.highestIntentSeq, local.highestIntentSeq);
        sync.nextLogSeq = Math.max(sync.nextLogSeq, local.nextLogSeq);
        const player = entity.components.get(PlayerStateComponent);
        const curOwner = multiplayer.owner;
        const curShipId = entity.components.get(ShipComponent)?.id;
        const curPlayerShipId = player?.shipId;
        const curPlayerSystem = player?.currentSystem;
        const curDiedAt = player?.diedAt;
        const curLandingCount = player?.landingCount;
        const curRoundResetRevision = authority?.roundResetRevision;
        const curAuthorityShipId = authority?.balance.shipId;
        const curBayResetEpoch = authority?.bayResetEpoch;
        const blocked = multiplayer.owner === 'server' || !weapons
            || entity.components.has(DestructionStartedComponent)
            || entity.components.has(PlayerDeathComponent)
            || entity.components.has(JumpStateComponent)
            || entity.components.get(LandingStateComponent)?.phase === 'descending'
            || entity.components.get(DisabledComponent) === true
            || (entity.components.get(ArmorComponent)?.current ?? 1) <= 0;
        const boundaryChanged = local.hasBoundary && (
            local.boundaryOwner !== curOwner
            || local.boundaryShipId !== curShipId
            || local.boundaryPlayerShipId !== curPlayerShipId
            || local.boundaryCurrentSystem !== curPlayerSystem
            || local.boundaryDiedAt !== curDiedAt
            || local.boundaryLandingCount !== curLandingCount
            || local.boundarySystemId !== systemId
            || !Object.is(local.boundaryRoundResetRevision, curRoundResetRevision)
        );
        // Only server-authoritative boundaries (never owner-writable PlayerState
        // landingCount/diedAt) may replenish server-owned BayAmmoComponent.
        const bayBoundaryChanged = local.hasBoundary && (
            local.boundaryOwner !== curOwner
            || local.boundaryShipId !== curShipId
            || local.boundaryAuthorityShipId !== curAuthorityShipId
            || local.boundarySystemId !== systemId
            || !Object.is(local.boundaryRoundResetRevision, curRoundResetRevision)
            || !Object.is(local.boundaryBayResetEpoch, curBayResetEpoch)
        );
        const invalidate = blocked || local.blocked || local.invalidated
            || boundaryChanged;
        local.invalidated = false;
        local.hasBoundary = true;
        local.boundaryOwner = curOwner;
        local.boundaryShipId = curShipId;
        local.boundaryPlayerShipId = curPlayerShipId;
        local.boundaryCurrentSystem = curPlayerSystem;
        local.boundaryDiedAt = curDiedAt;
        local.boundaryLandingCount = curLandingCount;
        local.boundarySystemId = systemId;
        local.boundaryRoundResetRevision = curRoundResetRevision;
        local.boundaryAuthorityShipId = curAuthorityShipId;
        local.boundaryBayResetEpoch = curBayResetEpoch;
        local.blocked = blocked;

        const intentShots = intent?.shots ?? [];
        let maxValidIntentSeq = 0;
        let hasValidIntentShot = false;
        for (let i = 0; i < intentShots.length; i++) {
            const shot = intentShots[i];
            if (validFireIntent(shot)) {
                hasValidIntentShot = true;
                if (shot.seq > maxValidIntentSeq) {
                    maxValidIntentSeq = shot.seq;
                }
            }
        }
        const resetSequenceWatermark = () => {
            local!.highestIntentSeq = 0;
            sync.highestIntentSeq = 0;
            local!.pendingSeqReset = false;
            if (log && log.rejectedSeqs && log.rejectedSeqs.length > 0) {
                log = { ...log, rejectedSeqs: [] };
                entity.components.set(FireLogComponent, log);
            }
        };
        if (bayBoundaryChanged) {
            entity.components.delete(BayAmmoComponent);
        }
        if (boundaryChanged) {
            if (!intent || !hasValidIntentShot || maxValidIntentSeq < sync.highestIntentSeq) {
                // A boundary change (new owner/ship/system/round reset) with either no
                // intent or a fresh lower sequence counter from a new client session
                // must reset the watermark so new shots are never silently dropped.
                resetSequenceWatermark();
            } else {
                // A non-empty pre-boundary intent is still attached on this tick;
                // latch reset until the first subsequent empty intent or lower seq.
                local.pendingSeqReset = true;
            }
        } else if (local.pendingSeqReset) {
            if (!intent || !hasValidIntentShot || maxValidIntentSeq < sync.highestIntentSeq) {
                resetSequenceWatermark();
            } else if (maxValidIntentSeq > sync.highestIntentSeq) {
                // Same client kept advancing its monotonic sequence across the boundary.
                local.pendingSeqReset = false;
            }
        } else if (
            hasValidIntentShot
            && sync.highestIntentSeq > 64
            && maxValidIntentSeq < sync.highestIntentSeq - 64
        ) {
            // Clear client sequence reset from a fresh FireSyncLocalState (e.g.
            // reconnect/respawn/round wipe without an intermediate empty tick).
            // Cadence debt and authoritative combat costs remain enforced.
            resetSequenceWatermark();
        }
        if (invalidate || (local.hadIntent && !intent)) {
            local.cadence.clearPending();
            local.waitingForWeapon = undefined;
        }
        local.hadIntent = intent !== undefined;

        const weaponsJammed = isShipWeaponsJammed(protectionState, entity, uuid, time.time, platform);
        const active = new Set<string>();
        if (!invalidate) {
            for (const [id, installed] of weapons ?? []) {
                const weapon = weaponEntries.getCached(id);
                if (!weapon || (weapon.syncAsFireEvent === false && weapon.data.type !== 'BayWeaponData')) continue;
                if (weaponsJammed && !isPointDefenseGuidance(weapon.data.guidance)) continue;
                try {
                    local.cadence.setWeapon(id, {
                        reload: resolveEffectiveReloadMs(weapon.data),
                        burstReload: weapon.data.burstReload,
                        burstCount: weapon.data.burstCount,
                        fireSimultaneously: weapon.data.fireSimultaneously,
                        count: installed.count,
                    });
                    if (installed.count > 0) active.add(id);
                } catch (error) {
                    // Bad owner-writable inventory or capacity exhaustion must
                    // fail closed, not crash a server tick or refill old debt.
                    if (!(error instanceof RangeError)) throw error;
                    local.cadence.clearPending(id);
                }
            }
        }
        for (const id of local.activeWeapons) {
            if (!active.has(id)) local.cadence.clearPending(id);
        }
        local.activeWeapons = active;

        for (const shot of newShotsAfter(intentShots, sync.highestIntentSeq)) {
            if (!validFireIntent(shot)) continue;
            if (!invalidate && (weapons?.get(shot.weaponId)?.count ?? 0) > 0
                && !weaponEntries.getCached(shot.weaponId)) {
                // A newly created room can receive intent before its weapon
                // factory resolves. Do not permanently consume that first shot.
                if (local.waitingForWeapon?.id !== shot.weaponId) {
                    local.waitingForWeapon = { id: shot.weaponId, since: time.time };
                }
                // Bound head-of-line waiting for broken/missing weapon records.
                if (time.time - local.waitingForWeapon.since < 1000) break;
            } else {
                local.waitingForWeapon = undefined;
            }
            // Includes blocked, unknown, full and eventually expired intents.
            // A retained/re-added wire buffer must never resurrect them.
            sync.highestIntentSeq = shot.seq;
            local.highestIntentSeq = shot.seq;
            if (invalidate || !active.has(shot.weaponId)) {
                local.rejectedSeqs.push(shot.seq);
                continue;
            }
            // Copy (never retain) the wire value: it may be a revocable draft.
            const snapshot: FireIntentShot = {
                seq: shot.seq, weaponId: shot.weaponId,
                seed: shot.seed, exitIndex: shot.exitIndex,
            };
            if (shot.target !== undefined) snapshot.target = shot.target;
            if (shot.at !== undefined && shot.position && shot.rotation
                && shot.sourceVelocity && shot.inaccuracy !== undefined) {
                snapshot.at = shot.at;
                snapshot.position = Position.fromVectorLike(shot.position);
                snapshot.rotation = Angle.fromAngleLike(shot.rotation);
                snapshot.sourceVelocity = new Vector(
                    shot.sourceVelocity.x, shot.sourceVelocity.y);
                snapshot.inaccuracy = shot.inaccuracy;
            }
            if (shot.viewDelayMs !== undefined) snapshot.viewDelayMs = shot.viewDelayMs;
            if (local.cadence.enqueue(shot.weaponId, snapshot) !== 'queued') {
                local.rejectedSeqs.push(shot.seq);
            }
        }
        // Drain every tick, independent of network arrivals and trigger state.
        let jammedDuringStep = false;
        for (const id of active) {
            const weapon = weaponEntries.getCached(id)!;
            const isPointDefense = isPointDefenseGuidance(weapon.data.guidance);
            if (jammedDuringStep && !isPointDefense) {
                local.cadence.clearPending(id);
                continue;
            }
            let unableToPay = false;
            let jammedDuringWeaponDrain = false;
            local.cadence.drain(id, (shot, at, context) => {
                if (!isPointDefense && isShipWeaponsJammed(protectionState, entity, uuid, time.time, platform)) {
                    jammedDuringWeaponDrain = true;
                    return false;
                }
                const fired = fireScheduledIntent(entity, weapon, uuid, shot, context, time.time, systemId, telemetry);
                if (!fired) {
                    const payment = entity.components.get(PlayerBurstPaymentsComponent)?.get(weapon.data.id);
                    const prepaidBurstCopy = Boolean(
                        payment
                        && payment.token === context.burstToken
                        && payment.copies.has(context.copy),
                    );
                    if (weapon.data.type === 'BayWeaponData'
                        || (entity.components.has(CombatAuthorityComponent)
                            && (!canPay(entity, 'unlimited')
                                || (!prepaidBurstCopy && !canPay(entity, weapon.data.ammoType))))) {
                        unableToPay = true;
                    }
                    return false;
                }
                rememberSpawnedShot(sync, shot.seq);
                if (
                    !isPointDefense
                    && protectionState
                    && protectionState.inhabitedPorts.length > 0
                ) {
                    handleArenaPortWeaponDischarge({
                        protectionState,
                        uuid,
                        entity,
                        entities: typeof weapon.getEntityMap === 'function'
                            ? weapon.getEntityMap()
                            : undefined,
                        time,
                        emit,
                        realmMode,
                        targetUuid: fired.target ?? shot.target ?? targetComp?.target,
                        beamSegment: computeBeamDischargeSegment(weapon.data, fired),
                    });
                    if (isShipWeaponsJammed(protectionState, entity, uuid, time.time, platform)) {
                        jammedDuringWeaponDrain = true;
                    }
                }
                if (weapon.data.type === 'BayWeaponData') {
                    return true;
                }
                // A pose-fired shot started at the client's muzzle time, so
                // log that time: observers then fast-forward along the same
                // path. CreateTime already reflects it.
                const firedAt = fired.entity.components.get(CreateTime) ?? at;
                const logged = makeFireLogShot({
                    seq: shot.seq, weaponId: shot.weaponId,
                    seed: shot.seed, exitIndex: shot.exitIndex,
                }, Math.min(at, firedAt), fired.position, fired.rotation, {
                    logSeq: sync.nextLogSeq++,
                    sourceVelocity: fired.sourceVelocity,
                    target: fired.target,
                    inaccuracy: fired.inaccuracy,
                });
                if (log) {
                    pushShot(log.shots, logged);
                } else {
                    log = { shots: [logged] };
                }
                entity.components.set(FireLogComponent, log);
                local!.nextLogSeq = sync.nextLogSeq;
                return true;
            });
            if (unableToPay || jammedDuringWeaponDrain) {
                local.cadence.clearPending(id);
            }
            if (jammedDuringWeaponDrain) {
                jammedDuringStep = true;
            }
        }
        if (local.rejectedSeqs.length > 0) {
            const rejectedBatch = local.rejectedSeqs.splice(0);
            if (time.time - local.lastRejectWarnAt >= 2_000) {
                local.lastRejectWarnAt = time.time;
                console.warn(
                    `[COMBAT] Rejected ${rejectedBatch.length} shot intent(s) `
                    + `(seq=${rejectedBatch[0]}..${rejectedBatch[rejectedBatch.length - 1]}) `
                    + `for ship ${uuid} in ${systemId ?? 'unknown'} `
                    + `(invalidate=${invalidate}, blocked=${blocked}, hasAuth=${entity.components.has(CombatAuthorityComponent)}, activeWeapons=${active.size})`,
                );
            }
            for (const rejectedSeq of rejectedBatch) {
                log = recordRejectedShot(log, rejectedSeq);
            }
            if (log) {
                entity.components.set(FireLogComponent, log);
            }
        }
    },
});

const fireLogWeaponWaits = new WeakMap<Entity, { weaponId: string; since: number }>();
const clientRejectWarnAt = new WeakMap<Entity, number>();

export const FireLogSpawnSystem = new System({
    name: 'FireLogSpawnSystem',
    after: [WeaponsSystem, ServerFireIntentSystem, MovementSystem, RemoteMovementPresentationSystem],
    args: [
        FireLogComponent,
        WeaponEntries,
        TimeResource,
        UUID,
        GetEntity,
        Entities,
        Optional(FireIntentComponent),
        Optional(ServerClockOffsetResource),
        Optional(NetworkTimingResource),
        Optional(PlatformResource),
    ] as const,
    step(log, weaponEntries, time, uuid, entity, entities, intent, serverClockOffset, network, platform) {
        const sync = getFireSyncLocalState(entity, intent, log);
        if (log.rejectedSeqs && log.rejectedSeqs.length > 0) {
            const prevRejected = sync.highestRejectedSeq ?? 0;
            const newlyRejected: number[] = [];
            for (const rejectedSeq of log.rejectedSeqs) {
                if (rejectedSeq <= prevRejected) continue;
                sync.highestRejectedSeq = Math.max(sync.highestRejectedSeq ?? 0, rejectedSeq);
                sync.spawnedSeqs.delete(rejectedSeq);
                newlyRejected.push(rejectedSeq);
                if (platform === 'browser') {
                    entities.delete(loggedShotEntityId(uuid, rejectedSeq));
                    entities.delete(`beam:${uuid}:${rejectedSeq}`);
                }
            }
            if (platform === 'browser' && newlyRejected.length > 0) {
                const lastWarn = clientRejectWarnAt.get(entity) ?? -Infinity;
                if (time.time - lastWarn >= 2_000) {
                    clientRejectWarnAt.set(entity, time.time);
                    console.warn(
                        `[COMBAT] Server rejected ${newlyRejected.length} predicted shot(s) `
                        + `(seq=${newlyRejected[0]}..${newlyRejected[newlyRejected.length - 1]}) for ship ${uuid}`,
                    );
                }
            }
        }
        const clock = platform === 'browser' ? network?.clocks.get(network.serverPeer) : undefined;
        const clockOffset = clock?.offset ?? serverClockOffset?.offset ?? 0;
        const presentationDelay = platform === 'browser' ? network?.presentationDelay(time.time) ?? 0 : 0;
        for (const shot of newFireLogsAfter(log.shots, sync.highestLogSeq)) {
            const logSeq = fireLogSequence(shot);
            sync.nextSeq = Math.max(sync.nextSeq, shot.seq + 1);
            sync.nextLogSeq = Math.max(sync.nextLogSeq, logSeq + 1);
            const predicted = shot.seq >= sync.lowestPredictedSeq
                && shot.seq <= sync.highestPredictedSeq;
            if (sync.spawnedSeqs.has(shot.seq) && !predicted) {
                sync.spawnedSeqs.delete(shot.seq);
                sync.highestLogSeq = logSeq;
                continue;
            }
            const weapon = weaponEntries.getCached(shot.weaponId);
            if (!weapon) {
                // Weapon factories resolve asynchronously. Wait briefly for
                // the first one, but never let a missing record block every
                // later shot from this ship forever.
                const waiting = fireLogWeaponWaits.get(entity);
                if (!waiting || waiting.weaponId !== shot.weaponId) {
                    fireLogWeaponWaits.set(entity, { weaponId: shot.weaponId, since: time.time });
                    break;
                }
                if (time.time - waiting.since < 1000) break;
                fireLogWeaponWaits.delete(entity);
                sync.highestLogSeq = logSeq;
                continue;
            }
            fireLogWeaponWaits.delete(entity);
            if (weapon.syncAsFireEvent === false || weapon.data.type === 'BayWeaponData') {
                sync.highestLogSeq = logSeq;
                continue;
            }
            // A remote shot cannot appear before the shared presentation cursor
            // reaches its muzzle time. Local trigger prediction remains immediate.
            if (!predicted && presentationDelay > 0 && shot.at + clockOffset > time.time - presentationDelay) break;
            const mappedShot = clockOffset !== 0
                ? { ...shot, at: shot.at + clockOffset }
                : shot;
            if (predicted) {
                weapon.reconcileFromLog(uuid, mappedShot, time.time, 0, undefined);
            } else {
                weapon.fireFromLog(uuid, mappedShot, time.time, false, presentationDelay, clock);
            }
            sync.spawnedSeqs.delete(shot.seq);
            sync.highestLogSeq = logSeq;

            if ((globalThis as any).debugCombat || (globalThis as any).novaDebug?.debugCombat) {
                console.log(`[Combat Remote] Spawned shot seq=${shot.seq} weapon=${shot.weaponId} from ${uuid} at (${Math.round(shot.position.x)}, ${Math.round(shot.position.y)})`);
            }
        }

    },
});

/**
 * Apply the trigger for one weapon.
 *
 * A browser delivers keydown and keyup independently of the simulation, so a
 * quick tap can begin and end between two steps. Releasing the intent
 * immediately in that case throws the shot away entirely, and because `firing`
 * is what gets replicated, the server never learns about the tap either. Hold
 * the release until one step has observed the press.
 */
export function applyWeaponTrigger(state: WeaponState,
    localState: WeaponLocalState, pressed: boolean) {
    if (pressed) {
        state.firing = true;
        localState.releaseAfterStep = false;
        return;
    }
    if (state.firing && !localState.pressObserved) {
        localState.releaseAfterStep = true;
        return;
    }
    state.firing = false;
    localState.releaseAfterStep = false;
    localState.pressObserved = false;
}

/**
 * Clears a held trigger one step after the press was simulated. This runs only
 * in the browser: the server's copy of `firing` is replicated intent and is
 * never latched locally.
 */
export const ReleaseWeaponTriggerSystem = new System({
    name: 'ReleaseWeaponTrigger',
    args: [WeaponsStateComponent, WeaponsComponent] as const,
    after: [WeaponsSystem],
    step(weaponsState, weaponsLocalState) {
        for (const [id, state] of weaponsState) {
            const localState = weaponsLocalState.get(id);
            if (localState.releaseAfterStep && localState.pressObserved) {
                state.firing = false;
                localState.releaseAfterStep = false;
                localState.pressObserved = false;
            }
        }
    },
});

export type ActiveSecondary = {
    secondary: string | null /* id */,
    autoSelected?: boolean,
    manual?: boolean,
    lastShipId?: string,
};

export const ActiveSecondaryWeapon =
    new Component<ActiveSecondary>('ActiveSecondaryWeapon');

const ActiveSecondaryProvider = Provide({
    name: "ActiveSecondaryProvider",
    provided: ActiveSecondaryWeapon,
    args: [PlayerShipSelector] as const,
    factory: () => ({ secondary: null, autoSelected: false }),
});

export const ChangeSecondaryEvent = new EcsEvent<ActiveSecondary>('ChangeSecondaryEvent');

function listSecondaryWeaponIds(
    weaponsState: WeaponsState,
    gameData: GameDataInterface,
): string[] {
    const ids: string[] = [];
    for (const [id, state] of weaponsState) {
        if (state.count > 0 && gameData.data.Weapon.getCached(id)?.fireGroup === 'secondary') {
            ids.push(id);
        }
    }
    return ids;
}

export function pickPreferredSecondary(
    secondaryIds: readonly string[],
    gameData: GameDataInterface,
    isVellosHull: boolean,
    outfits?: OutfitsState,
    playerState?: PlayerState,
    bayAmmo?: BayAmmoState,
): string | null {
    if (secondaryIds.length === 0) {
        return null;
    }
    if (isVellosHull) {
        const specialWeave = secondaryIds.find(id => {
            const weap = gameData.data.Weapon.getCached(id);
            return weap !== undefined && isVellosSecondarySpecialWeave(weap);
        });
        if (specialWeave) {
            return specialWeave;
        }
    }
    const withAmmo = secondaryIds.find(id => {
        const weap = gameData.data.Weapon.getCached(id);
        if (!weap) {
            return false;
        }
        const ammoCount = getSecondaryWeaponAmmoCount(weap, outfits, playerState, bayAmmo);
        return ammoCount === undefined || ammoCount > 0;
    });
    return withAmmo ?? secondaryIds[0] ?? null;
}

export function syncActiveSecondarySelection(
    activeSecondary: ActiveSecondary,
    weaponsState: WeaponsState,
    gameData: GameDataInterface,
    shipId: string | undefined,
    outfits?: OutfitsState,
    playerState?: PlayerState,
    bayAmmo?: BayAmmoState,
): boolean {
    const secondaryIds = listSecondaryWeaponIds(weaponsState, gameData);
    if (shipId && activeSecondary.lastShipId && activeSecondary.lastShipId !== shipId) {
        activeSecondary.autoSelected = false;
    }
    if (shipId) {
        activeSecondary.lastShipId = shipId;
    }

    if (secondaryIds.length === 0) {
        const changed = activeSecondary.secondary !== null;
        activeSecondary.secondary = null;
        activeSecondary.autoSelected = false;
        return changed;
    }

    const isVellosHull = isVellosHullId(shipId);

    // If the currently selected secondary was removed/sold, immediately switch
    // to the next best remaining secondary and notify the HUD.
    if (activeSecondary.secondary !== null && !secondaryIds.includes(activeSecondary.secondary)) {
        activeSecondary.secondary = pickPreferredSecondary(
            secondaryIds, gameData, isVellosHull, outfits, playerState, bayAmmo,
        );
        activeSecondary.autoSelected = true;
        return true;
    }

    // Auto-select the best available secondary once on spawn, ship swap, or
    // when acquiring a first secondary weapon in Outfitter.
    if (activeSecondary.secondary === null && !activeSecondary.autoSelected) {
        const preferred = pickPreferredSecondary(
            secondaryIds, gameData, isVellosHull, outfits, playerState, bayAmmo,
        );
        if (preferred !== null) {
            activeSecondary.secondary = preferred;
            activeSecondary.autoSelected = true;
            return true;
        }
    }

    return false;
}

export const SyncActiveSecondaryWeaponSystem = new System({
    name: 'SyncActiveSecondaryWeapon',
    after: [InboundMultiplayerPhase],
    before: [WeaponsSystem],
    args: [
        PlayerShipSelector,
        WeaponsStateComponent,
        ActiveSecondaryWeapon,
        GameDataResource,
        Emit,
        Optional(OutfitsStateComponent),
        Optional(PlayerStateComponent),
        Optional(ShipComponent),
        Optional(BayAmmoComponent),
    ] as const,
    step(_selector, weaponsState, activeSecondary, gameData, emit, outfits, playerState, ship, bayAmmo) {
        if (syncActiveSecondarySelection(
            activeSecondary,
            weaponsState,
            gameData,
            ship?.id,
            outfits,
            playerState,
            bayAmmo,
        )) {
            activeSecondary.manual = false;
            emit(ChangeSecondaryEvent, { ...activeSecondary, manual: false });
        }
    },
});

/**
 * Identifies Vell-os secondary energy weaves that are meant to be controlled
 * independently on the Secondary trigger (`Shift`, cycled with `W`) rather than
 * firing automatically alongside Spacebar:
 * - Turreted tracking beams (`Summer Bloom`, `guidance: 'beamTurret'`)
 * - High-drain / shield-piercing weaves (`Winter Tempest`, `passThroughShield > 0` or `cost >= 5`)
 */
export function isVellosSecondarySpecialWeave(weapon: WeaponData): boolean {
    if (
        weapon.type !== 'BeamWeaponData'
        || weapon.fireGroup !== 'secondary'
        || !Array.isArray(weapon.ammoType)
        || weapon.ammoType[0] !== 'energy'
    ) {
        return false;
    }
    return weapon.guidance === 'beamTurret'
        || (weapon.damage?.passThroughShield ?? 0) > 0
        || weapon.ammoType[1] >= 5;
}

/**
 * Whether a weapon is a standard fixed forward Vell-os psychic weave
 * (e.g. `Flower of Spring`, `Autumn Petal`) that should fire on Spacebar even
 * when primary weapons (like the Asteroid Mining Laser) are installed.
 */
export function isVellosFixedPrimaryWeave(weapon: WeaponData): boolean {
    return weapon.type === 'BeamWeaponData'
        && weapon.fireGroup === 'secondary'
        && Array.isArray(weapon.ammoType)
        && weapon.ammoType[0] === 'energy'
        && !isVellosSecondarySpecialWeave(weapon);
}

/**
 * Whether a weapon should respond to the primary trigger (`firePrimary` / Spacebar).
 *
 * - Primary-grouped weapons always fire on Spacebar.
 * - Ships with no installed primary weapons fall back to firing non-bay secondary
 *   weapons on Spacebar (except special Vell-os weaves when a fixed forward weave
 *   such as `Flower of Spring` is already present).
 * - On Vell-os hulls (Dart, Arrow, Javelin):
 *   - Fixed forward psychic beams (`Flower of Spring`, `Autumn Petal`) always fire
 *     on Spacebar even when primary upgrades (e.g. Asteroid Mining Laser `nova:270`)
 *     are installed.
 *   - Turreted tracking beams (`Summer Bloom`) and shield-piercing / heavy beams
 *     (`Winter Tempest`) stay on the Secondary trigger (`Shift`) when another
 *     primary/fixed weave is mounted, matching retail EV Nova's selective weave
 *     control and energy management.
 *   - Finite outfit-ammo missiles and bay launches never auto-fire on Spacebar
 *     once a primary weapon is installed.
 */
export function shouldFireWithPrimaryTrigger(
    weapon: WeaponData,
    hasPrimaryWeapon: boolean,
    isVellosHull: boolean,
    hasFixedVellosBeam = false,
): boolean {
    if (weapon.fireGroup === 'primary') {
        return true;
    }
    if (weapon.fireGroup !== 'secondary' || weapon.type === 'BayWeaponData') {
        return false;
    }
    if (isVellosHull && Array.isArray(weapon.ammoType) && weapon.ammoType[0] === 'energy') {
        if (isVellosSecondarySpecialWeave(weapon)) {
            return !hasPrimaryWeapon && !hasFixedVellosBeam;
        }
        return true;
    }
    return !hasPrimaryWeapon;
}

export const ControlPlayerWeapons = new System({
    name: 'ControlPlayerWeapons',
    events: [ControlStateEvent],
    args: [ControlStateEvent, WeaponsStateComponent, WeaponsComponent,
        ActiveSecondaryWeapon, Emit, GameDataResource,
        Optional(DestructionStartedComponent), Optional(ArmorComponent),
        Optional(LandingStateComponent),
        Optional(ShipComponent), Optional(OutfitsStateComponent),
        Optional(PlayerStateComponent), Optional(BayAmmoComponent),
        PlayerShipSelector] as const,
    step(controlState, weaponsState, weaponsLocalState, activeSecondary, emit,
        gameData, destructionStarted, armor, landingState, ship,
        outfits, playerState, bayAmmo) {
        if (
            destructionStarted !== undefined
            || (armor && armor.current <= 0)
            || landingState?.phase === 'descending'
        ) {
            clearWeaponFiringState(weaponsState, weaponsLocalState);
            return;
        }
        for (const [id, weaponState] of weaponsState) {
            applyWeaponTrigger(weaponState, weaponsLocalState.get(id), false);
        }

        const secondaryIds = listSecondaryWeaponIds(weaponsState, gameData);
        const secondaryWeapons: Array<string | undefined> = [
            undefined, // for when no weapon is selected
            ...secondaryIds,
        ];

        const isVellosHull = isVellosHullId(ship?.id);
        let changedSecondary = syncActiveSecondarySelection(
            activeSecondary,
            weaponsState,
            gameData,
            ship?.id,
            outfits,
            playerState,
            bayAmmo,
        );

        let secondary: WeaponState | undefined;
        let secondaryIndex = 0;
        if (activeSecondary.secondary) {
            secondary = weaponsState.get(activeSecondary.secondary);
            secondaryIndex = secondaryWeapons.indexOf(activeSecondary.secondary);
            if (secondaryIndex < 0) {
                secondaryIndex = 0;
            }
        }

        const pressedReset = controlState.get('resetSecondary') === 'start';
        const pressedPrev = controlState.get('previousSecondary') === 'start';
        const pressedNext = controlState.get('nextSecondary') === 'start';
        const manualCycle = pressedReset || pressedPrev || pressedNext;
        // Keep component state non-sticky so automatic syncs never re-emit manual=true
        activeSecondary.manual = false;
        if (pressedReset) {
            secondaryIndex = 0;
            activeSecondary.autoSelected = true;
            changedSecondary = true;
        } else if (pressedPrev) {
            secondaryIndex--;
            activeSecondary.autoSelected = true;
            changedSecondary = true;
        } else if (pressedNext) {
            secondaryIndex++;
            activeSecondary.autoSelected = true;
            changedSecondary = true;
        }

        secondaryIndex = mod(secondaryIndex, secondaryWeapons.length);
        activeSecondary.secondary = secondaryWeapons[secondaryIndex] ?? null;

        const firingSecondary = Boolean(controlState.get('fireSecondary'));
        if (
            firingSecondary
            && activeSecondary.secondary === null
            && secondaryIds.length > 0
            && !pressedReset
            && !pressedPrev
            && !pressedNext
        ) {
            const preferred = pickPreferredSecondary(
                secondaryIds,
                gameData,
                isVellosHull,
                outfits,
                playerState,
                bayAmmo,
            );
            if (preferred !== null) {
                activeSecondary.secondary = preferred;
                activeSecondary.autoSelected = true;
                changedSecondary = true;
            }
        }

        if (changedSecondary) {
            emit(ChangeSecondaryEvent, { ...activeSecondary, manual: manualCycle });
        }

        if (activeSecondary.secondary) {
            secondary = weaponsState.get(activeSecondary.secondary);
        }

        if (secondary && activeSecondary.secondary) {
            applyWeaponTrigger(secondary,
                weaponsLocalState.get(activeSecondary.secondary),
                firingSecondary);
        }

        const firing = Boolean(controlState.get('firePrimary'));
        let hasPrimaryWeapon = false;
        let hasFixedVellosBeam = false;
        for (const [id, state] of weaponsState) {
            if (state.count <= 0) {
                continue;
            }
            const weap = gameData.data.Weapon.getCached(id);
            if (!weap) {
                continue;
            }
            if (weap.fireGroup === 'primary') {
                hasPrimaryWeapon = true;
            } else if (isVellosHull && isVellosFixedPrimaryWeave(weap)) {
                hasFixedVellosBeam = true;
            }
        }
        for (const [id, weaponState] of weaponsState) {
            if (weaponState.count <= 0) {
                continue;
            }
            const weap = gameData.data.Weapon.getCached(id);
            if (!weap) {
                continue;
            }
            if (shouldFireWithPrimaryTrigger(weap, hasPrimaryWeapon, isVellosHull, hasFixedVellosBeam)) {
                const triggeredBySecondary = firingSecondary
                    && activeSecondary.secondary === id;
                applyWeaponTrigger(weaponState,
                    weaponsLocalState.get(id), firing || triggeredBySecondary);
            }
        }
    }
});

/**
 * Gentle passive energy capacitor recharge for NPC ships so energy-weapon NPCs
 * do not permanently run dry after ~30 seconds of firing.
 */
export const NpcWeaponFuelRechargeSystem = new System({
    name: 'NpcWeaponFuelRecharge',
    args: [
        NpcWeaponFuelComponent,
        ShipDataComponent,
        TimeResource,
        PlatformResource,
        MultiplayerData,
        Optional(PlayerStateComponent),
    ] as const,
    step(tank, shipData, time, platform, multiplayer, playerState) {
        if (platform !== 'node' || multiplayer.owner !== 'server' || playerState) {
            return;
        }
        const maxFuel = shipData.fuelCapacity ?? 0;
        if (!(maxFuel > 0) || tank.current >= maxFuel) {
            return;
        }
        const dt = time.delta_s > 0 ? Math.min(1, time.delta_s) : 0;
        if (dt <= 0) {
            return;
        }
        const rechargeRatePerSec = Math.max(12, maxFuel * 0.08);
        tank.current = Math.min(maxFuel, tank.current + rechargeRatePerSec * dt);
    },
});

export const WeaponPlugin: Plugin = {
    name: 'WeaponPlugin',
    build(world) {
        const gameData = world.resources.get(GameDataResource);
        if (!gameData) {
            throw new Error('missing gameData');
        }

        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }

        world.addPlugin(FireSyncPlugin);
        world.addComponent(WeaponsStateComponent);
        world.addComponent(BayAmmoComponent);
        // Deliberately not registered with DeltaResource: payments are local.
        world.addComponent(WeaponBurstPaymentsComponent);
        world.addComponent(PlayerBurstPaymentsComponent);
        world.addComponent(NpcWeaponFuelComponent);
        world.addComponent(NpcWeaponAmmoComponent);
        world.addComponent(ServerFireCadenceComponent);
        world.addSystem(NpcWeaponFuelRechargeSystem);
        world.addSystem(WeaponsSystem);
        world.addSystem(ServerFireIntentSystem);
        world.addSystem(FireLogSpawnSystem);
        const platform = world.resources.get(PlatformResource);
        if (platform === 'browser') {
            world.addSystem(ActiveSecondaryProvider);
            world.addSystem(SyncActiveSecondaryWeaponSystem);
            world.addSystem(ControlPlayerWeapons);
            world.addSystem(ReleaseWeaponTriggerSystem);
        }
        deltaMaker.addComponent(BayAmmoComponent, {
            componentType: BayAmmoState,
            isSnapshotDirty: (baseline, current) => {
                if (baseline === current) {
                    return false;
                }
                const baseKeys = Object.keys(baseline);
                const currKeys = Object.keys(current);
                if (baseKeys.length !== currKeys.length) {
                    return true;
                }
                for (let i = 0; i < currKeys.length; i++) {
                    const key = currKeys[i];
                    if (baseline[key] !== current[key]) {
                        return true;
                    }
                }
                return false;
            },
        });
        deltaMaker.addComponent(WeaponsStateComponent, {
            componentType: WeaponsState,
            isSnapshotDirty: (baseline, current) => {
                if (baseline === current) {
                    return false;
                }
                if (baseline.size !== current.size) {
                    return true;
                }
                for (const [id, entry] of current) {
                    const prev = baseline.get(id);
                    if (!prev
                        || prev.count !== entry.count
                        || prev.firing !== entry.firing
                        || prev.target !== entry.target) {
                        return true;
                    }
                }
                return false;
            },
        });
    }
}

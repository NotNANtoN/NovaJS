import { Emit, EmitNow, Entities, UUID } from 'nova_ecs/arg_types';
import { wrappedDistSq } from 'nova_ecs/datatypes/position';
import { EntityMap } from 'nova_ecs/entity_map';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MovementStateComponent, MovementSystem } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { System } from 'nova_ecs/system';
import { SingletonComponent, World } from 'nova_ecs/world';
import {
    ARENA_IN_COMBAT_TTL_MS,
    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    ARENA_PORT_DEFENSE_RANGE,
    ArenaProtectionCodec,
    ArenaProtectionComponent,
    ArenaProtectionState,
    ArenaProtectionStateResource,
    arenaProtectionStatusEqual,
    buildArenaProtectionStatus,
    clearArenaShipProtectionTracking,
    clearEntityPortHostility,
    clearPortAggroOnDock,
    countNonMissionCargoTons,
    createArenaProtectionState,
    findInhabitedPortWithinRadius,
    firePortDefenseBatteryShot,
    hasPendingPortStateForUuid,
    hydrateAuthorityPortHostility,
    InhabitedPortRef,
    isArenaShipProtected,
    syncPortHostilityToAuthority,
} from './arena_protection_component';
import { sameResourceId } from '../common/resource_id';
import { CombatAuthorityComponent } from './combat_resources';
import { isStellarInhabited } from './conquest_cargo';
import { ConquestBotComponent, isArenaMode } from './conquest_config';
import {
    AppliedDamageEvent,
    LastAttackerComponent,
    PlayerDeathComponent,
    ZeroArmorEvent,
} from './damage_events';
import { DestructionStartedComponent } from './destruction_state';
import { resolveFleetRootUuid } from './fleet_lineage';
import { PlanetComponent, PlanetDataComponent } from './planet_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerStateComponent } from './player_state';
import { isArenaRealmMode, RealmModeResource } from './realm';
import { ShipComponent } from './ship_component';
import { ServerFireIntentSystem, WeaponsSystem } from './weapon_plugin';

export * from './arena_protection_component';

export function collectInhabitedPorts(
    entities: EntityMap,
): InhabitedPortRef[] {
    const ports: InhabitedPortRef[] = [];
    for (const [, entity] of entities) {
        const planet = entity.components.get(PlanetComponent);
        if (!planet || planet.canLand === false || !isStellarInhabited(planet)) {
            continue;
        }
        const mov = entity.components.get(MovementStateComponent);
        if (!mov) continue;
        const data = entity.components.get(PlanetDataComponent);
        ports.push({
            id: planet.id,
            name: planet.name || planet.id,
            x: mov.position.x,
            y: mov.position.y,
            govt: data?.government,
        });
    }
    return ports;
}

const ArenaShipsQuery = new Query([
    UUID,
    ShipComponent,
    MovementStateComponent,
    Optional(PlayerStateComponent),
    Optional(ConquestBotComponent),
    Optional(CombatAuthorityComponent),
    Optional(DestructionStartedComponent),
    Optional(PlayerDeathComponent),
] as const, 'ArenaProtectionShips');

const ArenaPlanetsQuery = new Query([
    PlanetComponent,
    MovementStateComponent,
    Optional(PlanetDataComponent),
] as const, 'ArenaProtectionPlanets');

const ArenaProtectionTickSystem = new System({
    name: 'ArenaProtectionTickSystem',
    after: [MovementSystem],
    before: [WeaponsSystem, ServerFireIntentSystem],
    args: [
        SingletonComponent,
        ArenaShipsQuery,
        ArenaPlanetsQuery,
        TimeResource,
        PlatformResource,
        Optional(RealmModeResource),
        ArenaProtectionStateResource,
        Entities,
        Emit,
        EmitNow,
    ] as const,
    step(_singleton, ships, planets, time, platform, realmMode, state, entities, emit, emitNow) {
        if (platform !== 'node') {
            return;
        }
        const now = time.time;
        const realmIsArena = isArenaRealmMode(realmMode);

        // Determine which ships participate in Arena protection / port defense.
        // Include fleet descendants (hired escorts & bay fighters) whose flagship
        // root is an arena player or bot even when RealmModeResource is omitted.
        const arenaShipFlags: boolean[] = new Array(ships.length);
        let hasAnyArenaShip = realmIsArena;
        for (let i = 0; i < ships.length; i++) {
            const [uuid, , , playerState, bot] = ships[i]!;
            const ent = entities.get(uuid);
            let isArenaShip = realmIsArena || isArenaMode(playerState) || Boolean(bot);
            if (!isArenaShip && ent) {
                const rootUuid = resolveFleetRootUuid(uuid, entities, ent);
                if (rootUuid !== uuid) {
                    const rootEnt = entities.get(rootUuid);
                    isArenaShip = Boolean(
                        isArenaMode(rootEnt?.components.get(PlayerStateComponent))
                        || rootEnt?.components.has(ConquestBotComponent),
                    );
                }
            }
            arenaShipFlags[i] = isArenaShip;
            if (isArenaShip) {
                hasAnyArenaShip = true;
            }
        }

        // Cache inhabited ports (including faction govt) strictly in Arena worlds
        // so Story Co-op escorts and Carrier bay fighters never hold fire near ports.
        const ports = state.inhabitedPorts;
        ports.length = 0;
        if (hasAnyArenaShip) {
            for (let i = 0; i < planets.length; i++) {
                const [planet, mov, data] = planets[i]!;
                if (planet.canLand === false || !isStellarInhabited(planet)) {
                    continue;
                }
                ports.push({
                    id: planet.id,
                    name: planet.name || planet.id,
                    x: mov.position.x,
                    y: mov.position.y,
                    govt: data?.government,
                });
            }
        }

        // Prune expired pairwise outside-combat tags, warnings, and weapon jams
        for (const [k, at] of state.outsideCombatPairAt) {
            if (now - at > ARENA_IN_COMBAT_TTL_MS) {
                state.outsideCombatPairAt.delete(k);
            }
        }
        for (const [k, warning] of state.portWarningsByKey) {
            if (warning.expiresAt <= now) {
                state.portWarningsByKey.delete(k);
                continue;
            }
            const offender = entities.get(warning.offenderUuid);
            if (
                offender && (
                    offender.components.has(DestructionStartedComponent)
                    || offender.components.has(PlayerDeathComponent)
                )
            ) {
                state.portWarningsByKey.delete(k);
            }
        }
        for (const [u, jammedUntil] of state.weaponsJammedUntilByUuid) {
            if (jammedUntil <= now) {
                state.weaponsJammedUntilByUuid.delete(u);
            }
        }

        const nowWallMs = Date.now();
        const worldPortIds = ports.map(p => p.id);

        // Reconcile token-scoped CombatAuthority hostility onto live entities BEFORE the
        // firing pass so reconnected pilots (new entity UUID) or returning jumpers immediately
        // resume sentry engagement and docking denial, while dock/round resets prune stale entries.
        for (let i = 0; i < ships.length; i++) {
            const [uuid, , , , , authority, destructionStarted, playerDeath] = ships[i]!;
            if (!arenaShipFlags[i] || !authority || authority.retired) {
                continue;
            }
            if (destructionStarted || playerDeath) {
                state.seenAuthorityResetEpochByUuid.set(uuid, authority.portHostilityResetEpoch ?? 0);
                state.hydratedAuthorityPortsByUuid.delete(uuid);
                continue;
            }
            if (authority.landed) {
                clearPortAggroOnDock(state, uuid, authority.landed);
            }
            hydrateAuthorityPortHostility(state, uuid, authority, ports, now, nowWallMs);
        }

        // Advance active non-stacking 15s port defense hostility.
        // Sentries ONLY fire while offender is inside the exact 220u orbital perimeter;
        // leaving 220u halts shots immediately while keeping 15s red hostility & docking denial active.
        const defenseRangeSq = ARENA_PORT_DEFENSE_RANGE * ARENA_PORT_DEFENSE_RANGE;
        for (const [k, entry] of state.portAggroByKey) {
            if (entry.expiresAt <= now) {
                state.portAggroByKey.delete(k);
                continue;
            }
            // Keep coordinates locked to orbiting inhabited moons (e.g. Europa, Titan, Triton).
            for (let p = 0; p < ports.length; p++) {
                const livePort = ports[p]!;
                if (sameResourceId(livePort.id, entry.planetId)) {
                    entry.planetX = livePort.x;
                    entry.planetY = livePort.y;
                    break;
                }
            }
            const offender = entities.get(entry.offenderUuid);
            if (!offender) {
                // Keep entry alive until expiresAt so disconnect/relog can't dodge port hostility
                continue;
            }
            const mov = offender.components.get(MovementStateComponent);
            const dead = offender.components.has(DestructionStartedComponent)
                || offender.components.has(PlayerDeathComponent);
            if (dead || !mov) {
                clearEntityPortHostility(state, entry.offenderUuid);
                continue;
            }
            const distSq = wrappedDistSq(mov.position.x, mov.position.y, entry.planetX, entry.planetY);
            if (distSq <= defenseRangeSq) {
                firePortDefenseBatteryShot(state, entry, offender, now, {
                    onZeroArmor: ({ offenderUuid, planetId }) => {
                        offender.components.set(LastAttackerComponent, `port:${planetId}`);
                        emit(ZeroArmorEvent, time, [offenderUuid]);
                    },
                    onAppliedDamage: ({ offenderUuid, planetId, shield, armor }) => {
                        // Emit AppliedDamageEvent so bots flee, landing cancels, and telemetry tracks port hits
                        emitNow(AppliedDamageEvent, {
                            shield,
                            armor,
                            damager: `port:${planetId}`,
                            fromExplosion: false,
                        }, [offenderUuid]);
                    },
                });
            }
        }

        // Track active ship protection & safe-orbit status (dirty-checked; NO auto-45s grace on undock/jump!)
        const activeUuids = new Set<string>();
        for (let i = 0; i < ships.length; i++) {
            const [uuid, ship, mov, playerState, , authority] = ships[i]!;
            const ent = entities.get(uuid);
            if (!arenaShipFlags[i] || !ent) {
                continue;
            }
            activeUuids.add(uuid);

            if (authority && !authority.retired) {
                syncPortHostilityToAuthority(state, uuid, authority, now, nowWallMs, worldPortIds);
            }

            // Newbie / spawn damage immunity applies strictly to human players, never AI bots or escorts.
            const spawnProtected = playerState && isArenaMode(playerState)
                ? isArenaShipProtected(
                    state,
                    uuid,
                    ship.id,
                    playerState.kills ?? 0,
                    countNonMissionCargoTons(playerState),
                    now,
                    undefined,
                    ent,
                )
                : false;
            const safeOrbit = Boolean(
                findInhabitedPortWithinRadius(
                    ports,
                    mov.position.x,
                    mov.position.y,
                    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
                ),
            );
            const prev = ent.components.get(ArenaProtectionComponent);
            const next = buildArenaProtectionStatus(state, uuid, now, {
                spawnProtected,
                safeOrbit,
                prev,
            });
            if (!arenaProtectionStatusEqual(prev, next)) {
                ent.components.set(ArenaProtectionComponent, next);
            }
        }

        for (const uuid of state.spawnedAtByUuid.keys()) {
            if (!activeUuids.has(uuid)) {
                clearArenaShipProtectionTracking(state, uuid);
            }
        }
        for (const uuid of state.weaponsJammedUntilByUuid.keys()) {
            if (!activeUuids.has(uuid)) {
                state.weaponsJammedUntilByUuid.delete(uuid);
            }
        }
        for (const uuid of state.portBeamSeqByUuid.keys()) {
            if (!activeUuids.has(uuid)) {
                state.portBeamSeqByUuid.delete(uuid);
            }
        }
        for (const uuid of state.hydratedAuthorityPortsByUuid.keys()) {
            if (!activeUuids.has(uuid)) {
                state.hydratedAuthorityPortsByUuid.delete(uuid);
            }
        }
        for (const uuid of state.seenAuthorityResetEpochByUuid.keys()) {
            if (!activeUuids.has(uuid) && !hasPendingPortStateForUuid(state, uuid)) {
                state.seenAuthorityResetEpochByUuid.delete(uuid);
            }
        }
    },
});

export function maybeGetArenaProtectionState(
    world: World | undefined,
): ArenaProtectionState | undefined {
    return world?.resources.get(ArenaProtectionStateResource);
}

export const ArenaProtectionPlugin: Plugin = {
    name: 'ArenaProtectionPlugin',
    build(world) {
        const deltaMaker = world.resources.get(DeltaResource);
        deltaMaker?.addComponent(ArenaProtectionComponent, {
            componentType: ArenaProtectionCodec,
        });
        world.addComponent(ArenaProtectionComponent);
        world.resources.set(ArenaProtectionStateResource, createArenaProtectionState());
        world.addSystem(ArenaProtectionTickSystem);
    },
    remove(world) {
        world.removeSystem(ArenaProtectionTickSystem);
        world.resources.delete(ArenaProtectionStateResource);
    },
};

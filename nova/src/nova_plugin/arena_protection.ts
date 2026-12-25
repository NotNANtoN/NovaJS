import { Emit, EmitNow, Entities, UUID } from 'nova_ecs/arg_types';
import { EntityMap } from 'nova_ecs/entity_map';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { System } from 'nova_ecs/system';
import { SingletonComponent, World } from 'nova_ecs/world';
import {
    activePortAggroRemainingMs,
    activeWeaponsJammedRemainingMs,
    ARENA_IN_COMBAT_TTL_MS,
    ARENA_PORT_DEFENSE_DISENGAGE_RADIUS,
    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    ARENA_PORT_DEFENSE_RANGE,
    ARENA_PORT_WARNING_WINDOW_MS,
    ArenaProtectionCodec,
    ArenaProtectionComponent,
    ArenaProtectionState,
    ArenaProtectionStateResource,
    ArenaProtectionStatus,
    clearArenaShipProtectionTracking,
    clearPortAggroOnDock,
    countNonMissionCargoTons,
    createArenaProtectionState,
    findInhabitedPortWithinRadius,
    firePortDefenseBatteryShot,
    InhabitedPortRef,
    isArenaShipProtected,
} from './arena_protection_component';
import { BoardingNoticeComponent } from './boarding_notice';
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
        const ports: InhabitedPortRef[] = [];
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
        state.inhabitedPorts = ports;

        // Prune expired pairwise outside-combat tags and port warnings
        for (const [k, at] of state.outsideCombatPairAt) {
            if (now - at > ARENA_IN_COMBAT_TTL_MS) {
                state.outsideCombatPairAt.delete(k);
            }
        }
        for (const [k, warnedAt] of state.portWarningsByKey) {
            if (now - warnedAt > ARENA_PORT_WARNING_WINDOW_MS) {
                state.portWarningsByKey.delete(k);
            }
        }
        for (const [u, jammedUntil] of state.weaponsJammedUntilByUuid) {
            if (jammedUntil <= now) {
                state.weaponsJammedUntilByUuid.delete(u);
            }
        }

        // Advance active non-stacking port defense batteries
        for (const [k, entry] of state.portAggroByKey) {
            if (entry.expiresAt <= now) {
                state.portAggroByKey.delete(k);
                continue;
            }
            const offender = entities.get(entry.offenderUuid);
            if (!offender) {
                // Keep entry alive until expiresAt so disconnect/relog can't dodge port defense
                continue;
            }
            const mov = offender.components.get(MovementStateComponent);
            const dead = offender.components.has(DestructionStartedComponent)
                || offender.components.has(PlayerDeathComponent);
            if (dead || !mov) {
                state.portAggroByKey.delete(k);
                continue;
            }
            const dist = Math.hypot(mov.position.x - entry.planetX, mov.position.y - entry.planetY);
            if (dist > ARENA_PORT_DEFENSE_DISENGAGE_RADIUS) {
                state.portAggroByKey.delete(k);
                offender.components.set(BoardingNoticeComponent, {
                    text: `${entry.planetName.toUpperCase()} DEFENSE: Target out of range — standing down.`,
                });
                continue;
            }

            if (dist <= ARENA_PORT_DEFENSE_RANGE) {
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

            // Clear aggro from OTHER planets strictly when server-authoritative docking confirms landed
            if (authority && !authority.retired && authority.landed) {
                clearPortAggroOnDock(state, uuid, authority.landed);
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
            const aggroMs = activePortAggroRemainingMs(state, uuid, now);
            const portAggroSec = aggroMs > 0 ? Math.ceil(aggroMs / 1_000) : undefined;
            const jamMs = activeWeaponsJammedRemainingMs(state, uuid, now);
            const weaponsJammedSec = jamMs > 0 ? Math.ceil(jamMs / 1_000) : undefined;

            const prev = ent.components.get(ArenaProtectionComponent);
            const unchanged = prev
                && prev.spawnProtected === spawnProtected
                && prev.safeOrbit === safeOrbit
                && prev.portAggroSec === portAggroSec
                && prev.weaponsJammedSec === weaponsJammedSec;
            if (!unchanged) {
                const next: ArenaProtectionStatus = {
                    spawnProtected,
                    safeOrbit,
                    ...(portAggroSec !== undefined ? { portAggroSec } : {}),
                    ...(weaponsJammedSec !== undefined ? { weaponsJammedSec } : {}),
                    ...(prev?.portBeamSeq !== undefined ? {
                        portBeamPx: prev.portBeamPx,
                        portBeamPy: prev.portBeamPy,
                        portBeamEmp: prev.portBeamEmp,
                        portBeamSeq: prev.portBeamSeq,
                    } : {}),
                };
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

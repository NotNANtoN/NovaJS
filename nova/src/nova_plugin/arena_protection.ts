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
    ARENA_IN_COMBAT_TTL_MS,
    ARENA_PORT_DEFENSE_DAMAGE_ARMOR,
    ARENA_PORT_DEFENSE_DAMAGE_SHIELD,
    ARENA_PORT_DEFENSE_DISENGAGE_RADIUS,
    ARENA_PORT_DEFENSE_FIRE_INTERVAL_MS,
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
import { ArmorComponent, ShieldComponent } from './health_plugin';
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

        // Cache inhabited ports (including faction govt) once per step
        const ports: InhabitedPortRef[] = [];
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

            if (
                dist <= ARENA_PORT_DEFENSE_RANGE
                && now - entry.lastFiredAt >= ARENA_PORT_DEFENSE_FIRE_INTERVAL_MS
            ) {
                entry.lastFiredAt = now;
                const nextSeq = (state.portBeamSeqByUuid.get(entry.offenderUuid) ?? 0) + 1;
                state.portBeamSeqByUuid.set(entry.offenderUuid, nextSeq);

                const shield = offender.components.get(ShieldComponent);
                const armor = offender.components.get(ArmorComponent);
                let appliedShield = 0;
                let appliedArmor = 0;
                let remaining = 0;
                if (shield && shield.current > 0) {
                    const prev = shield.current;
                    shield.current = Math.max(0, shield.current - ARENA_PORT_DEFENSE_DAMAGE_SHIELD);
                    appliedShield = prev - shield.current;
                    const overflow = Math.max(0, ARENA_PORT_DEFENSE_DAMAGE_SHIELD - prev);
                    remaining = overflow > 0 ? overflow / ARENA_PORT_DEFENSE_DAMAGE_SHIELD : 0;
                } else {
                    remaining = 1;
                }
                if (armor && remaining > 0) {
                    const prev = armor.current;
                    armor.current = Math.max(0, armor.current - ARENA_PORT_DEFENSE_DAMAGE_ARMOR * remaining);
                    appliedArmor = prev - armor.current;
                    if (armor.current === 0) {
                        offender.components.set(LastAttackerComponent, `port:${entry.planetId}`);
                        emit(ZeroArmorEvent, time, [entry.offenderUuid]);
                    }
                }
                if (appliedShield > 0 || appliedArmor > 0) {
                    // Emit AppliedDamageEvent so bots flee, landing cancels, and telemetry tracks port hits
                    emitNow(AppliedDamageEvent, {
                        shield: appliedShield,
                        armor: appliedArmor,
                        damager: `port:${entry.planetId}`,
                        fromExplosion: false,
                    }, [entry.offenderUuid]);
                }
                const prevStatus = offender.components.get(ArenaProtectionComponent);
                offender.components.set(ArenaProtectionComponent, {
                    spawnProtected: prevStatus?.spawnProtected ?? false,
                    safeOrbit: prevStatus?.safeOrbit ?? false,
                    portAggroSec: Math.ceil((entry.expiresAt - now) / 1_000),
                    portBeamPx: entry.planetX,
                    portBeamPy: entry.planetY,
                    portBeamEmp: false,
                    portBeamSeq: nextSeq,
                });
            }
        }

        // Track active ship protection & safe-orbit status (dirty-checked; NO auto-45s grace on undock/jump!)
        const activeUuids = new Set<string>();
        for (let i = 0; i < ships.length; i++) {
            const [uuid, ship, mov, playerState, bot, authority] = ships[i]!;
            const isArenaShip = realmIsArena || isArenaMode(playerState) || Boolean(bot);
            if (!isArenaShip) {
                continue;
            }
            activeUuids.add(uuid);

            // Clear aggro from OTHER planets strictly when server-authoritative docking confirms landed
            if (authority && !authority.retired && authority.landed) {
                clearPortAggroOnDock(state, uuid, authority.landed);
            }

            const ent = entities.get(uuid);
            if (!ent) continue;

            const kills = playerState ? (playerState.kills ?? 0) : 0;
            const cargoTons = playerState
                ? countNonMissionCargoTons(playerState)
                : (bot?.carriedCargo?.reduce((sum: number, c: { tons: number }) => sum + Math.max(0, c.tons), 0) ?? 0);
            const spawnProtected = isArenaShipProtected(
                state,
                uuid,
                ship.id,
                kills,
                cargoTons,
                now,
                bot?.tier,
                ent,
            );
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

            const prev = ent.components.get(ArenaProtectionComponent);
            const unchanged = prev
                && prev.spawnProtected === spawnProtected
                && prev.safeOrbit === safeOrbit
                && prev.portAggroSec === portAggroSec;
            if (!unchanged) {
                const next: ArenaProtectionStatus = {
                    spawnProtected,
                    safeOrbit,
                    ...(portAggroSec !== undefined ? { portAggroSec } : {}),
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

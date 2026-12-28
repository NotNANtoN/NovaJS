import * as t from 'io-ts';
import { Emit, GetEntity, UUID } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { DeleteEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import {
    excludeFromStateHash,
    MultiplayerData,
    replicationPolicies,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { sameResourceId } from '../common/resource_id';
import { ARENA_PORT_DEFENSE_ORBIT_RADIUS } from './arena_protection_component';
import { BoardingNoticeComponent } from './boarding_notice';
import { CloakStateComponent } from './cloaking_plugin';
import { HitboxHullComponent, Hull } from './collisions_plugin';
import { CombatAuthorityComponent, noteServerHolds } from './combat_resources';
import {
    ConquestCargoRarityCodec,
    ConquestCommoditySpec,
    isPlanetHarvestable,
    isSpaceStationStellar,
    isStellarInhabited,
    planetaryHarvestYieldForPlanet,
} from './conquest_cargo';
import { isArenaMode } from './conquest_config';
import { ConquestRuntimeResource, wrappedDelta } from './conquest/runtime';
import { ControlStateEvent } from './control_state_event';
import { AppliedDamageEvent } from './damage_events';
import { PlayerDeathComponent } from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { ArmorComponent } from './health_plugin';
import { JumpStateComponent } from './jump_plugin';
import { OutfitsState, OutfitsStateComponent } from './outfit_plugin';
import {
    LandingStateComponent,
    PlanetComponent,
    PlanetDataComponent,
    PlanetType,
} from './planet_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import {
    allocateCargo,
    getFreeSpace,
    PlayerState,
    PlayerStateComponent,
} from './player_state';
import { ServerReconciliationResource } from './server_reconciliation';
import { SoundEvent } from './sound_event';
import { isStellarTargetable } from './stellar_visibility';
import { SystemIdResource } from './system_id_resource';
import { VELLOS_MATTER_SIEVE_ID } from './vellos_disciplines';

/** Orbital harvest range margin beyond a planet's radius, in engine units. */
export const HARVEST_ORBIT_MARGIN = 220;
/** Default planet radius when no HitboxHullComponent is available. */
export const DEFAULT_PLANET_RADIUS = 80;
/** Maximum ship speed (engine units/sec) allowed while harvesting a planet. */
export const HARVEST_MAX_SPEED = 120;
/** Base milliseconds required to extract 1 ton of planetary specialty cargo. */
export const HARVEST_BASE_INTERVAL_MS = 1_200;
/** Minimum milliseconds per ton after stacking mining upgrades (before vein fatigue). */
export const HARVEST_MIN_INTERVAL_MS = 600;
/** Damage threshold that interrupts active planetary extraction. */
export const HARVEST_INTERRUPT_SHIELD_DAMAGE = 15;

/** Full fresh vein reserve per planetary extraction body, in tons. */
export const PLANETARY_VEIN_MAX_RESERVE = 30;
/** Floor on negative vein reserve so heavily camped bodies still recover cleanly. */
export const PLANETARY_VEIN_MIN_RESERVE = -60;
/** Continuous per-body vein regeneration rate, in tons per second. */
export const PLANETARY_VEIN_REGEN_TONS_PER_SEC = 0.22;

export const HarvestVeinStateCodec = t.union([
    t.literal('rich'),
    t.literal('strained'),
    t.literal('depleted'),
]);
export type HarvestVeinState = t.TypeOf<typeof HarvestVeinStateCodec>;

export interface PlanetaryVeinStatus {
    readonly reserve: number;
    readonly veinState: HarvestVeinState;
    readonly intervalMultiplier: number;
}

interface PlanetaryVeinEntry {
    reserve: number;
    updatedAtMs: number;
}

/**
 * Server-side shared per-body planetary vein reserve tracker.
 * Uses lazy timestamp regeneration (no extra StepEvent system) so idle worlds
 * incur zero tick overhead while active mining slows smoothly under heavy draw:
 * - `reserve > 0t`: `'rich'` (`1.0x`)
 * - `-30t <= reserve <= 0t`: `'strained'` (`2.5x`)
 * - `reserve < -30t`: `'depleted'` (`4.0x`)
 */
export class PlanetaryVeinReserveState {
    readonly maxReserve: number;
    readonly regenTonsPerSec: number;
    readonly minReserve: number;
    private readonly veins = new Map<string, PlanetaryVeinEntry>();

    constructor(
        maxReserve = PLANETARY_VEIN_MAX_RESERVE,
        regenTonsPerSec = PLANETARY_VEIN_REGEN_TONS_PER_SEC,
        minReserve = PLANETARY_VEIN_MIN_RESERVE,
    ) {
        this.maxReserve = maxReserve;
        this.regenTonsPerSec = regenTonsPerSec;
        this.minReserve = minReserve;
    }

    private keyFor(planetId: string): string {
        return planetId.trim().toLowerCase();
    }

    private regenerateEntry(key: string, nowMs: number): PlanetaryVeinEntry {
        let entry = this.veins.get(key);
        if (!entry) {
            entry = { reserve: this.maxReserve, updatedAtMs: nowMs };
            this.veins.set(key, entry);
            return entry;
        }
        if (nowMs > entry.updatedAtMs) {
            const elapsedSec = (nowMs - entry.updatedAtMs) / 1_000;
            entry.reserve = Math.min(
                this.maxReserve,
                entry.reserve + elapsedSec * this.regenTonsPerSec,
            );
            entry.updatedAtMs = nowMs;
        } else if (nowMs < entry.updatedAtMs) {
            entry.updatedAtMs = nowMs;
        }
        return entry;
    }

    getReserve(planetId: string, nowMs: number): number {
        const key = this.keyFor(planetId);
        if (!this.veins.has(key)) {
            return this.maxReserve;
        }
        const entry = this.regenerateEntry(key, nowMs);
        if (entry.reserve >= this.maxReserve - 1e-6) {
            this.veins.delete(key);
            return this.maxReserve;
        }
        return entry.reserve;
    }

    getVeinStatus(planetId: string, nowMs: number): PlanetaryVeinStatus {
        const reserve = this.getReserve(planetId, nowMs);
        if (reserve > 0) {
            return { reserve, veinState: 'rich', intervalMultiplier: 1.0 };
        }
        if (reserve >= -30) {
            return { reserve, veinState: 'strained', intervalMultiplier: 2.5 };
        }
        return { reserve, veinState: 'depleted', intervalMultiplier: 4.0 };
    }

    consume(planetId: string, tons: number, nowMs: number): PlanetaryVeinStatus {
        const key = this.keyFor(planetId);
        const entry = this.regenerateEntry(key, nowMs);
        const draw = Number.isFinite(tons) && tons > 0 ? tons : 0;
        entry.reserve = Math.max(this.minReserve, entry.reserve - draw);
        entry.updatedAtMs = nowMs;
        return this.getVeinStatus(planetId, nowMs);
    }

    clear(): void {
        this.veins.clear();
    }
}

export const PlanetaryVeinReserveResource =
    new Resource<PlanetaryVeinReserveState>('PlanetaryVeinReserve');

export const HarvestRequestCodec = t.type({
    active: t.boolean,
    planetId: t.string,
    sequence: t.number,
});
export type HarvestRequest = t.TypeOf<typeof HarvestRequestCodec>;
export const HarvestRequestComponent =
    new Component<HarvestRequest>('HarvestRequestComponent');

replicationPolicies.register(HarvestRequestComponent, {
    codec: HarvestRequestCodec,
    authority: 'owning-client',
});
excludeFromStateHash(HarvestRequestComponent.name);

export const HarvestBeamStateCodec = t.intersection([
    t.type({
        active: t.boolean,
        planetId: t.string,
        planetUuid: t.string,
        commodity: t.string,
        rarity: ConquestCargoRarityCodec,
        progress: t.number,
    }),
    t.partial({
        veinState: HarvestVeinStateCodec,
    }),
]);
export type HarvestBeamState = t.TypeOf<typeof HarvestBeamStateCodec>;
export const HarvestBeamStateComponent =
    new Component<HarvestBeamState>('HarvestBeamStateComponent');

replicationPolicies.register(HarvestBeamStateComponent, {
    codec: HarvestBeamStateCodec,
    authority: 'server',
});
excludeFromStateHash(HarvestBeamStateComponent.name);

export interface HarvestPlanetCandidate {
    uuid: string;
    planet: PlanetType;
    planetName: string;
    planetRadius: number;
    distance: number;
    spec: ConquestCommoditySpec;
}

export function estimatePlanetRadius(hull?: Hull): number {
    if (hull) {
        const bbox = hull.bbox;
        const halfW = (bbox.maxX - bbox.minX) * 0.5;
        const halfH = (bbox.maxY - bbox.minY) * 0.5;
        if (
            Number.isFinite(halfW)
            && Number.isFinite(halfH)
            && halfW >= 0
            && halfH >= 0
            && (halfW > 0 || halfH > 0)
        ) {
            return Math.max(40, Math.min(220, Math.round((halfW + halfH) * 0.5)));
        }
    }
    return DEFAULT_PLANET_RADIUS;
}

export function planetaryHarvestMaxRange(planetRadius: number): number {
    const margin = Math.min(HARVEST_ORBIT_MARGIN, Math.max(130, planetRadius * 3));
    return planetRadius + margin;
}

export function harvestIntervalMs(outfits?: OutfitsState, veinMultiplier = 1): number {
    let interval = HARVEST_BASE_INTERVAL_MS;
    if (outfits) {
        const sieveCount = Math.min(3, Math.max(0, Math.floor(outfits.get(VELLOS_MATTER_SIEVE_ID)?.count ?? 0)));
        const tractorCount = Math.min(
            4,
            Math.max(0, Math.floor(outfits.get('conquest:mining_tractor')?.count ?? 0)) + sieveCount,
        );
        if (tractorCount > 0) {
            interval *= Math.pow(0.92, tractorCount);
        }
        const drillCount = Math.min(
            3,
            Math.max(0, Math.floor(outfits.get('conquest:seismic_drill')?.count ?? 0)) + sieveCount,
        );
        if (drillCount > 0) {
            interval *= Math.pow(0.84, drillCount);
        }
    }
    const base = Math.max(HARVEST_MIN_INTERVAL_MS, Math.round(interval));
    const mult = Number.isFinite(veinMultiplier) && veinMultiplier > 0 ? veinMultiplier : 1;
    return Math.round(base * mult);
}

export const HarvestPlanetsQuery = new Query([
    UUID,
    PlanetComponent,
    MovementStateComponent,
    Optional(PlanetDataComponent),
    Optional(HitboxHullComponent),
] as const, 'HarvestPlanets');

type HarvestPlanetRow = readonly [
    string,
    PlanetType,
    { position: { x: number; y: number } },
    { name?: string; flags?: number; flags2?: number; inhabited?: boolean } | undefined,
    Hull | undefined,
];

function stellarMetaFromRow(
    planet: PlanetType,
    planetData: { name?: string; flags?: number; flags2?: number; inhabited?: boolean } | undefined,
): { flags?: number; flags2?: number; inhabited?: boolean; name: string } {
    return {
        flags: planet.flags ?? planetData?.flags,
        flags2: planet.flags2 ?? planetData?.flags2,
        inhabited: planet.inhabited ?? planetData?.inhabited,
        name: planet.name ?? planetData?.name ?? planet.id,
    };
}

export function findHarvestablePlanet(
    shipPosition: { x: number; y: number },
    planets: readonly HarvestPlanetRow[],
    playerState: PlayerState | undefined,
    systemId: string | undefined,
    requestedPlanetId?: string,
): HarvestPlanetCandidate | undefined {
    // Track inhabited ports whose safe-orbit defense perimeter currently shelters the ship.
    const shelteringPorts: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < planets.length; i++) {
        const [, planet, planetMov, planetData] = planets[i]!;
        if (playerState && !isStellarTargetable(playerState, planet.id)) {
            continue;
        }
        const meta = stellarMetaFromRow(planet, planetData);
        if (!isSpaceStationStellar(meta) && !isStellarInhabited(meta)) {
            continue;
        }
        const dx = wrappedDelta(planetMov.position.x, shipPosition.x);
        const dy = wrappedDelta(planetMov.position.y, shipPosition.y);
        if (Math.hypot(dx, dy) <= ARENA_PORT_DEFENSE_ORBIT_RADIUS) {
            shelteringPorts.push(planetMov.position);
        }
    }

    let best: HarvestPlanetCandidate | undefined;
    for (let i = 0; i < planets.length; i++) {
        const [planetUuid, planet, planetMov, planetData, hull] = planets[i]!;
        if (playerState && !isStellarTargetable(playerState, planet.id)) {
            continue;
        }
        if (requestedPlanetId && !sameResourceId(planet.id, requestedPlanetId)) {
            continue;
        }
        const meta = stellarMetaFromRow(planet, planetData);
        if (!isPlanetHarvestable(meta)) {
            continue;
        }
        // Never permit harvesting an extraction world that sits outside a port's
        // safe-orbit defense bubble while the ship remains sheltered inside it
        // (closes safe-zone cheese mining of Luna/Phobos/Io from parent orbit
        // without locking out legacy retail systems where an uninhabited body
        // physically lies inside a station's 220u radius).
        let shelteredFromOutsideBody = false;
        for (let p = 0; p < shelteringPorts.length; p++) {
            const port = shelteringPorts[p]!;
            const bodyToPort = Math.hypot(
                wrappedDelta(port.x, planetMov.position.x),
                wrappedDelta(port.y, planetMov.position.y),
            );
            if (bodyToPort > ARENA_PORT_DEFENSE_ORBIT_RADIUS) {
                shelteredFromOutsideBody = true;
                break;
            }
        }
        if (shelteredFromOutsideBody) {
            continue;
        }
        const planetRadius = estimatePlanetRadius(hull);
        const maxRange = planetaryHarvestMaxRange(planetRadius);
        const dx = wrappedDelta(planetMov.position.x, shipPosition.x);
        const dy = wrappedDelta(planetMov.position.y, shipPosition.y);
        const distance = Math.hypot(dx, dy);
        if (distance > maxRange) {
            continue;
        }
        if (!best || distance < best.distance) {
            best = {
                uuid: planetUuid,
                planet,
                planetName: meta.name,
                planetRadius,
                distance,
                spec: planetaryHarvestYieldForPlanet(
                    planet.id,
                    systemId,
                    meta.name,
                    isStellarInhabited(meta),
                ),
            };
        }
    }
    return best;
}

export interface NearbyPortBlockInfo {
    name: string;
    isStation: boolean;
}

export function findInhabitedPortInHarvestRange(
    shipPosition: { x: number; y: number },
    planets: readonly HarvestPlanetRow[],
    playerState: PlayerState | undefined,
): NearbyPortBlockInfo | undefined {
    let best: NearbyPortBlockInfo | undefined;
    let bestDist = Infinity;
    for (let i = 0; i < planets.length; i++) {
        const [, planet, planetMov, planetData, hull] = planets[i]!;
        if (playerState && !isStellarTargetable(playerState, planet.id)) {
            continue;
        }
        const meta = stellarMetaFromRow(planet, planetData);
        const isStation = isSpaceStationStellar(meta);
        if (!isStation && !isStellarInhabited(meta)) {
            continue;
        }
        const maxRange = planetaryHarvestMaxRange(estimatePlanetRadius(hull));
        const distance = Math.hypot(
            wrappedDelta(planetMov.position.x, shipPosition.x),
            wrappedDelta(planetMov.position.y, shipPosition.y),
        );
        if (distance <= maxRange && distance < bestDist) {
            bestDist = distance;
            best = { name: meta.name, isStation };
        }
    }
    return best;
}

export function findSpaceStationInHarvestRange(
    shipPosition: { x: number; y: number },
    planets: readonly HarvestPlanetRow[],
    playerState: PlayerState | undefined,
): string | undefined {
    const nearby = findInhabitedPortInHarvestRange(shipPosition, planets, playerState);
    return nearby?.isStation ? nearby.name : undefined;
}

interface PlanetaryHarvestRuntimeState {
    readonly accumMsByShip: Map<string, number>;
    readonly haltedSequenceByShip: Map<string, number>;
}

const PlanetaryHarvestRuntimeResource =
    new Resource<PlanetaryHarvestRuntimeState>('PlanetaryHarvestRuntime');

export const PlayerHarvestInputSystem = new System({
    name: 'PlayerHarvestInput',
    events: [ControlStateEvent],
    args: [
        ControlStateEvent,
        PlayerShipSelector,
        MovementStateComponent,
        Optional(PlayerStateComponent),
        Optional(HarvestRequestComponent),
        Optional(HarvestBeamStateComponent),
        Optional(CloakStateComponent),
        Optional(JumpStateComponent),
        Optional(LandingStateComponent),
        HarvestPlanetsQuery,
        PlatformResource,
        GetEntity,
        Optional(SystemIdResource),
    ] as const,
    step(
        controlState,
        _player,
        movement,
        playerState,
        request,
        beamState,
        cloak,
        jump,
        landing,
        planets,
        platform,
        entity,
        systemId,
    ) {
        if (platform !== 'browser' || controlState.get('harvest') !== 'start') {
            return;
        }
        if (!playerState || !isArenaMode(playerState)) {
            return;
        }
        const nextSequence = (request?.sequence ?? 0) + 1;
        // Toggle off only when an active harvest beam is running so a server-side
        // halt (damage/speed/range/full-hold) never forces a double-tap of G.
        if (beamState?.active) {
            entity.components.set(HarvestRequestComponent, {
                active: false,
                planetId: '',
                sequence: nextSequence,
            });
            return;
        }
        if (cloak?.cloaked) {
            entity.components.set(BoardingNoticeComponent, {
                text: 'Decloak before engaging orbital harvester.',
            });
            return;
        }
        if (jump) {
            entity.components.set(BoardingNoticeComponent, {
                text: 'Cannot harvest while in hyperspace.',
            });
            return;
        }
        if (landing?.phase === 'descending') {
            return;
        }

        const candidate = findHarvestablePlanet(
            movement.position,
            planets,
            playerState,
            systemId,
        );
        if (!candidate) {
            const nearbyPort = findInhabitedPortInHarvestRange(
                movement.position,
                planets,
                playerState,
            );
            entity.components.set(BoardingNoticeComponent, {
                text: nearbyPort?.isStation
                    ? `Cannot harvest from ${nearbyPort.name} (Trade Station) — mine uninhabited moons, asteroids, or comets.`
                    : nearbyPort
                        ? `${nearbyPort.name} is an inhabited Port — harvest uninhabited moons, asteroids, or comets.`
                        : 'Move within orbital range of an uninhabited moon to harvest resources.',
            });
            return;
        }
        const speed = Math.hypot(movement.velocity.x, movement.velocity.y);
        if (speed >= HARVEST_MAX_SPEED) {
            entity.components.set(BoardingNoticeComponent, {
                text: `Slow down (< ${HARVEST_MAX_SPEED} u/s) to harvest ${candidate.spec.name}.`,
            });
            return;
        }
        if (getFreeSpace(playerState) <= 0) {
            entity.components.set(BoardingNoticeComponent, {
                text: 'Cargo hold full — land at a planet to sell',
            });
            return;
        }
        entity.components.set(HarvestRequestComponent, {
            active: true,
            planetId: candidate.planet.id,
            sequence: nextSequence,
        });
    },
});

export const PlanetaryHarvestInterruptSystem = new System({
    name: 'PlanetaryHarvestInterrupt',
    events: [AppliedDamageEvent],
    args: [
        AppliedDamageEvent,
        HarvestBeamStateComponent,
        Optional(HarvestRequestComponent),
        UUID,
        GetEntity,
        PlatformResource,
        PlanetaryHarvestRuntimeResource,
        Optional(PlayerStateComponent),
        Optional(ConquestRuntimeResource),
    ] as const,
    step(applied, beamState, request, shipUuid, entity, platform, runtime, playerState, conquestRuntime) {
        if (platform !== 'node' || !beamState.active) {
            return;
        }
        if (applied.armor > 0 || applied.shield >= HARVEST_INTERRUPT_SHIELD_DAMAGE) {
            runtime.accumMsByShip.delete(shipUuid);
            conquestRuntime?.botHarvestAccumMsByBot.delete(shipUuid);
            if (request) {
                runtime.haltedSequenceByShip.set(shipUuid, request.sequence);
            }
            entity.components.delete(HarvestBeamStateComponent);
            if (playerState) {
                entity.components.set(BoardingNoticeComponent, {
                    text: 'Orbital extraction interrupted by enemy fire!',
                });
            }
        }
    },
});

export const ServerPlanetaryHarvestSystem = new System({
    name: 'ServerPlanetaryHarvest',
    args: [
        HarvestRequestComponent,
        PlayerStateComponent,
        MovementStateComponent,
        MultiplayerData,
        UUID,
        GetEntity,
        HarvestPlanetsQuery,
        PlatformResource,
        TimeResource,
        Emit,
        PlanetaryHarvestRuntimeResource,
        Optional(SystemIdResource),
        Optional(OutfitsStateComponent),
        Optional(ArmorComponent),
        Optional(DestructionStartedComponent),
        Optional(PlayerDeathComponent),
        Optional(CloakStateComponent),
        Optional(JumpStateComponent),
        Optional(LandingStateComponent),
        Optional(ServerReconciliationResource),
        Optional(PlanetaryVeinReserveResource),
    ] as const,
    step(
        request,
        playerState,
        movement,
        multiplayer,
        shipUuid,
        entity,
        planets,
        platform,
        time,
        emit,
        runtime,
        systemId,
        outfits,
        armor,
        destructionStarted,
        playerDeath,
        cloak,
        jump,
        landing,
        reconciliation,
        veinReserves,
    ) {
        if (platform !== 'node' || multiplayer.owner === 'server') {
            return;
        }

        const stopHarvest = (haltCurrentSequence: boolean, notice?: string) => {
            runtime.accumMsByShip.delete(shipUuid);
            if (haltCurrentSequence) {
                runtime.haltedSequenceByShip.set(shipUuid, request.sequence);
            }
            if (entity.components.has(HarvestBeamStateComponent)) {
                entity.components.delete(HarvestBeamStateComponent);
            }
            if (notice) {
                entity.components.set(BoardingNoticeComponent, { text: notice });
            }
        };

        const authority = entity.components.get(CombatAuthorityComponent);
        const isDescending = landing?.phase === 'descending';
        if (
            !request.active
            || !isArenaMode(playerState)
            || destructionStarted
            || playerDeath
            || (armor && armor.current <= 0)
            || cloak?.cloaked
            || jump
            || isDescending
            || authority?.landed
        ) {
            if (!request.active) {
                runtime.haltedSequenceByShip.delete(shipUuid);
            }
            const deadOrDying = Boolean(
                destructionStarted || playerDeath || (armor && armor.current <= 0),
            );
            const haltDueToState = Boolean(
                request.active && (deadOrDying || cloak?.cloaked || jump || isDescending || authority?.landed),
            );
            stopHarvest(haltDueToState);
            return;
        }

        if (runtime.haltedSequenceByShip.get(shipUuid) === request.sequence) {
            stopHarvest(false);
            return;
        }

        if (getFreeSpace(playerState) <= 0) {
            stopHarvest(true, 'Cargo hold full — land at a planet to sell');
            return;
        }

        const speed = Math.hypot(movement.velocity.x, movement.velocity.y);
        if (speed >= HARVEST_MAX_SPEED) {
            const wasActive = entity.components.get(HarvestBeamStateComponent)?.active;
            stopHarvest(true, wasActive ? 'Orbital extraction stopped — speed too high.' : undefined);
            return;
        }

        const requestedPlanetId = request.planetId.trim();
        if (!requestedPlanetId) {
            stopHarvest(true);
            return;
        }

        const candidate = findHarvestablePlanet(
            movement.position,
            planets,
            playerState,
            systemId,
            requestedPlanetId,
        );
        if (!candidate) {
            const wasActive = entity.components.get(HarvestBeamStateComponent)?.active;
            stopHarvest(true, wasActive ? 'Orbital extraction stopped — left planetary orbit.' : undefined);
            return;
        }

        const existing = entity.components.get(HarvestBeamStateComponent);
        const nowMs = time.time;
        let veinStatus = veinReserves?.getVeinStatus(candidate.planet.id, nowMs);
        let interval = harvestIntervalMs(outfits, veinStatus?.intervalMultiplier ?? 1);
        const dtMs = Math.min(100, Math.max(0, time.delta_ms || 16));
        const switchedPlanet = Boolean(
            existing?.active && !sameResourceId(existing.planetId, candidate.planet.id),
        );
        let accum = (switchedPlanet ? 0 : (runtime.accumMsByShip.get(shipUuid) ?? 0)) + dtMs;
        let extracted = 0;

        while (accum >= interval && getFreeSpace(playerState) > 0) {
            accum -= interval;
            const ok = allocateCargo(playerState, {
                commodity: candidate.spec.name,
                tons: 1,
                isMissionCargo: false,
                originPlanetId: candidate.planet.id,
                ...(systemId ? { originSystemId: systemId } : {}),
            });
            if (!ok) {
                break;
            }
            extracted++;
            if (veinReserves) {
                veinStatus = veinReserves.consume(candidate.planet.id, 1, nowMs);
                interval = harvestIntervalMs(outfits, veinStatus.intervalMultiplier);
            }
        }

        if (extracted > 0) {
            noteServerHolds(multiplayer.owner, playerState.holds, reconciliation, authority);
            authority?.project(entity);
            SoundEvent.emit(emit, {
                id: 'nova:150',
                position: movement.position,
            });
            if (getFreeSpace(playerState) <= 0) {
                stopHarvest(true, 'Cargo hold full — land at a planet to sell');
                return;
            }
        }

        runtime.accumMsByShip.set(shipUuid, accum);
        const progress = Math.min(1, Math.max(0, Math.round((accum / interval) * 20) / 20));
        const veinState: HarvestVeinState = veinStatus?.veinState ?? 'rich';
        if (
            !existing
            || !existing.active
            || existing.planetId !== candidate.planet.id
            || existing.planetUuid !== candidate.uuid
            || existing.commodity !== candidate.spec.name
            || existing.rarity !== candidate.spec.rarity
            || existing.progress !== progress
            || existing.veinState !== veinState
        ) {
            entity.components.set(HarvestBeamStateComponent, {
                active: true,
                planetId: candidate.planet.id,
                planetUuid: candidate.uuid,
                commodity: candidate.spec.name,
                rarity: candidate.spec.rarity,
                progress,
                veinState,
            });
        }
    },
});

const ClearHarvestOnLandingSystem = new System({
    name: 'ClearHarvestOnLanding',
    args: [
        LandingStateComponent,
        UUID,
        GetEntity,
        PlanetaryHarvestRuntimeResource,
        Optional(HarvestRequestComponent),
        Optional(HarvestBeamStateComponent),
    ] as const,
    step(landing, shipUuid, entity, runtime, request, beam) {
        if (landing.phase !== 'descending') {
            return;
        }
        runtime.accumMsByShip.delete(shipUuid);
        if (request) {
            entity.components.delete(HarvestRequestComponent);
        }
        if (beam) {
            entity.components.delete(HarvestBeamStateComponent);
        }
    },
});

const PlanetaryHarvestCleanupSystem = new System({
    name: 'PlanetaryHarvestCleanup',
    events: [DeleteEvent],
    args: [UUID, PlanetaryHarvestRuntimeResource] as const,
    step(entityUuid, runtime) {
        runtime.accumMsByShip.delete(entityUuid);
        runtime.haltedSequenceByShip.delete(entityUuid);
    },
});

export const PlanetaryHarvestPlugin: Plugin = {
    name: 'PlanetaryHarvestPlugin',
    build(world) {
        world.resources.set(PlanetaryHarvestRuntimeResource, {
            accumMsByShip: new Map(),
            haltedSequenceByShip: new Map(),
        });
        if (!world.resources.has(PlanetaryVeinReserveResource)) {
            world.resources.set(PlanetaryVeinReserveResource, new PlanetaryVeinReserveState());
        }
        world.addComponent(HarvestRequestComponent);
        world.addComponent(HarvestBeamStateComponent);
        const deltaMaker = world.resources.get(DeltaResource);
        if (deltaMaker) {
            deltaMaker.addComponent(HarvestRequestComponent, {
                componentType: HarvestRequestCodec,
            });
            deltaMaker.addComponent(HarvestBeamStateComponent, {
                componentType: HarvestBeamStateCodec,
            });
        }
        world.addSystem(PlayerHarvestInputSystem);
        world.addSystem(PlanetaryHarvestInterruptSystem);
        world.addSystem(ClearHarvestOnLandingSystem);
        world.addSystem(ServerPlanetaryHarvestSystem);
        world.addSystem(PlanetaryHarvestCleanupSystem);
    },
    remove(world) {
        world.removeSystem(PlayerHarvestInputSystem);
        world.removeSystem(PlanetaryHarvestInterruptSystem);
        world.removeSystem(ClearHarvestOnLandingSystem);
        world.removeSystem(ServerPlanetaryHarvestSystem);
        world.removeSystem(PlanetaryHarvestCleanupSystem);
        world.resources.delete(PlanetaryHarvestRuntimeResource);
        world.resources.delete(PlanetaryVeinReserveResource);
    },
};

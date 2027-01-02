import { EmitNow, Entities, UUID } from 'nova_ecs/arg_types';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MovementDriverComponent, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import { v4 as uuid } from 'uuid';
import {
    AlienGuardianCodec,
    AlienGuardianComponent,
    AlienGuardianState,
} from './alien_guardian_component';
import { AsteroidComponent, enforceOreEntityCap, makeAsteroid, makeOre } from './asteroid_plugin';
import { rollArenaAsteroidCargo, selectTopHalfCometTypes } from './asteroid_physics';
import { BoardingNoticeComponent } from './boarding_notice';
import { CombatAuthorityComponent } from './combat_resources';
import { isWormholeOrHypergateStellar } from './conquest_cargo';
import {
    ConquestBotComponent,
    ConquestFaction,
    conquestFactionFromGovt,
    estimateHullCombatTier,
    isConquestMode,
    playerConquestFaction,
} from './conquest_config';
import { ConquestMatchControllerResource } from './conquest_match';
import {
    DamagedEvent,
    DeathEvent,
    DisabledComponent,
    LastAttackerComponent,
    PlayerDeathComponent,
} from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { EntityBudgetResource, reserveEntity } from './entity_budget';
import { authorExternalImpulse } from './external_impulse';
import { resolveFleetRootUuid } from './fleet_lineage';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import {
    ALIEN_GUARDIAN_GOVT,
    computeSolarGravityAccelForBody,
    computeSolarGravityAccelForShip,
    isMegaCustomPlanetId,
    MEGA_GUARDIAN_BOUNTY_CREDITS,
    MEGA_GUARDIAN_RADIUS,
    MEGA_MAX_ACTIVE_GUARDIANS,
    MEGA_SAFE_RADIUS,
    MEGA_SLINGSHOT_SWARM_INTERVAL_MS,
    MEGA_SLINGSHOT_SWARM_ROCK_COUNT,
    MEGA_STAR_CORONA_RADIUS,
    MEGA_STAR_HEAT_DPS,
    MEGA_STAR_RADIUS,
    MEGA_SYSTEM_ID,
    megaSystemSlingshotSwarmSpawn,
    resolveMegaSystemOrbitPositions,
    resolveMegaSystemStellarRoles,
    sortMegaSystemPlanetIds,
} from './mega_system_layout';
import {
    ChooseRandomTargetComponent,
    GovtComponent,
    WanderComponent,
} from './npc_components';
import { makeNpc } from './make_npc';
import { OutfitsStateComponent, outfitsStateFromRecord } from './outfit_plugin';
import { PlatformResource } from './platform_plugin';
import { PlanetComponent, PlanetDataComponent } from './planet_plugin';
import { PlayerStateComponent, PlayerStoreResource } from './player_state';
import { isFfaMegaRealmMode, RealmModeResource } from './realm';
import { markShipOutfitsHull, ShipComponent, ShipStatFloorComponent } from './ship_plugin';
import { Stat } from './stat';
import { SystemIdResource } from './system_id_resource';
import { TargetComponent } from './target_component';

export { ALIEN_GUARDIAN_GOVT, AlienGuardianCodec, AlienGuardianComponent };
export type { AlienGuardianState };

export interface AlienGuardianHullSpec {
    readonly id: string;
    readonly callsign: string;
}

/**
 * Authentic EV Nova deep-space Alien ship resources (Category: Nova-Alien Ships).
 * Outer-Kuiper boundary guardians (`5,100u`) are strictly deep-space void predators
 * (star-feeding Hyperioids `nova:171` belong near solar coronas, never frozen outer voids):
 * - `nova:168` Wraith Adult  — Wraith Graviton Beam (Adult), Wraith Cloak, inertialess
 * - `nova:176` Krypt Pod     — Shield-piercing Nanites, extreme regen
 * - `nova:169` Wraith Youth  — Wraith Graviton Beam (Youth), Wraith Cloak
 */
export const ALIEN_GUARDIAN_PRIMARY_HULLS: readonly AlienGuardianHullSpec[] = [
    { id: 'nova:168', callsign: 'Void Wraith' },
    { id: 'nova:176', callsign: 'Krypt Sentinel' },
    { id: 'nova:169', callsign: 'Wraith Stalker' },
] as const;

/**
 * Secondary biomechanical Polaris warships (Capacitor Pulse Lasers, Polaron Torpedoes,
 * Manta Bays) used only if a custom dataset omits the core Alien hulls above.
 */
export const ALIEN_GUARDIAN_POLARIS_HULLS: readonly AlienGuardianHullSpec[] = [
    { id: 'nova:164', callsign: "Nil'kemorya Raven" },
    { id: 'nova:162', callsign: 'Polaris Scarab' },
    { id: 'nova:158', callsign: 'Polaris Arachnid' },
] as const;

/** Headless / MockGameData fallback only when no retail alien or Polaris ships exist. */
const ALIEN_GUARDIAN_MOCK_FALLBACK_HULLS: readonly AlienGuardianHullSpec[] = [
    { id: 'nova:143', callsign: 'Void Leviathan' },
    { id: 'nova:153', callsign: 'Perimeter Archon' },
    { id: 'nova:141', callsign: 'Deep-Space Reaper' },
    { id: 'nova:128', callsign: 'Abyssal Sentinel' },
] as const;

interface MegaPlanetLayoutSnapshotEntry {
    readonly uuid: string;
    readonly id: string;
    readonly hasData: boolean;
    readonly name: string;
}

interface CachedSwarmAsteroidSpec {
    readonly id: string;
    readonly strength: number;
    readonly mass: number;
    readonly yieldCommodity?: string;
}

interface MegaSystemRuntimeState {
    laidOutPlanetIds: string;
    lastLayoutSnapshot: MegaPlanetLayoutSnapshotEntry[];
    lastCoronaNoticeByShip: Map<string, number>;
    lastPerimeterNoticeByShip: Map<string, number>;
    lastGuardianSpawnAt: number;
    allSafeSince?: number;
    guardianSeq: number;
    guardianPrewarmStarted: boolean;
    guardianPrewarmSettled: boolean;
    nextSlingshotSwarmAt?: number;
    cachedAsteroidSpecs?: CachedSwarmAsteroidSpec[];
    cachedCometSpecs?: CachedSwarmAsteroidSpec[];
    asteroidIdsLoading?: boolean;
}

const MegaSystemRuntimeResource =
    new Resource<MegaSystemRuntimeState>('MegaSystemRuntimeResource');

function createMegaRuntime(): MegaSystemRuntimeState {
    return {
        laidOutPlanetIds: '',
        lastLayoutSnapshot: [],
        lastCoronaNoticeByShip: new Map(),
        lastPerimeterNoticeByShip: new Map(),
        lastGuardianSpawnAt: -Infinity,
        allSafeSince: undefined,
        guardianSeq: 0,
        guardianPrewarmStarted: false,
        guardianPrewarmSettled: false,
        nextSlingshotSwarmAt: undefined,
        cachedAsteroidSpecs: undefined,
        cachedCometSpecs: undefined,
        asteroidIdsLoading: false,
    };
}

const MegaPlanetsQuery = new Query([
    UUID,
    PlanetComponent,
    MovementStateComponent,
    Optional(PlanetDataComponent),
] as const, 'MegaSystemPlanets');

const MegaShipsQuery = new Query([
    UUID,
    ShipComponent,
    MovementStateComponent,
    Optional(MultiplayerData),
    Optional(PlayerStateComponent),
    Optional(AlienGuardianComponent),
    Optional(DestructionStartedComponent),
    Optional(PlayerDeathComponent),
    Optional(DisabledComponent),
    Optional(ArmorComponent),
] as const, 'MegaSystemShips');

const MegaGuardiansQuery = new Query([
    UUID,
    AlienGuardianComponent,
    MovementStateComponent,
    TargetComponent,
    Optional(DestructionStartedComponent),
] as const, 'MegaSystemGuardians');

const MegaAsteroidsQuery = new Query([
    UUID,
    AsteroidComponent,
    MovementStateComponent,
] as const, 'MegaSystemAsteroids');

/**
 * Repositions all planets in the FFA Mega-System onto star-centered orbital
 * slots outside the solar corona (`>= 1,450u` from `(0, 0)`), keeping Earth
 * (`nova:128`) at slot 0 (`[1_450, 0]`), placing the 6 Sol dwarf planets at
 * their authentic Main Belt / Kuiper Rim coordinates, and stripping any
 * wormholes/hypergates so landing checks, Spaceport departures, bots, and radar
 * agree across server and client.
 */
export const MegaSystemPlanetLayoutSystem = new System({
    name: 'MegaSystemPlanetLayoutSystem',
    args: [
        SingletonComponent,
        MegaPlanetsQuery,
        Optional(RealmModeResource),
        MegaSystemRuntimeResource,
        Entities,
    ] as const,
    step(_singleton, planets, realmMode, runtime, entities) {
        if (!isFfaMegaRealmMode(realmMode) || planets.length === 0) {
            return;
        }
        // Fast zero-allocation cache check: planets are static once laid out and loaded.
        const prevSnap = runtime.lastLayoutSnapshot;
        if (prevSnap.length === planets.length) {
            let unchanged = true;
            for (let i = 0; i < planets.length; i++) {
                const row = planets[i]!;
                const prev = prevSnap[i]!;
                if (
                    row[0] !== prev.uuid
                    || row[1].id !== prev.id
                    || Boolean(row[3]) !== prev.hasData
                    || (row[1].name || row[3]?.name || '') !== prev.name
                ) {
                    unchanged = false;
                    break;
                }
            }
            if (unchanged) {
                return;
            }
        }
        // Strip any wormholes or hypergates that may exist in retail Sol.
        const activePlanets: typeof planets = [];
        for (let i = 0; i < planets.length; i++) {
            const row = planets[i]!;
            const [entUuid, planet, , planetData] = row;
            if (isWormholeOrHypergateStellar({
                flags: planet.flags ?? planetData?.flags,
                flags2: planet.flags2 ?? planetData?.flags2,
                inhabited: planet.inhabited ?? planetData?.inhabited,
                name: planet.name ?? planetData?.name,
            })) {
                entities.delete(entUuid);
                continue;
            }
            activePlanets.push(row);
        }
        if (activePlanets.length === 0) {
            runtime.lastLayoutSnapshot = [];
            return;
        }
        runtime.lastLayoutSnapshot = activePlanets.map(row => ({
            uuid: row[0],
            id: row[1].id,
            hasData: Boolean(row[3]),
            name: row[1].name || row[3]?.name || '',
        }));

        const regularPlanets = activePlanets.filter(row => !isMegaCustomPlanetId(row[1].id));
        const dwarfPlanets = activePlanets.filter(row => isMegaCustomPlanetId(row[1].id));

        // Sort regular planets deterministically (Earth `nova:128` first, then alphabetical).
        const orderedRegularIds = sortMegaSystemPlanetIds(regularPlanets.map(row => row[1].id));
        const rankById = new Map(orderedRegularIds.map((id, idx) => [id, idx]));
        const sortedRegular = [...regularPlanets].sort(
            (a, b) => (rankById.get(a[1].id) ?? 0) - (rankById.get(b[1].id) ?? 0),
        );
        const sortedDwarfs = [...dwarfPlanets].sort((a, b) => a[1].id.localeCompare(b[1].id));
        const allSorted = [...sortedRegular, ...sortedDwarfs];

        const sig = allSorted
            .map(row => `${row[0]}:${row[1].id}:${row[3] ? 1 : 0}:${row[1].name || row[3]?.name || ''}`)
            .join('|');
        if (runtime.laidOutPlanetIds === sig) {
            return;
        }
        runtime.laidOutPlanetIds = sig;
        const stellarDescriptors = allSorted.map(([, planet, , planetData]) => ({
            id: planet.id,
            flags: planet.flags ?? planetData?.flags,
            flags2: planet.flags2 ?? planetData?.flags2,
            canLand: planet.canLand ?? planetData?.canLand,
            inhabited: planet.inhabited ?? planetData?.inhabited,
            name: planet.name || planetData?.name,
        }));
        const roles = resolveMegaSystemStellarRoles(stellarDescriptors);
        const orbitPositions = resolveMegaSystemOrbitPositions(stellarDescriptors);
        for (let i = 0; i < allSorted.length; i++) {
            const [, planet, movement, planetData] = allSorted[i]!;
            const resolvedPos = orbitPositions.get(planet.id);
            if (!resolvedPos) continue;
            const [ox, oy] = resolvedPos;
            movement.position = new Position(ox, oy);
            const role = roles.get(planet.id);
            if (role) {
                planet.flags = role.flags;
                planet.canLand = role.canLand;
                planet.inhabited = role.inhabited;
            }
            if (planetData) {
                planetData.position = [ox, oy];
                if (role) {
                    planetData.flags = role.flags;
                    planetData.canLand = role.canLand;
                    planetData.inhabited = role.inhabited;
                    planetData.hasCommodityExchange = (role.flags & 0x0002) !== 0;
                    planetData.hasOutfitter = (role.flags & 0x0004) !== 0;
                    planetData.hasShipyard = (role.flags & 0x0008) !== 0;
                    planetData.hasBar = (role.flags & 0x0040) !== 0;
                }
            }
        }
    },
});

/**
 * Central solar gravity & periodic "Slingshot Asteroid Cluster" event system
 * for FFA Mega-System:
 * - Comets (`isComet`) and Slingshot Cluster rocks (`isSwarm`) experience true
 *   inverse-square solar gravity toward `(0, 0)` so their paths visibly bend
 *   and slingshot around the Sun.
 * - Living ships feel a subtle atmospheric solar gravity pull ONLY inside
 *   `850u` of `(0, 0)` (strictly `0` at `>= 850u`, so planets, docking, normal
 *   dogfights, and trained RL bots are completely unaffected).
 * - Every `~135s`, triggers a "Slingshot Asteroid Cluster" (1 icy comet + 6
 *   rich metallic/rare asteroids) curving past the Sun with a server alert.
 */
export const MegaSystemGravityAndSwarmSystem = new System({
    name: 'MegaSystemGravityAndSwarmSystem',
    args: [
        SingletonComponent,
        MegaAsteroidsQuery,
        MegaShipsQuery,
        TimeResource,
        PlatformResource,
        Optional(RealmModeResource),
        MegaSystemRuntimeResource,
        GameDataResource,
        EntityBudgetResource,
        Entities,
        Optional(ConquestMatchControllerResource),
    ] as const,
    step(
        _singleton,
        asteroids,
        ships,
        time,
        platform,
        realmMode,
        runtime,
        gameData,
        budget,
        entities,
        matchController,
    ) {
        if (platform !== 'node' || !isFfaMegaRealmMode(realmMode)) {
            return;
        }
        const dt = Math.min(0.1, Math.max(0.008, time.delta_s || 0.016));

        // 1) Curve comets & slingshot cluster rocks around the central star.
        for (let i = 0; i < asteroids.length; i++) {
            const [, ast, mov] = asteroids[i]!;
            if (!ast.isComet && !ast.isSwarm) {
                continue;
            }
            const [ax, ay] = computeSolarGravityAccelForBody(mov.position.x, mov.position.y);
            if (ax !== 0 || ay !== 0) {
                const vx = mov.velocity.x + ax * dt;
                const vy = mov.velocity.y + ay * dt;
                const maxSpeed = ast.isComet ? 240 : 200;
                const speed = Math.hypot(vx, vy);
                mov.velocity = speed > maxSpeed
                    ? new Vector((vx / speed) * maxSpeed, (vy / speed) * maxSpeed)
                    : new Vector(vx, vy);
            }
        }

        // 2) Subtle near-Sun gravity pull on living non-guardian ships ONLY inside 850u.
        const humanPlayers: Array<readonly [{ position: Position }, unknown]> = [];
        for (let i = 0; i < ships.length; i++) {
            const [shipUuid, , mov, mp, playerState, guardian, dying, playerDeath, , armor] = ships[i]!;
            if (dying || playerDeath || (armor && armor.current <= 0)) {
                continue;
            }
            const isHumanClientOwned = Boolean(playerState && mp && mp.owner !== 'server');
            if (isHumanClientOwned) {
                humanPlayers.push([mov, playerState]);
            }
            if (guardian) {
                continue;
            }
            const [ax, ay] = computeSolarGravityAccelForShip(mov.position.x, mov.position.y);
            if (ax !== 0 || ay !== 0) {
                const dvx = ax * dt;
                const dvy = ay * dt;
                if (mp && mp.owner !== 'server') {
                    const shipEnt = entities.get(shipUuid);
                    // Input-predicted human ships (server MovementDriverComponent)
                    // reconcile velocity directly via compact binary inputAcks,
                    // avoiding 60Hz ExternalImpulse JSON queue accumulation.
                    if (shipEnt && !shipEnt.components.has(MovementDriverComponent)) {
                        authorExternalImpulse(shipEnt, mov, mp.owner, time.time, dvx, dvy);
                    } else {
                        mov.velocity = new Vector(mov.velocity.x + dvx, mov.velocity.y + dvy);
                    }
                } else {
                    mov.velocity = new Vector(mov.velocity.x + dvx, mov.velocity.y + dvy);
                }
            }
        }

        // 3) Periodic "Slingshot Asteroid Cluster" event curving around the Sun.
        if (!runtime.cachedAsteroidSpecs && !runtime.asteroidIdsLoading) {
            runtime.asteroidIdsLoading = true;
            void gameData.ids.then(async ids => {
                const rawIds = ids.Asteroid ?? [];
                const asteroidTable = gameData.data.Asteroid;
                const rawSpecs = await Promise.all(rawIds.map(async id => {
                    try {
                        const data = asteroidTable ? await asteroidTable.get(id) : undefined;
                        if (data) {
                            return {
                                id,
                                prevalence: data.prevalence,
                                strength: data.strength,
                                mass: data.mass,
                                yieldCommodity: data.yield.commodity,
                            };
                        }
                    } catch {
                        // Fall back to default spec when missing in mock data.
                    }
                    return { id, prevalence: 1, strength: 100, mass: 100, yieldCommodity: undefined };
                }));
                const positiveSpecs = rawSpecs.filter(s => s.prevalence > 0);
                const specs = positiveSpecs.length > 0 ? positiveSpecs : rawSpecs;
                runtime.cachedAsteroidSpecs = specs;
                runtime.cachedCometSpecs = selectTopHalfCometTypes(specs);
            }).catch(() => {
                runtime.cachedAsteroidSpecs = [];
                runtime.cachedCometSpecs = [];
            });
        }
        if (runtime.nextSlingshotSwarmAt === undefined) {
            // Schedule the first slingshot cluster ~50s after server boot so players experience it naturally.
            runtime.nextSlingshotSwarmAt = time.time + 50_000;
            return;
        }
        if (time.time < runtime.nextSlingshotSwarmAt) {
            return;
        }
        const asteroidSpecs = runtime.cachedAsteroidSpecs;
        if (!asteroidSpecs || asteroidSpecs.length === 0) {
            runtime.nextSlingshotSwarmAt = time.time + 15_000;
            return;
        }
        const cometSpecs = runtime.cachedCometSpecs && runtime.cachedCometSpecs.length > 0
            ? runtime.cachedCometSpecs
            : asteroidSpecs;
        runtime.nextSlingshotSwarmAt = time.time + MEGA_SLINGSHOT_SWARM_INTERVAL_MS;

        // Avoid oversaturating the system if too many swarm rocks are already active.
        let activeSwarmCount = 0;
        for (let i = 0; i < asteroids.length; i++) {
            if (asteroids[i]![1].isSwarm) {
                activeSwarmCount++;
            }
        }
        if (activeSwarmCount >= MEGA_SLINGSHOT_SWARM_ROCK_COUNT) {
            return;
        }

        const cluster = megaSystemSlingshotSwarmSpawn(
            humanPlayers,
            MEGA_SLINGSHOT_SWARM_ROCK_COUNT,
        );
        let spawned = 0;
        for (let i = 0; i < cluster.length; i++) {
            const member = cluster[i]!;
            const spec = member.isComet
                ? cometSpecs[Math.floor(Math.random() * cometSpecs.length)]!
                : asteroidSpecs[i % asteroidSpecs.length]!;
            const cargoRoll = rollArenaAsteroidCargo({
                rawYieldCommodity: spec.yieldCommodity,
                isMega: true,
                isComet: member.isComet,
                isSwarm: !member.isComet,
                position: member.position,
            });
            const ent = makeAsteroid(
                spec.id,
                member.position,
                member.velocity,
                member.isComet,
                !member.isComet,
                cargoRoll,
            );
            if (!reserveEntity(budget, ent, 'asteroid')) {
                break;
            }
            ent.components.set(MultiplayerData, { owner: 'server' });
            entities.set(uuid(), ent);
            spawned++;
        }
        if (spawned > 0) {
            matchController?.setAlert(
                'SOL NAV-CONTROL: Perihelion comet & debris cluster rounding the corona — high metallic assay.',
                time.time,
            );
        }
    },
});

/**
 * Applies smooth proportional solar corona heat damage to any living ship
 * venturing inside `MEGA_STAR_CORONA_RADIUS` (`340u`) around the central star
 * `(0, 0)` in FFA Mega-System.
 */
export const MegaSystemStarHazardSystem = new System({
    name: 'MegaSystemStarHazardSystem',
    args: [
        SingletonComponent,
        MegaShipsQuery,
        TimeResource,
        PlatformResource,
        Optional(RealmModeResource),
        MegaSystemRuntimeResource,
        Entities,
        EmitNow,
    ] as const,
    step(_singleton, ships, time, platform, realmMode, runtime, entities, emitNow) {
        if (platform !== 'node' || !isFfaMegaRealmMode(realmMode)) {
            return;
        }
        const dt = Math.min(0.1, Math.max(0.008, time.delta_s || 0.016));
        const coronaSq = MEGA_STAR_CORONA_RADIUS * MEGA_STAR_CORONA_RADIUS;
        for (let i = 0; i < ships.length; i++) {
            const [shipUuid, , mov, mp, playerState, guardian, dying, playerDeath, , armor] = ships[i]!;
            if (guardian || dying || playerDeath || (armor && armor.current <= 0)) {
                continue;
            }
            const distSq = mov.position.x * mov.position.x + mov.position.y * mov.position.y;
            if (distSq > coronaSq) {
                continue;
            }
            const dist = Math.sqrt(distSq);
            // Intensity ramps smoothly from 0.35 at outer corona edge to 1.6 near the star core.
            const proximity = Math.max(
                0,
                Math.min(1, (MEGA_STAR_CORONA_RADIUS - dist) / Math.max(1, MEGA_STAR_CORONA_RADIUS - MEGA_STAR_RADIUS)),
            );
            const dps = MEGA_STAR_HEAT_DPS * (0.35 + proximity * 1.25);
            const dmg = Math.max(0.25, dps * dt);
            emitNow(DamagedEvent, {
                damage: {
                    shield: dmg,
                    armor: dmg * 0.85,
                    ionization: 0,
                    ionizationColor: 0,
                    passThroughShield: 0,
                    knockback: 0,
                },
                damager: 'solar-corona',
            }, [shipUuid]);

            if (playerState && mp && mp.owner !== 'server') {
                const lastNotice = runtime.lastCoronaNoticeByShip.get(shipUuid) ?? -Infinity;
                if (time.time - lastNotice >= 2_500) {
                    runtime.lastCoronaNoticeByShip.set(shipUuid, time.time);
                    entities.get(shipUuid)?.components.set(BoardingNoticeComponent, {
                        text: 'SOLAR CORONA HEAT — PULL AWAY FROM THE STAR!',
                    });
                }
            }
        }
        if (runtime.lastCoronaNoticeByShip.size > 0) {
            for (const [noticedUuid, noticedAt] of runtime.lastCoronaNoticeByShip) {
                if (!entities.has(noticedUuid) || time.time - noticedAt > 30_000) {
                    runtime.lastCoronaNoticeByShip.delete(noticedUuid);
                }
            }
        }
    },
});

function prewarmAlienGuardianAssets(
    gameData: import('novadatainterface/GameDataInterface').GameDataInterface,
    runtime: MegaSystemRuntimeState,
): void {
    if (runtime.guardianPrewarmStarted) {
        return;
    }
    runtime.guardianPrewarmStarted = true;
    const allSpecs = [
        ...ALIEN_GUARDIAN_PRIMARY_HULLS,
        ...ALIEN_GUARDIAN_POLARIS_HULLS,
    ];
    void Promise.all(allSpecs.map(async spec => {
        try {
            const ship = await gameData.data.Ship.get(spec.id);
            if (!ship) return;
            const outfitIds = Object.keys(ship.outfits ?? {});
            await Promise.all(outfitIds.map(async outfitId => {
                try {
                    const outfit = await gameData.data.Outfit.get(outfitId);
                    if (!outfit?.weapons) return;
                    await Promise.all(Object.keys(outfit.weapons).map(weaponId =>
                        gameData.data.Weapon.get(weaponId).catch(() => undefined),
                    ));
                } catch {
                    // Ignore missing optional outfit
                }
            }));
        } catch {
            // Hull absent in non-retail/mock datasets
        }
    })).finally(() => {
        runtime.guardianPrewarmSettled = true;
    });
}

export function selectAlienGuardianSpec(
    gameData: import('novadatainterface/GameDataInterface').GameDataInterface,
    seq: number,
    allowMockFallback: boolean,
): { spec: AlienGuardianHullSpec; ship: import('novadatainterface/ShipData').ShipData } | undefined {
    const pickFromPool = (pool: readonly AlienGuardianHullSpec[]) => {
        const available: Array<{ spec: AlienGuardianHullSpec; ship: import('novadatainterface/ShipData').ShipData }> = [];
        for (const spec of pool) {
            const ship = gameData.data.Ship.getCached?.(spec.id);
            if (ship) {
                available.push({ spec, ship });
            }
        }
        if (available.length === 0) {
            return undefined;
        }
        const armed = available.filter(entry => Object.keys(entry.ship.outfits ?? {}).length > 0);
        const candidates = armed.length > 0 ? armed : available;
        const idx = ((seq % candidates.length) + candidates.length) % candidates.length;
        return candidates[idx];
    };

    const primary = pickFromPool(ALIEN_GUARDIAN_PRIMARY_HULLS);
    if (primary) {
        return primary;
    }
    const polaris = pickFromPool(ALIEN_GUARDIAN_POLARIS_HULLS);
    if (polaris) {
        return polaris;
    }
    if (!allowMockFallback) {
        return undefined;
    }
    return pickFromPool(ALIEN_GUARDIAN_MOCK_FALLBACK_HULLS);
}

/**
 * Enforces the organic deep-space perimeter in FFA Mega-System:
 * - Crossing `MEGA_SAFE_RADIUS` (`4,600u`) warns pilots to turn back.
 * - Pushing past `MEGA_GUARDIAN_RADIUS` (`5,100u`) warps in terrifyingly strong
 *   (but genuinely killable!) Deep-Space Alien Boundary Guardians that pursue
 *   intruders back toward safe space and despawn once intruders return inside
 *   `MEGA_RETREAT_SAFE_RADIUS` (`4,300u`).
 */
export const MegaSystemBoundaryGuardianSystem = new System({
    name: 'MegaSystemBoundaryGuardianSystem',
    args: [
        SingletonComponent,
        MegaShipsQuery,
        MegaGuardiansQuery,
        TimeResource,
        PlatformResource,
        Optional(RealmModeResource),
        MegaSystemRuntimeResource,
        GameDataResource,
        EntityBudgetResource,
        Entities,
        Optional(ConquestMatchControllerResource),
    ] as const,
    step(
        _singleton,
        ships,
        guardians,
        time,
        platform,
        realmMode,
        runtime,
        gameData,
        budget,
        entities,
        matchController,
    ) {
        if (platform !== 'node' || !isFfaMegaRealmMode(realmMode)) {
            return;
        }

        // Pre-warm authentic EV Nova deep-space alien ships (Wraith Adult/Youth, Krypt Pod) and
        // their native weapons as soon as FFA Mega boots so the first perimeter breach
        // spawns real alien assets immediately instead of falling back.
        prewarmAlienGuardianAssets(gameData, runtime);

        const safeSq = MEGA_SAFE_RADIUS * MEGA_SAFE_RADIUS;
        const guardianTriggerSq = MEGA_GUARDIAN_RADIUS * MEGA_GUARDIAN_RADIUS;
        const guardianBorderBufferSq = (MEGA_SAFE_RADIUS + 140) * (MEGA_SAFE_RADIUS + 140);

        let farthestOutsideSafe: { uuid: string; x: number; y: number; dist: number } | undefined;
        let farthestIntruder: { uuid: string; x: number; y: number; dist: number } | undefined;
        const outsideSafeUuids = new Set<string>();

        for (let i = 0; i < ships.length; i++) {
            const [shipUuid, , mov, mp, playerState, guardian, dying, playerDeath, , armor] = ships[i]!;
            if (guardian || dying || playerDeath || (armor && armor.current <= 0)) {
                continue;
            }
            // Only human players trigger deep-space Alien Boundary Guardians.
            if (!playerState || !mp || mp.owner === 'server') {
                continue;
            }
            const distSq = mov.position.x * mov.position.x + mov.position.y * mov.position.y;
            if (distSq > safeSq) {
                const dist = Math.sqrt(distSq);
                outsideSafeUuids.add(shipUuid);
                if (!farthestOutsideSafe || dist > farthestOutsideSafe.dist) {
                    farthestOutsideSafe = { uuid: shipUuid, x: mov.position.x, y: mov.position.y, dist };
                }
                const lastWarn = runtime.lastPerimeterNoticeByShip.get(shipUuid) ?? -Infinity;
                if (time.time - lastWarn >= 3_500) {
                    runtime.lastPerimeterNoticeByShip.set(shipUuid, time.time);
                    entities.get(shipUuid)?.components.set(BoardingNoticeComponent, {
                        text: distSq >= guardianTriggerSq
                            ? 'WARNING: ALIEN BOUNDARY GUARDIANS DETECTED — RETURN TO SECTOR!'
                            : 'DEEP SPACE PERIMETER BREACHED — TURN BACK TOWARD THE STAR!',
                    });
                }
            }
            if (distSq >= guardianTriggerSq) {
                const dist = Math.sqrt(distSq);
                if (!farthestIntruder || dist > farthestIntruder.dist) {
                    farthestIntruder = { uuid: shipUuid, x: mov.position.x, y: mov.position.y, dist };
                }
            }
        }
        if (runtime.lastPerimeterNoticeByShip.size > 0) {
            for (const [noticedUuid, noticedAt] of runtime.lastPerimeterNoticeByShip) {
                if (!entities.has(noticedUuid) || time.time - noticedAt > 30_000) {
                    runtime.lastPerimeterNoticeByShip.delete(noticedUuid);
                }
            }
        }

        // Helper: steer a guardian outward away from the safe sector perimeter.
        const withdrawGuardianOutward = (mov: import('nova_ecs/plugins/movement_plugin').MovementState) => {
            const outAngle = Math.atan2(mov.position.x, -mov.position.y);
            mov.turnTo = new Angle(outAngle);
            mov.turnBack = false;
            mov.accelerating = 1;
            const dSq = mov.position.x * mov.position.x + mov.position.y * mov.position.y;
            // Hard safety clamp so momentum never carries an Alien Guardian inside the safe sector.
            if (dSq < safeSq && dSq > 1) {
                const d = Math.sqrt(dSq);
                const nx = mov.position.x / d;
                const ny = mov.position.y / d;
                mov.position = new Position(nx * (MEGA_SAFE_RADIUS + 40), ny * (MEGA_SAFE_RADIUS + 40));
                const radialVel = mov.velocity.x * nx + mov.velocity.y * ny;
                if (radialVel < 0) {
                    mov.velocity = new Vector(
                        mov.velocity.x - nx * radialVel * 1.4,
                        mov.velocity.y - ny * radialVel * 1.4,
                    );
                }
            }
        };

        // Immediately disengage and withdraw guardians once all humans are safely inside MEGA_SAFE_RADIUS.
        if (outsideSafeUuids.size === 0) {
            if (guardians.length > 0) {
                for (let i = 0; i < guardians.length; i++) {
                    const [, , mov, targetComp, dying] = guardians[i]!;
                    if (dying) continue;
                    targetComp.target = undefined;
                    withdrawGuardianOutward(mov);
                }
                if (runtime.allSafeSince === undefined) {
                    runtime.allSafeSince = time.time;
                } else if (time.time - runtime.allSafeSince >= 3_000) {
                    for (let i = 0; i < guardians.length; i++) {
                        entities.delete(guardians[i]![0]);
                    }
                    runtime.allSafeSince = undefined;
                }
            } else {
                runtime.allSafeSince = undefined;
            }
            return;
        }
        runtime.allSafeSince = undefined;

        // Guardians ONLY pursue targets still outside MEGA_SAFE_RADIUS and stay outside the perimeter themselves.
        const fallbackTargetUuid = farthestIntruder?.uuid ?? farthestOutsideSafe?.uuid;
        for (let i = 0; i < guardians.length; i++) {
            const [, , mov, targetComp, dying] = guardians[i]!;
            if (dying) continue;
            const gDistSq = mov.position.x * mov.position.x + mov.position.y * mov.position.y;
            if (gDistSq < guardianBorderBufferSq) {
                targetComp.target = undefined;
                withdrawGuardianOutward(mov);
                continue;
            }
            if (!targetComp.target || !outsideSafeUuids.has(targetComp.target)) {
                targetComp.target = fallbackTargetUuid;
            }
        }

        // Spawn a new Alien Boundary Guardian if an intruder is beyond MEGA_GUARDIAN_RADIUS.
        if (
            farthestIntruder
            && guardians.length < MEGA_MAX_ACTIVE_GUARDIANS
            && time.time - runtime.lastGuardianSpawnAt >= 3_500
        ) {
            const chosen = selectAlienGuardianSpec(
                gameData,
                runtime.guardianSeq,
                runtime.guardianPrewarmSettled,
            );
            if (!chosen) {
                return;
            }
            const { spec, ship: cachedShip } = chosen;
            const angle = Math.atan2(farthestIntruder.y, farthestIntruder.x);
            const spread = (guardians.length === 0 ? 0.14 : -0.14);
            const spawnDist = farthestIntruder.dist + 550;
            const spawnPos = new Position(
                Math.cos(angle + spread) * spawnDist,
                Math.sin(angle + spread) * spawnDist,
            );
            const facingInward = new Angle(Math.atan2(-spawnPos.x, spawnPos.y));
            const callsign = spec.callsign;
            runtime.guardianSeq++;

            const guardianEntity = makeNpc(cachedShip);
            // Strip generic NPC target-picker & wanderer so guardians ONLY target perimeter intruders.
            guardianEntity.components.delete(ChooseRandomTargetComponent);
            guardianEntity.components.delete(WanderComponent);
            if (!reserveEntity(budget, guardianEntity, 'ship')) {
                return;
            }
            guardianEntity.name = callsign;
            guardianEntity.components.set(MovementStateComponent, {
                position: spawnPos,
                rotation: facingInward,
                velocity: new Vector(0, 0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
            guardianEntity.components.set(MultiplayerData, { owner: 'server' });
            guardianEntity.components.set(GovtComponent, { id: ALIEN_GUARDIAN_GOVT });
            guardianEntity.components.set(TargetComponent, { target: farthestIntruder.uuid });
            guardianEntity.components.set(AlienGuardianComponent, {
                tier: 8,
                bountyCredits: MEGA_GUARDIAN_BOUNTY_CREDITS,
                callsign,
            });
            // Preserve the alien ship's authentic retail outfits & weapons (Wraith Graviton Beam,
            // Krypt Nanites, Polaris beams/torpedoes) immediately on spawn.
            markShipOutfitsHull(guardianEntity, cachedShip.id);
            guardianEntity.components.set(
                OutfitsStateComponent,
                outfitsStateFromRecord(cachedShip.outfits),
            );
            // Boss-tier durability — scary strong, yet genuinely killable by maxed whales or coordinated fire!
            const shieldMax = Math.max(1_800, (cachedShip.physics.shield ?? 0) * 1.4);
            const armorMax = Math.max(1_200, (cachedShip.physics.armor ?? 0) * 1.3);
            const shieldRecharge = Math.max(18, cachedShip.physics.shieldRecharge ?? 0);
            const armorRecharge = Math.max(4, cachedShip.physics.armorRecharge ?? 0);
            guardianEntity.components.set(ShipStatFloorComponent, {
                shield: shieldMax,
                armor: armorMax,
                shieldRecharge,
                armorRecharge,
            });
            guardianEntity.components.set(ShieldComponent, new Stat({
                current: shieldMax,
                max: shieldMax,
                recharge: shieldRecharge,
            }));
            guardianEntity.components.set(ArmorComponent, new Stat({
                current: armorMax,
                max: armorMax,
                recharge: armorRecharge,
            }));

            entities.set(uuid(), guardianEntity);
            runtime.lastGuardianSpawnAt = time.time;
            matchController?.setAlert(
                `DEEP-SPACE ALERT: ${callsign} warped in beyond the perimeter!`,
                time.time,
            );
        }
    },
});

/**
 * Rewards bold pilots who genuinely kill a Deep-Space Alien Boundary Guardian
 * with a huge credit bounty, 4 jackpot Exotic Matter salvage cores, and a
 * server-wide announcement.
 */
export const AlienGuardianDeathSystem = new System({
    name: 'AlienGuardianDeathSystem',
    events: [DeathEvent],
    args: [
        AlienGuardianComponent,
        MovementStateComponent,
        Optional(LastAttackerComponent),
        Entities,
        UUID,
        PlatformResource,
        TimeResource,
        EntityBudgetResource,
        Optional(ConquestMatchControllerResource),
        Optional(SystemIdResource),
        Optional(PlayerStoreResource),
    ] as const,
    step(
        guardian,
        movement,
        lastAttacker,
        entities,
        guardianUuid,
        platform,
        time,
        budget,
        matchController,
        systemId,
        playerStore,
    ) {
        if (platform !== 'node') {
            return;
        }
        // Spawn 4 jackpot Exotic Matter salvage cores.
        enforceOreEntityCap(entities, 4, undefined, budget);
        for (let i = 0; i < 4; i++) {
            const angle = (i / 4) * Math.PI * 2 + 0.4;
            const speed = 18 + i * 4;
            const pos = new Position(
                movement.position.x + Math.cos(angle) * 20,
                movement.position.y + Math.sin(angle) * 20,
            );
            const vel = new Vector(Math.cos(angle) * speed, Math.sin(angle) * speed);
            const ore = makeOre('nova:128', 'Exotic Matter', 4, pos, vel, time.time, 'jackpot');
            if (!reserveEntity(budget, ore, 'asteroid')) {
                break;
            }
            ore.components.set(MultiplayerData, { owner: 'server' });
            entities.set(uuid(), ore);
        }

        let killerName = 'An unknown pilot';
        const resolvedSystemId = systemId ?? MEGA_SYSTEM_ID;
        const attackerUuid = lastAttacker
            ? resolveFleetRootUuid(lastAttacker, entities)
            : undefined;
        if (attackerUuid && attackerUuid !== guardianUuid) {
            const killer = entities.get(attackerUuid);
            const killerState = killer?.components.get(PlayerStateComponent);
            const killerBot = killer?.components.get(ConquestBotComponent);
            const killerShipId = killer?.components.get(ShipComponent)?.id;
            const killerAuthority = killer?.components.get(CombatAuthorityComponent);
            if (killerState) {
                killerName = killerState.pilotName || 'Pilot';
                killerState.credits += guardian.bountyCredits;
                killerState.kills = (killerState.kills ?? 0) + 1;
                if (killerAuthority && !killerAuthority.retired) {
                    killerAuthority.state.credits = killerState.credits;
                    killerAuthority.state.kills = killerState.kills;
                    killerAuthority.commit();
                    killerAuthority.project(killer!);
                }
                const killerOwner = killer?.components.get(MultiplayerData)?.owner;
                const killerToken = killerOwner && killerOwner !== 'server'
                    ? playerStore?.getTokenForPeer(killerOwner)
                    : undefined;
                const killerPilotId = (killerToken && playerStore?.getPublicPilotId?.(killerToken))
                    || (killerOwner && killerOwner !== 'server' ? killerOwner : attackerUuid);
                const killerFaction: ConquestFaction = isConquestMode(killerState)
                    ? conquestFactionFromGovt(playerConquestFaction(killerState, killerShipId))
                    : 'federation';
                matchController?.recordKill({
                    killerId: killerPilotId,
                    killerName,
                    killerFaction,
                    killerTier: estimateHullCombatTier(killerShipId),
                    killerShipId,
                    systemId: resolvedSystemId,
                    isBot: false,
                    victimTier: guardian.tier,
                    bounty: guardian.bountyCredits,
                    now: time.time,
                });
                killer?.components.set(BoardingNoticeComponent, {
                    text: `ALIEN ENTITY DESTROYED! +${guardian.bountyCredits.toLocaleString()} cr — Exotic Matter salvage detected!`,
                });
            } else if (killerBot) {
                killerName = killerBot.callsign;
                killerBot.gatheredCredits += guardian.bountyCredits;
                matchController?.recordKill({
                    killerId: killerBot.botId ?? attackerUuid,
                    killerName,
                    killerFaction: conquestFactionFromGovt(killerBot.factionGovt),
                    killerTier: estimateHullCombatTier(killerShipId, killerBot.tier),
                    killerShipId: killerShipId ?? killerBot.shipId,
                    systemId: resolvedSystemId,
                    isBot: true,
                    victimTier: guardian.tier,
                    bounty: guardian.bountyCredits,
                    now: time.time,
                });
            } else if (matchController) {
                const dockedRosterBot = matchController.findRosterBotByEntityUuid(attackerUuid);
                if (dockedRosterBot && dockedRosterBot.alive) {
                    killerName = dockedRosterBot.callsign;
                    dockedRosterBot.gatheredCredits += guardian.bountyCredits;
                    if (dockedRosterBot.docked) {
                        dockedRosterBot.docked.botState.gatheredCredits += guardian.bountyCredits;
                    }
                    matchController.recordKill({
                        killerId: dockedRosterBot.botId,
                        killerName,
                        killerFaction: dockedRosterBot.faction,
                        killerTier: estimateHullCombatTier(dockedRosterBot.shipId, dockedRosterBot.tier),
                        killerShipId: dockedRosterBot.shipId,
                        systemId: resolvedSystemId,
                        isBot: true,
                        victimTier: guardian.tier,
                        bounty: guardian.bountyCredits,
                        now: time.time,
                    });
                }
            }
        }

        matchController?.setAlert(
            `[GUARDIAN SLAIN] ${killerName} destroyed ${guardian.callsign}! (+${guardian.bountyCredits.toLocaleString()} cr)`,
            time.time,
        );
    },
});

export const MegaSystemPlugin: Plugin = {
    name: 'MegaSystemPlugin',
    build(world) {
        const deltaMaker = world.resources.get(DeltaResource);
        deltaMaker?.addComponent(AlienGuardianComponent, {
            componentType: AlienGuardianCodec,
        });
        world.addComponent(AlienGuardianComponent);
        world.resources.set(MegaSystemRuntimeResource, createMegaRuntime());
        world.addSystem(MegaSystemPlanetLayoutSystem);
        world.addSystem(MegaSystemGravityAndSwarmSystem);
        world.addSystem(MegaSystemStarHazardSystem);
        world.addSystem(MegaSystemBoundaryGuardianSystem);
        world.addSystem(AlienGuardianDeathSystem);
    },
    remove(world) {
        world.removeSystem(MegaSystemPlanetLayoutSystem);
        world.removeSystem(MegaSystemGravityAndSwarmSystem);
        world.removeSystem(MegaSystemStarHazardSystem);
        world.removeSystem(MegaSystemBoundaryGuardianSystem);
        world.removeSystem(AlienGuardianDeathSystem);
        world.resources.delete(MegaSystemRuntimeResource);
    },
};

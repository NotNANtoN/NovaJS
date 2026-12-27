import 'jasmine';
import * as SAT from 'sat';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { MovementPlugin, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData, ReplicationMergeContext } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import {
    AsteroidPlugin,
    computeShipPickupRadius,
    makeOre,
    OreComponent,
} from './asteroid_plugin';
import { BoardingNoticeComponent } from './boarding_notice';
import { CloakStateComponent } from './cloaking_plugin';
import { CompositeHull, HitboxHullComponent } from './collisions_plugin';
import {
    applyCombatReceipt,
    bindCombatOwner,
    CombatAuthorityComponent,
    CombatLedger,
    copyCombatResources,
    mergeCombatPlayerState,
    noteServerHolds,
    takePlayerStateEcho,
} from './combat_resources';
import {
    CONQUEST_COMMODITY_CATALOG,
    CONQUEST_STATION_BONUS_PERCENT,
    conquestCargoRarity,
    conquestCargoUnitPrice,
    conquestCommodityInfo,
    evaluateConquestLandingAutoSell,
    formatConquestAutoSellReceipt,
    isPlanetHarvestable,
    isSpaceStationStellar,
    isStellarInhabited,
    planetaryHarvestYieldForPlanet,
    rollConquestAsteroidCommodity,
} from './conquest_cargo';
import { resolveMegaSystemStellarRoles } from './mega_system_layout';
import {
    CONQUEST_AURORA_PLANET,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_ORE_SCATTER_DELAY_MS,
    CONQUEST_SOL_PLANET,
    CONQUEST_SOL_SYSTEM,
    ConquestBotComponent,
    FEDERATION_GOVT,
} from './conquest_config';
import { generateConquestWarContracts } from './conquest_contracts';
import { ConquestMatchController } from './conquest_match';
import { ConquestModePlugin } from './conquest_mode';
import { ControlAction } from './controls';
import { ControlStateEvent } from './control_state_event';
import { DEFAULT_CONTROL_SETTINGS } from './controls_plugin';
import { AppliedDamageEvent } from './damage_events';
import { DeathEvent, PlayerDeathComponent } from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { EntityBudgetPlugin } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent } from './health_plugin';
import { JettisonPlugin, JettisonRequestComponent } from './jettison_plugin';
import { JumpStateComponent } from './jump_plugin';
import { PlanetComponent } from './planet_plugin';
import {
    findHarvestablePlanet,
    findSpaceStationInHarvestRange,
    HARVEST_BASE_INTERVAL_MS,
    HARVEST_MAX_SPEED,
    HarvestBeamStateComponent,
    harvestIntervalMs,
    HarvestRequestComponent,
    PlanetaryHarvestPlugin,
} from './planetary_harvest_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import {
    allocateCargo,
    createInitialPlayerState,
    PlayerStateComponent,
    PlayerStorePort,
} from './player_state';
import { ServerReconciliationResource, ServerReconciliationStore } from './server_reconciliation';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import { Stat } from './stat';
import { SystemIdResource } from './system_id_resource';
import controlsJson from '../../settings/controls.json';
import vellosDartLicenseJson from '../../objects/Outfit/conquest%3Avellos_dart_license.json';
import vellosArrowLicenseJson from '../../objects/Outfit/conquest%3Avellos_arrow_license.json';
import vellosJavelinLicenseJson from '../../objects/Outfit/conquest%3Avellos_javelin_license.json';

function makeRectHull(width: number, height: number): CompositeHull {
    const hw = width / 2;
    const hh = height / 2;
    const poly = new SAT.Polygon(new SAT.Vector(), [
        new SAT.Vector(-hw, -hh),
        new SAT.Vector(hw, -hh),
        new SAT.Vector(hw, hh),
        new SAT.Vector(-hw, hh),
    ]);
    return new CompositeHull([poly]);
}

function makeShipEntity(
    position: Position,
    options: {
        owner?: string;
        cargoCapacity?: number;
        credits?: number;
        gameMode?: 'story' | 'conquest';
        velocity?: Vector;
        hull?: CompositeHull;
        shipMass?: number;
        shipId?: string;
    } = {},
): Entity {
    const state = createInitialPlayerState();
    state.gameMode = options.gameMode ?? 'conquest';
    state.cargoCapacity = options.cargoCapacity ?? 10;
    state.credits = options.credits ?? 10_000;
    state.shipId = options.shipId ?? 'nova:128';
    const entity = new Entity('player')
        .addComponent(PlayerStateComponent, state)
        .addComponent(ShipComponent, { id: state.shipId })
        .addComponent(MultiplayerData, { owner: options.owner ?? 'peer-1' })
        .addComponent(MovementStateComponent, {
            position,
            velocity: options.velocity ?? new Vector(0, 0),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
    if (options.hull) {
        entity.components.set(HitboxHullComponent, options.hull);
    }
    if (options.shipMass !== undefined) {
        const shipData = {
            ...getDefaultShipData(),
            id: state.shipId,
            physics: { ...getDefaultShipData().physics, mass: options.shipMass },
        };
        entity.components.set(ShipDataComponent, shipData);
    }
    return entity;
}

describe('PR #19 — Conquest Physical Cargo, Hull-Contact Pickup, Planetary Harvesting & Auto-Sell', () => {
    describe('Tiered commodity table & Frontier drop weights', () => {
        it('maps canonical & retail EV Nova commodities onto the tiered rarity & pricing ladder', () => {
            expect(CONQUEST_COMMODITY_CATALOG.length).toBe(11);
            expect(conquestCargoUnitPrice('Water Ice')).toBe(700);
            expect(conquestCargoRarity('Water Ice')).toBe('common');
            expect(conquestCargoUnitPrice('Silicates')).toBe(900);
            expect(conquestCargoRarity('Silicates')).toBe('common');

            expect(conquestCargoUnitPrice('Refined Metal')).toBe(1_900);
            expect(conquestCargoRarity('Refined Metal')).toBe('industrial');
            expect(conquestCargoUnitPrice('Fuel Isotopes')).toBe(2_200);
            expect(conquestCargoUnitPrice('Industrial Alloys')).toBe(2_400);

            expect(conquestCargoUnitPrice('Helium-3 Isotope')).toBe(4_800);
            expect(conquestCargoRarity('Helium-3 Isotope')).toBe('rare');
            expect(conquestCargoUnitPrice('Platinum-Group Metals')).toBe(5_600);
            expect(conquestCargoUnitPrice('Metallic Hydrogen')).toBe(6_600);
            // Legacy aliases remain cleanly mapped onto the Hard-SF ladder
            expect(conquestCargoUnitPrice('Rare Crystals')).toBe(4_800);
            expect(conquestCargoRarity('Rare Crystals')).toBe('rare');
            expect(conquestCargoUnitPrice('Exotic Minerals')).toBe(5_600);
            expect(conquestCargoUnitPrice('Quantum Dust')).toBe(12_000);

            expect(conquestCargoUnitPrice('Salvage Core')).toBe(8_500);
            expect(conquestCargoRarity('Salvage Core')).toBe('jackpot');
            expect(conquestCargoUnitPrice('Superconducting Lattice')).toBe(9_500);
            expect(conquestCargoUnitPrice('Exotic Matter')).toBe(12_000);
            expect(conquestCargoRarity('Exotic Matter')).toBe('jackpot');
            expect(conquestCargoUnitPrice('Relic Alloys')).toBe(12_000);
            expect(conquestCargoRarity('Relic Alloys')).toBe('jackpot');

            // Retail EV Nova mappings
            expect(conquestCommodityInfo('Water').name).toBe('Water Ice');
            expect(conquestCommodityInfo('Ice').rarity).toBe('common');
            expect(conquestCommodityInfo('Metal').name).toBe('Refined Metal');
            expect(conquestCommodityInfo('Gold').rarity).toBe('rare');
            expect(conquestCommodityInfo('Opals').rarity).toBe('rare');
            expect(conquestCommodityInfo('Crystals').name).toBe('Helium-3 Isotope');
        });

        it('gives Frontier higher spawn weights for rare/jackpot drops than home systems', () => {
            const sampleSize = 500;
            let solHighTier = 0;
            let frontierHighTier = 0;
            for (let i = 0; i < sampleSize; i++) {
                const u = i / sampleSize;
                const solDrop = rollConquestAsteroidCommodity('Metal', CONQUEST_SOL_SYSTEM, () => u);
                const frontierDrop = rollConquestAsteroidCommodity('Metal', CONQUEST_FRONTIER_SYSTEM, () => u);
                if (solDrop.rarity === 'rare' || solDrop.rarity === 'jackpot') solHighTier++;
                if (frontierDrop.rarity === 'rare' || frontierDrop.rarity === 'jackpot') frontierHighTier++;
            }
            expect(frontierHighTier).toBeGreaterThan(solHighTier * 2);
            expect(frontierHighTier / sampleSize).toBeGreaterThan(0.4);
            expect(solHighTier / sampleSize).toBeLessThan(0.2);
        });
    });

    describe('Unified physical cargo pickup & full-hold handling', () => {
        it('loads scooped ore into physical cargo holds without granting instant credits and leaves excess floating when full', () => {
            const world = new World();
            world.resources.set(GameDataResource, new MockGameData());
            world.resources.set(PlatformResource, 'node');
            world.addPlugin(TimePlugin);
            world.addPlugin(EntityBudgetPlugin);
            world.addPlugin(DeltaPlugin);
            world.addPlugin(MovementPlugin);
            world.addPlugin(AsteroidPlugin);

            const time = world.resources.get(TimeResource)!;
            time.time = 5_000;

            const player = makeShipEntity(new Position(0, 0), {
                cargoCapacity: 5,
                credits: 10_000,
                hull: makeRectHull(32, 32),
            });
            world.entities.set('player', player);

            // 7t chunk on contact: 5t fits into hold, 2t remains floating!
            const ore = makeOre('nova:140', 'Rare Crystals', 7, new Position(10, 0));
            ore.components.set(MultiplayerData, { owner: 'server' });
            world.entities.set('ore-1', ore);

            world.step();

            const state = player.components.get(PlayerStateComponent)!;
            expect(state.credits).toBe(10_000);
            expect(state.holds).toEqual([
                { commodity: 'Rare Crystals', tons: 5, isMissionCargo: false },
            ]);
            expect(world.entities.has('ore-1')).toBeTrue();
            expect(ore.components.get(OreComponent)!.tons).toBe(2);
            expect(player.components.get(BoardingNoticeComponent)?.text).toContain('Cargo hold full');

            // Stepping again while full leaves remaining 2t floating and keeps credits unchanged
            time.time = 8_000;
            player.components.delete(BoardingNoticeComponent);
            world.step();
            expect(world.entities.has('ore-1')).toBeTrue();
            expect(ore.components.get(OreComponent)!.tons).toBe(2);
            expect(player.components.get(BoardingNoticeComponent)?.text)
                .toBe('Cargo hold full — land at a planet to sell');
        });
    });

    describe('Hull-contact pickup radius & tractor damping', () => {
        it('scales pickup radius to actual hull size (Shuttle < 28u, Carrier > 55u) and prevents premature Shuttle pickup at 55u', () => {
            const shuttle = makeShipEntity(new Position(0, 0), {
                hull: makeRectHull(32, 32), // half = 16 -> pickup = 22
            });
            const carrier = makeShipEntity(new Position(0, 0), {
                hull: makeRectHull(136, 140), // half = 69 -> pickup = 75
            });

            const shuttleRadius = computeShipPickupRadius(shuttle);
            const carrierRadius = computeShipPickupRadius(carrier);
            expect(shuttleRadius).toBeLessThan(28);
            expect(shuttleRadius).toBeGreaterThanOrEqual(14);
            expect(carrierRadius).toBeGreaterThan(55);
            expect(carrierRadius).toBeLessThanOrEqual(80);

            const world = new World();
            world.resources.set(GameDataResource, new MockGameData());
            world.resources.set(PlatformResource, 'node');
            world.addPlugin(TimePlugin);
            world.addPlugin(EntityBudgetPlugin);
            world.addPlugin(DeltaPlugin);
            world.addPlugin(MovementPlugin);
            world.addPlugin(AsteroidPlugin);

            world.entities.set('shuttle', shuttle);
            // Place ore at 55u from Shuttle center (well outside Shuttle hull, inside old 60u constant!)
            const ore = makeOre('nova:140', 'Refined Metal', 2, new Position(55, 0), new Vector(0, 0));
            ore.components.set(MultiplayerData, { owner: 'server' });
            world.entities.set('ore-mid', ore);

            world.step();
            // Shuttle must NOT prematurely scoop at 55u — instead tractor pulls it smoothly inward
            expect(world.entities.has('ore-mid')).toBeTrue();
            expect(shuttle.components.get(PlayerStateComponent)!.holds.length).toBe(0);
            expect(ore.components.get(MovementStateComponent)!.velocity.x).toBeLessThan(0);

            // Carrier at origin WOULD scoop an ore chunk at 70u right at its hull edge
            world.entities.delete('shuttle');
            world.entities.delete('ore-mid');
            world.entities.set('carrier', carrier);
            const oreNearCarrier = makeOre('nova:140', 'Salvage Core', 2, new Position(70, 0), new Vector(0, 0));
            oreNearCarrier.components.set(MultiplayerData, { owner: 'server' });
            world.entities.set('ore-carrier', oreNearCarrier);

            world.step();
            expect(world.entities.has('ore-carrier')).toBeFalse();
            expect(carrier.components.get(PlayerStateComponent)!.holds).toEqual([
                { commodity: 'Salvage Core', tons: 2, isMissionCargo: false },
            ]);
        });

        it('damps tangential velocity in the magnetic tractor so ore snaps cleanly into a Shuttle hull without orbiting', () => {
            const world = new World();
            world.resources.set(GameDataResource, new MockGameData());
            world.resources.set(PlatformResource, 'node');
            world.addPlugin(TimePlugin);
            world.addPlugin(EntityBudgetPlugin);
            world.addPlugin(DeltaPlugin);
            world.addPlugin(MovementPlugin);
            world.addPlugin(AsteroidPlugin);

            const time = world.resources.get(TimeResource)!;
            time.fixedDelta_ms = 16;

            const shuttle = makeShipEntity(new Position(0, 0), {
                hull: makeRectHull(32, 32),
            });
            world.entities.set('shuttle', shuttle);

            // Ore enters tractor with strong sideways (tangential) drift
            const ore = makeOre('nova:140', 'Water Ice', 1, new Position(65, 0), new Vector(0, 95));
            ore.components.set(MultiplayerData, { owner: 'server' });
            world.entities.set('ore-orbit', ore);

            for (let tick = 0; tick < 90 && world.entities.has('ore-orbit'); tick++) {
                time.time += 16;
                world.step();
            }

            expect(world.entities.has('ore-orbit')).toBeFalse();
            expect(shuttle.components.get(PlayerStateComponent)!.holds).toEqual([
                { commodity: 'Water Ice', tons: 1, isMissionCargo: false },
            ]);
        });
    });

    describe('Cargo Piñata Spill on Death', () => {
        it('spills ~60% of a dying Conquest player’s non-mission cargo holds in addition to Salvage Cores while preserving mission cargo', () => {
            const world = new World();
            const gameData = new MockGameData();
            world.resources.set(GameDataResource, gameData);
            world.resources.set(PlatformResource, 'node');
            world.resources.set(SystemIdResource, CONQUEST_FRONTIER_SYSTEM);
            world.addPlugin(TimePlugin);
            world.addPlugin(EntityBudgetPlugin);
            world.addPlugin(DeltaPlugin);
            world.addPlugin(MovementPlugin);
            world.addPlugin(AsteroidPlugin);
            world.addPlugin(ConquestModePlugin);

            const victim = makeShipEntity(new Position(100, 100), {
                cargoCapacity: 30,
                owner: 'victim-peer',
            });
            const vState = victim.components.get(PlayerStateComponent)!;
            allocateCargo(vState, { commodity: 'Quantum Dust', tons: 10, isMissionCargo: false });
            allocateCargo(vState, { commodity: 'mission:1', tons: 4, isMissionCargo: true });
            world.entities.set('victim', victim);

            world.emit(DeathEvent, world.resources.get(TimeResource)!, ['victim']);
            world.step();

            const spawnedOres = [...world.entities.values()]
                .map(e => e.components.get(OreComponent))
                .filter((o): o is NonNullable<typeof o> => Boolean(o));

            const salvageCores = spawnedOres.filter(o => o.commodity === 'Salvage Core');
            const spilledQuantum = spawnedOres.filter(o => o.commodity === 'Quantum Dust');
            const spilledTons = spilledQuantum.reduce((sum, o) => sum + o.tons, 0);

            expect(salvageCores.length).toBeGreaterThan(0);
            expect(salvageCores[0]!.rarity).toBe('jackpot');
            expect(spilledTons).toBe(6); // 60% of 10t
            expect(spilledQuantum[0]!.rarity).toBe('jackpot');

            // Victim keeps remaining 4t Quantum Dust and untouched 4t mission cargo
            expect(vState.holds).toEqual([
                { commodity: 'Quantum Dust', tons: 4, isMissionCargo: false },
                { commodity: 'mission:1', tons: 4, isMissionCargo: true },
            ]);
        });

        it('spills ~60% of a Conquest mining bot’s carriedCargo on death', () => {
            const world = new World();
            world.resources.set(GameDataResource, new MockGameData());
            world.resources.set(PlatformResource, 'node');
            world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
            world.addPlugin(TimePlugin);
            world.addPlugin(EntityBudgetPlugin);
            world.addPlugin(DeltaPlugin);
            world.addPlugin(MovementPlugin);
            world.addPlugin(AsteroidPlugin);
            world.addPlugin(ConquestModePlugin);

            const observer = makeShipEntity(new Position(0, 0), { owner: 'obs-1' });
            world.entities.set('observer', observer);

            const bot = new Entity('bot-miner')
                .addComponent(ShipComponent, { id: 'nova:128' })
                .addComponent(MovementStateComponent, {
                    position: new Position(50, 50),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                })
                .addComponent(ConquestBotComponent, {
                    callsign: 'Capt. Vance',
                    mode: 'gather',
                    factionGovt: FEDERATION_GOVT,
                    homeSystem: CONQUEST_SOL_SYSTEM,
                    tier: 0,
                    gatheredCredits: 5_000,
                    lastModeSwitchAt: 0,
                    upgradePending: false,
                    carriedCargo: [{ commodity: 'Exotic Minerals', tons: 5 }],
                });
            world.entities.set('bot-miner', bot);

            world.emit(DeathEvent, world.resources.get(TimeResource)!, ['bot-miner']);
            world.step();

            const spilledExotic = [...world.entities.values()]
                .map(e => e.components.get(OreComponent))
                .filter((o): o is NonNullable<typeof o> => Boolean(o && o.commodity === 'Exotic Minerals'))
                .reduce((sum, o) => sum + o.tons, 0);
            expect(spilledExotic).toBe(3); // round(5 * 0.6) = 3t
        });
    });

    describe('Server-authoritative PlayerState.holds reconciliation', () => {
        it('prevents an in-flight stale client PlayerState delta from rolling back server-added cargo holds', async () => {
            const gameData = new MockGameData();
            gameData.data.Ship.map.set('nova:128', {
                ...getDefaultShipData(),
                id: 'nova:128',
                fuelCapacity: 300,
                cargoCapacity: 10,
            });
            const savedHolds: unknown[] = [];
            const store = {
                get: async () => ({ ...createInitialPlayerState(), gameMode: 'conquest' as const }),
                saveCombatResources: (_token: string, _balance: unknown, _credits?: number, holds?: unknown) => {
                    if (holds !== undefined) savedHolds.push(holds);
                },
            } as unknown as PlayerStorePort;

            const ledger = new CombatLedger(store, gameData);
            const authority = await ledger.get('pilot-1');
            const entity = makeShipEntity(new Position(0, 0), { owner: 'peer-1' });
            entity.components.set(CombatAuthorityComponent, authority);
            authority.project(entity);
            bindCombatOwner('peer-1', authority);

            const staleRevision = authority.balance.revision;
            const staleClientState = {
                ...entity.components.get(PlayerStateComponent)!,
                holds: [],
                combatResources: copyCombatResources(authority.balance),
            };
            staleClientState.combatResources.revision = staleRevision;

            // Server scoops 3t Rare Crystals into holds and commits authoritative holds
            const serverState = entity.components.get(PlayerStateComponent)!;
            allocateCargo(serverState, { commodity: 'Rare Crystals', tons: 3, isMissionCargo: false });
            noteServerHolds('peer-1', serverState.holds, ledger.reconciliation, authority);
            authority.project(entity);

            expect(savedHolds.length).toBeGreaterThan(0);

            // Now the stale client delta (with holds: [] and old revision) arrives at the server!
            const ownerContext: ReplicationMergeContext = {
                source: 'peer-1',
                owner: 'peer-1',
                localUuid: 'server',
                localIsAdmin: true,
                peerIsAdmin: false,
                localEntity: entity,
            };
            const merged = mergeCombatPlayerState(serverState, staleClientState, ownerContext);
            expect(merged.holds).toEqual([
                { commodity: 'Rare Crystals', tons: 3, isMissionCargo: false },
            ]);
            // Server flags an echo back to the client so it receives the authoritative holds
            expect(takePlayerStateEcho('peer-1', ledger.reconciliation, authority)).toBeTrue();
        });
    });

    describe('Orbital Planetary Harvesting (G key + originPlanetId)', () => {
        it('binds KeyG to harvest in controls.json and DEFAULT_CONTROL_SETTINGS', () => {
            expect((controlsJson as Record<string, unknown>).harvest).toBe('KeyG');
            expect(DEFAULT_CONTROL_SETTINGS.harvest).toBe('KeyG');
        });

        it('coalesces cargo holds by (commodity, isMissionCargo, originPlanetId) while preserving legacy saves', () => {
            const state = createInitialPlayerState();
            state.cargoCapacity = 20;

            allocateCargo(state, { commodity: 'Water Ice', tons: 2, isMissionCargo: false });
            allocateCargo(state, { commodity: 'Water Ice', tons: 3, isMissionCargo: false });
            allocateCargo(state, {
                commodity: 'Water Ice',
                tons: 4,
                isMissionCargo: false,
                originPlanetId: CONQUEST_SOL_PLANET,
            });
            allocateCargo(state, {
                commodity: 'Water Ice',
                tons: 2,
                isMissionCargo: false,
                originPlanetId: CONQUEST_SOL_PLANET,
            });

            expect(state.holds).toEqual([
                { commodity: 'Water Ice', tons: 5, isMissionCargo: false },
                {
                    commodity: 'Water Ice',
                    tons: 6,
                    isMissionCargo: false,
                    originPlanetId: CONQUEST_SOL_PLANET,
                },
            ]);
        });

        it('deterministically assigns specialty commodities by planet/system and scales extraction speed with upgrades', () => {
            expect(planetaryHarvestYieldForPlanet(CONQUEST_SOL_PLANET, CONQUEST_SOL_SYSTEM, 'Earth').name)
                .toBe('Water Ice');
            expect(planetaryHarvestYieldForPlanet(CONQUEST_AURORA_PLANET, CONQUEST_AURORA_SYSTEM, 'Aurora').name)
                .toBe('Industrial Alloys');
            expect(planetaryHarvestYieldForPlanet('nova:901', CONQUEST_FRONTIER_SYSTEM).rarity)
                .toBe('rare');

            const base = harvestIntervalMs(new Map());
            const withTractor = harvestIntervalMs(new Map([['conquest:mining_tractor', { count: 1 }]]));
            const withBoth = harvestIntervalMs(new Map([
                ['conquest:mining_tractor', { count: 1 }],
                ['conquest:seismic_drill', { count: 1 }],
            ]));
            expect(base).toBe(HARVEST_BASE_INTERVAL_MS);
            expect(withTractor).toBeLessThan(base);
            expect(withBoth).toBeLessThan(withTractor);
        });

        it('toggles harvest via KeyG, loads originPlanetId-tagged cargo on server, stops on speed/range/damage/full hold', () => {
            // 1. Browser input toggle
            const browserWorld = new World('browser-harvest');
            browserWorld.resources.set(GameDataResource, new MockGameData());
            browserWorld.resources.set(PlatformResource, 'browser');
            browserWorld.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
            browserWorld.addPlugin(TimePlugin);
            browserWorld.addPlugin(DeltaPlugin);
            browserWorld.addPlugin(MovementPlugin);
            browserWorld.addPlugin(PlanetaryHarvestPlugin);

            const earth = new Entity('planet-earth')
                .addComponent(PlanetComponent, { id: CONQUEST_SOL_PLANET, name: 'Luna', canLand: true, inhabited: false, flags: 0x0021 })
                .addComponent(MovementStateComponent, {
                    position: new Position(0, 0),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                });
            browserWorld.entities.set('planet-earth', earth);

            const clientShip = makeShipEntity(new Position(140, 0), { cargoCapacity: 3 });
            clientShip.components.set(PlayerShipSelector, undefined);
            browserWorld.entities.set('player', clientShip);

            const controls = new Map<ControlAction, false | 'start' | 'repeat'>([['harvest', 'start']]);
            browserWorld.emit(ControlStateEvent, controls);
            browserWorld.step();

            expect(clientShip.components.get(HarvestRequestComponent)?.active).toBeTrue();
            expect(clientShip.components.get(HarvestRequestComponent)?.planetId).toBe(CONQUEST_SOL_PLANET);

            // While beam is active, pressing G toggles off
            clientShip.components.set(HarvestBeamStateComponent, {
                active: true,
                planetId: CONQUEST_SOL_PLANET,
                planetUuid: 'planet-earth',
                commodity: 'Water Ice',
                rarity: 'common' as const,
                progress: 0.5,
            });
            browserWorld.emit(ControlStateEvent, controls);
            browserWorld.step();
            expect(clientShip.components.get(HarvestRequestComponent)?.active).toBeFalse();

            // After a server-side halt (beam cleared while old request.active lingers),
            // a single G press immediately starts a fresh harvest without double-tapping!
            clientShip.components.delete(HarvestBeamStateComponent);
            clientShip.components.set(HarvestRequestComponent, {
                active: true,
                planetId: CONQUEST_SOL_PLANET,
                sequence: 5,
            });
            browserWorld.emit(ControlStateEvent, controls);
            browserWorld.step();
            expect(clientShip.components.get(HarvestRequestComponent)?.active).toBeTrue();
            expect(clientShip.components.get(HarvestRequestComponent)?.sequence).toBe(6);

            // 2. Server extraction + full-hold stop
            const serverWorld = new World('server-harvest');
            serverWorld.resources.set(GameDataResource, new MockGameData());
            serverWorld.resources.set(PlatformResource, 'node');
            serverWorld.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
            serverWorld.resources.set(ServerReconciliationResource, new ServerReconciliationStore());
            serverWorld.addPlugin(TimePlugin);
            serverWorld.addPlugin(DeltaPlugin);
            serverWorld.addPlugin(MovementPlugin);
            serverWorld.addPlugin(PlanetaryHarvestPlugin);

            const time = serverWorld.resources.get(TimeResource)!;
            time.fixedDelta_ms = 100;

            serverWorld.entities.set('planet-earth', new Entity('planet-earth')
                .addComponent(PlanetComponent, { id: CONQUEST_SOL_PLANET, name: 'Luna', canLand: true, inhabited: false, flags: 0x0021 })
                .addComponent(MovementStateComponent, {
                    position: new Position(0, 0),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                }));

            const serverShip = makeShipEntity(new Position(140, 0), { cargoCapacity: 2 });
            serverShip.components.set(HarvestRequestComponent, {
                active: true,
                planetId: CONQUEST_SOL_PLANET,
                sequence: 1,
            });
            serverWorld.entities.set('player', serverShip);

            // Step HARVEST_BASE_INTERVAL_MS (1200ms) -> 1 ton extracted, beam active, tagged with originPlanetId & originSystemId
            const stepsPerTon = Math.ceil(HARVEST_BASE_INTERVAL_MS / 100);
            for (let i = 0; i < stepsPerTon; i++) {
                time.time += 100;
                serverWorld.step();
            }
            const state = serverShip.components.get(PlayerStateComponent)!;
            expect(state.holds).toEqual([
                {
                    commodity: 'Water Ice',
                    tons: 1,
                    isMissionCargo: false,
                    originPlanetId: CONQUEST_SOL_PLANET,
                    originSystemId: CONQUEST_SOL_SYSTEM,
                },
            ]);
            expect(serverShip.components.get(HarvestBeamStateComponent)?.active).toBeTrue();

            // Step another HARVEST_BASE_INTERVAL_MS -> 2nd ton fills hold -> stops cleanly with full-hold notice!
            for (let i = 0; i < stepsPerTon; i++) {
                time.time += 100;
                serverWorld.step();
            }
            expect(state.holds[0]!.tons).toBe(2);
            expect(serverShip.components.has(HarvestBeamStateComponent)).toBeFalse();
            expect(serverShip.components.get(BoardingNoticeComponent)?.text)
                .toBe('Cargo hold full — land at a planet to sell');

            // 3. Speed & enemy-fire interruption checks
            state.cargoCapacity = 10;
            serverShip.components.set(HarvestRequestComponent, {
                active: true,
                planetId: CONQUEST_SOL_PLANET,
                sequence: 2,
            });
            serverWorld.step();
            expect(serverShip.components.get(HarvestBeamStateComponent)?.active).toBeTrue();

            // Heavy hit interrupts extraction
            serverWorld.emit(AppliedDamageEvent, { shield: 20, armor: 0, damager: 'enemy-1' }, ['player']);
            serverWorld.step();
            expect(serverShip.components.has(HarvestBeamStateComponent)).toBeFalse();
            expect(serverShip.components.get(BoardingNoticeComponent)?.text).toContain('interrupted');

            // Accelerating above HARVEST_MAX_SPEED refuses extraction
            serverShip.components.get(MovementStateComponent)!.velocity = new Vector(HARVEST_MAX_SPEED + 25, 0);
            serverShip.components.set(HarvestRequestComponent, {
                active: true,
                planetId: CONQUEST_SOL_PLANET,
                sequence: 3,
            });
            serverWorld.step();
            expect(serverShip.components.has(HarvestBeamStateComponent)).toBeFalse();
        });

        it('rejects and halts harvesting when ship is cloaked, jumping, or landed', async () => {
            const gameData = new MockGameData();
            gameData.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128', cargoCapacity: 10 });
            const store = {
                get: async () => ({ ...createInitialPlayerState(), gameMode: 'conquest' as const }),
                saveCombatResources: () => 1,
            } as unknown as PlayerStorePort;
            const ledger = new CombatLedger(store, gameData);
            const authority = await ledger.get('pilot-cloak');

            const serverWorld = new World('server-harvest-guards');
            serverWorld.resources.set(GameDataResource, gameData);
            serverWorld.resources.set(PlatformResource, 'node');
            serverWorld.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
            serverWorld.addPlugin(TimePlugin);
            serverWorld.addPlugin(DeltaPlugin);
            serverWorld.addPlugin(MovementPlugin);
            serverWorld.addPlugin(PlanetaryHarvestPlugin);

            serverWorld.entities.set('planet-earth', new Entity('planet-earth')
                .addComponent(PlanetComponent, { id: CONQUEST_SOL_PLANET, name: 'Luna', canLand: true, inhabited: false, flags: 0x0021 })
                .addComponent(MovementStateComponent, {
                    position: new Position(0, 0),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                }));

            const ship = makeShipEntity(new Position(120, 0), { cargoCapacity: 10 });
            ship.components.set(CombatAuthorityComponent, authority);
            serverWorld.entities.set('player', ship);

            // Cloaked ship cannot harvest
            ship.components.set(CloakStateComponent, { cloaked: true, transitionStartedAt: 0, alpha: 0.1 });
            ship.components.set(HarvestRequestComponent, { active: true, planetId: CONQUEST_SOL_PLANET, sequence: 1 });
            serverWorld.step();
            expect(ship.components.has(HarvestBeamStateComponent)).toBeFalse();

            // Jumping ship cannot harvest
            ship.components.delete(CloakStateComponent);
            ship.components.set(JumpStateComponent, {
                from: CONQUEST_SOL_SYSTEM,
                to: CONQUEST_FRONTIER_SYSTEM,
                phase: 'spooling',
                phaseStartedAt: 0,
                transitionAt: 1_000,
                requiresAdjacency: true,
            });
            ship.components.set(HarvestRequestComponent, { active: true, planetId: CONQUEST_SOL_PLANET, sequence: 2 });
            serverWorld.step();
            expect(ship.components.has(HarvestBeamStateComponent)).toBeFalse();

            // Landed ship cannot harvest
            ship.components.delete(JumpStateComponent);
            authority.landed = CONQUEST_SOL_PLANET;
            ship.components.set(HarvestRequestComponent, { active: true, planetId: CONQUEST_SOL_PLANET, sequence: 3 });
            serverWorld.step();
            expect(ship.components.has(HarvestBeamStateComponent)).toBeFalse();
        });
    });

    describe('Anti-exploit hardening: jettison origin laundering, dead-ship vacuuming, and Conquest authority', () => {
        it('preserves originPlanetId, originSystemId, and scatter delay across KeyX jettison and re-scoop', () => {
            const world = new World('jettison-origin-test');
            world.resources.set(GameDataResource, new MockGameData());
            world.resources.set(PlatformResource, 'node');
            world.addPlugin(TimePlugin);
            world.addPlugin(EntityBudgetPlugin);
            world.addPlugin(DeltaPlugin);
            world.addPlugin(MovementPlugin);
            world.addPlugin(AsteroidPlugin);
            world.addPlugin(JettisonPlugin);

            const time = world.resources.get(TimeResource)!;
            time.fixedDelta_ms = 16;
            time.time = 2_000;

            const player = makeShipEntity(new Position(0, 0), { cargoCapacity: 10 });
            const pState = player.components.get(PlayerStateComponent)!;
            allocateCargo(pState, {
                commodity: 'Water Ice',
                tons: 2,
                isMissionCargo: false,
                originPlanetId: CONQUEST_SOL_PLANET,
                originSystemId: CONQUEST_SOL_SYSTEM,
            });
            player.components.set(JettisonRequestComponent, { sequence: 1 });
            world.entities.set('player', player);

            world.step();

            const jettisonedEntity = [...world.entities.values()].find(e => e.components.has(OreComponent));
            expect(jettisonedEntity).toBeDefined();
            const ore = jettisonedEntity!.components.get(OreComponent)!;
            expect(ore.originPlanetId).toBe(CONQUEST_SOL_PLANET);
            expect(ore.originSystemId).toBe(CONQUEST_SOL_SYSTEM);
            expect(ore.spawnedAt).toBe(time.time);

            // Move right onto player while still inside scatter delay -> not scooped immediately
            jettisonedEntity!.components.get(MovementStateComponent)!.position = new Position(5, 0);
            time.time = ore.spawnedAt! + 100;
            world.step();
            expect(pState.holds[0]!.tons).toBe(1);

            // After scatter delay elapses -> re-scooped WITH original originPlanetId & originSystemId intact!
            time.time = ore.spawnedAt! + CONQUEST_ORE_SCATTER_DELAY_MS + 50;
            world.step();
            expect(pState.holds).toEqual([
                {
                    commodity: 'Water Ice',
                    tons: 2,
                    isMissionCargo: false,
                    originPlanetId: CONQUEST_SOL_PLANET,
                    originSystemId: CONQUEST_SOL_SYSTEM,
                },
            ]);
        });

        it('prevents dead or dying ships from vacuuming spilled ore or Salvage Cores', () => {
            const world = new World('dead-collector-test');
            world.resources.set(GameDataResource, new MockGameData());
            world.resources.set(PlatformResource, 'node');
            world.addPlugin(TimePlugin);
            world.addPlugin(EntityBudgetPlugin);
            world.addPlugin(DeltaPlugin);
            world.addPlugin(MovementPlugin);
            world.addPlugin(AsteroidPlugin);

            const dyingPlayer = makeShipEntity(new Position(0, 0), { cargoCapacity: 10 });
            dyingPlayer.components.set(DestructionStartedComponent, true);
            world.entities.set('dying', dyingPlayer);

            const deadPlayer = makeShipEntity(new Position(100, 0), { cargoCapacity: 10, owner: 'peer-2' });
            deadPlayer.components.set(PlayerDeathComponent, {
                outcome: 'killed',
                message: 'Destroyed',
                wreckPosition: [100, 0],
                visualFallbackAt: 0,
            });
            world.entities.set('dead', deadPlayer);

            const zeroArmor = makeShipEntity(new Position(200, 0), { cargoCapacity: 10, owner: 'peer-3' });
            zeroArmor.components.set(ArmorComponent, new Stat({ current: 0, max: 100, min: 0, recharge: 0 }));
            world.entities.set('zero-armor', zeroArmor);

            for (const [id, x] of [['ore-a', 5], ['ore-b', 105], ['ore-c', 205]] as const) {
                const ore = makeOre('nova:140', 'Salvage Core', 2, new Position(x, 0));
                ore.components.set(MultiplayerData, { owner: 'server' });
                world.entities.set(id, ore);
            }

            world.step();

            expect(world.entities.has('ore-a')).toBeTrue();
            expect(world.entities.has('ore-b')).toBeTrue();
            expect(world.entities.has('ore-c')).toBeTrue();
            expect(dyingPlayer.components.get(PlayerStateComponent)!.holds.length).toBe(0);
            expect(deadPlayer.components.get(PlayerStateComponent)!.holds.length).toBe(0);
            expect(zeroArmor.components.get(PlayerStateComponent)!.holds.length).toBe(0);
        });

        it('blocks forged Conquest holds on transact("close") and post-ack deltas, preserves holds across restart, and enforces server cargoCapacity', async () => {
            const gameData = new MockGameData();
            gameData.data.Ship.map.set('nova:128', {
                ...getDefaultShipData(),
                id: 'nova:128',
                fuelCapacity: 300,
                cargoCapacity: 10,
                cost: 10_000,
            });
            gameData.data.Outfit.map.set('cargo_exp', {
                ...getDefaultOutfitData(),
                id: 'cargo_exp',
                physics: { ...getDefaultOutfitData().physics, freeCargo: 5 },
            });
            gameData.data.Planet.map.set(CONQUEST_SOL_PLANET, {
                ...getDefaultPlanetData(),
                id: CONQUEST_SOL_PLANET,
                name: 'Earth',
                canLand: true,
                inhabited: true,
                position: [0, 0],
            });
            gameData.data.System.map.set(CONQUEST_SOL_SYSTEM, {
                ...getDefaultSystemData(),
                id: CONQUEST_SOL_SYSTEM,
                planets: [CONQUEST_SOL_PLANET],
            });

            // Simulate post-restart persisted record with 4t Rare Crystals and spoofed cargoCapacity=999
            const persisted = createInitialPlayerState();
            persisted.gameMode = 'conquest';
            persisted.cargoCapacity = 999;
            persisted.holds = [{ commodity: 'Rare Crystals', tons: 4, isMissionCargo: false }];
            persisted.combatResources = { shipId: 'nova:128', fuel: 300, ammo: {}, revision: 5 };

            const store = {
                get: async () => structuredClone(persisted),
                saveCombatResources: () => 1,
            } as unknown as PlayerStorePort;

            const ledger = new CombatLedger(store, gameData);
            const authority = await ledger.get('pilot-restart');
            authority.position = [0, 0];
            authority.system = CONQUEST_SOL_SYSTEM;

            // Server clamps spoofed cargoCapacity=999 back to Shuttle's real 10t capacity
            expect(authority.state.cargoCapacity).toBe(10);
            expect(authority.state.holds).toEqual([{ commodity: 'Rare Crystals', tons: 4, isMissionCargo: false }]);

            const entity = makeShipEntity(new Position(0, 0), { owner: 'peer-r', cargoCapacity: 999 });
            entity.components.set(CombatAuthorityComponent, authority);
            authority.project(entity);
            bindCombatOwner('peer-r', authority);

            // Even a post-ack client delta at the EXACT SAME revision cannot forge holds or cargoCapacity!
            const forgedRemote = {
                ...entity.components.get(PlayerStateComponent)!,
                cargoCapacity: 500,
                holds: [{ commodity: 'Relic Alloys', tons: 50, isMissionCargo: false }],
                combatResources: copyCombatResources(authority.balance),
            };
            const merged = mergeCombatPlayerState(
                entity.components.get(PlayerStateComponent)!,
                forgedRemote,
                {
                    source: 'peer-r',
                    owner: 'peer-r',
                    localUuid: 'server',
                    localIsAdmin: true,
                    peerIsAdmin: false,
                    localEntity: entity,
                },
            );
            expect(merged.holds).toEqual([{ commodity: 'Rare Crystals', tons: 4, isMissionCargo: false }]);
            expect(merged.cargoCapacity).toBe(10);

            // Forging holds AND forging unowned outfits on transact('close') are BOTH rejected!
            const closeReceipt = await ledger.transact('pilot-restart', {
                action: 'close',
                planet: CONQUEST_SOL_PLANET,
                revision: authority.balance.revision,
                state: forgedRemote,
                outfits: [['cargo_exp', 1]],
            });
            expect(closeReceipt.holds).toEqual([{ commodity: 'Rare Crystals', tons: 4, isMissionCargo: false }]);
            expect(closeReceipt.cargoCapacity).toBe(10);

            // Only server-authoritative installedOutfits grant extra cargo capacity on close.
            authority.installedOutfits.set('cargo_exp', 1);
            const authCloseReceipt = await ledger.transact('pilot-restart', {
                action: 'close',
                planet: CONQUEST_SOL_PLANET,
                revision: authority.balance.revision,
                state: { ...forgedRemote, combatResources: closeReceipt.balance },
            });
            expect(authCloseReceipt.cargoCapacity).toBe(15);
        });
    });

    describe('Origin-aware landing auto-sell (CombatLedger & receipt)', () => {
        it('sells asteroid ore and foreign harvested cargo with bonuses, refuses origin-planet cargo, and completes ore contracts authoritatively', async () => {
            const gameData = new MockGameData();
            gameData.data.Ship.map.set('nova:128', {
                ...getDefaultShipData(),
                id: 'nova:128',
                fuelCapacity: 300,
                cargoCapacity: 30,
                cost: 10_000,
            });
            gameData.data.Planet.map.set(CONQUEST_SOL_PLANET, {
                ...getDefaultPlanetData(),
                id: CONQUEST_SOL_PLANET,
                name: 'Earth',
                canLand: true,
                inhabited: true,
                position: [0, 0],
            });
            gameData.data.Planet.map.set(CONQUEST_AURORA_PLANET, {
                ...getDefaultPlanetData(),
                id: CONQUEST_AURORA_PLANET,
                name: 'Aurora',
                canLand: true,
                inhabited: true,
                position: [0, 0],
            });
            gameData.data.System.map.set(CONQUEST_SOL_SYSTEM, {
                ...getDefaultSystemData(),
                id: CONQUEST_SOL_SYSTEM,
                planets: [CONQUEST_SOL_PLANET],
            });
            gameData.data.System.map.set(CONQUEST_AURORA_SYSTEM, {
                ...getDefaultSystemData(),
                id: CONQUEST_AURORA_SYSTEM,
                planets: [CONQUEST_AURORA_PLANET],
            });

            const initial = createInitialPlayerState();
            initial.gameMode = 'conquest';
            initial.conquestFaction = 'federation';
            initial.credits = 5_000;
            initial.cargoCapacity = 30;
            initial.currentSystem = CONQUEST_SOL_SYSTEM;
            // Accept the Conquest "Deliver 12t War Effort Ore" contract
            const oreContract = generateConquestWarContracts({
                currentSystemId: CONQUEST_SOL_SYSTEM,
                currentPlanetId: CONQUEST_SOL_PLANET,
                faction: 'federation',
                activeMissions: [],
            }).find(c => c.meta.kind === 'ore')!;
            initial.activeMissions = [{
                missionId: oreContract.mission.id,
                state: 'active',
                missionData: oreContract.mission,
            }];

            const persistedHolds: unknown[] = [];
            const store = {
                get: async () => initial,
                saveCombatResources: (_token: string, _balance: unknown, _credits?: number, holds?: unknown) => {
                    if (holds !== undefined) persistedHolds.push(holds);
                },
            } as unknown as PlayerStorePort;

            const matchController = new ConquestMatchController({ targetScore: 1_000 });
            const ledger = new CombatLedger(store, gameData);
            ledger.conquestMatchController = matchController;
            const authority = await ledger.get('pilot-conquest');
            authority.position = [0, 0];
            authority.system = CONQUEST_SOL_SYSTEM;

            // Server loads 10t asteroid Rare Crystals + 4t Earth-harvested Water Ice + 3t Aurora-harvested Industrial Alloys
            const authHolds = [
                { commodity: 'Rare Crystals', tons: 10, isMissionCargo: false },
                { commodity: 'Water Ice', tons: 4, isMissionCargo: false, originPlanetId: CONQUEST_SOL_PLANET, originSystemId: CONQUEST_SOL_SYSTEM },
                { commodity: 'Industrial Alloys', tons: 3, isMissionCargo: false, originPlanetId: CONQUEST_AURORA_PLANET, originSystemId: CONQUEST_AURORA_SYSTEM },
            ];
            noteServerHolds('peer-1', authHolds, ledger.reconciliation, authority);

            const clientState = createInitialPlayerState();
            clientState.gameMode = 'conquest';
            clientState.conquestFaction = 'federation';
            clientState.credits = 5_000;
            clientState.cargoCapacity = 30;
            clientState.currentSystem = CONQUEST_SOL_SYSTEM;
            clientState.activeMissions = [...initial.activeMissions];
            // Even if the client tries to forge 99t Relic Alloys in request.state.holds, server ignores it!
            clientState.holds = [{ commodity: 'Relic Alloys', tons: 99, isMissionCargo: false }];
            clientState.combatResources = copyCombatResources(authority.balance);

            const receipt = await ledger.transact('pilot-conquest', {
                action: 'open',
                planet: CONQUEST_SOL_PLANET,
                revision: authority.balance.revision,
                state: clientState,
            });

            // Expected landing results at Earth (Sol, Federation home):
            // - 10t Rare Crystals (maps to Helium-3 Isotope, rare) -> stored automatically in Earth Hangar!
            // - 3t Industrial Alloys (harvested at Aurora -> cross-system +25%): 3 * 2,400 * 1.25 = 9,000 cr
            // - 4t Water Ice (harvested at Earth -> REFUSED, held in cargo!)
            // - Total delivered (3t sold + 10t stored = 13t) -> completes the 12t Ore War Contract (+35,000 cr, +30 War Score)!
            expect(receipt.autoSellReport).toBeDefined();
            expect(receipt.autoSellReport!.totalTonsSold).toBe(3);
            expect(receipt.autoSellReport!.totalTonsStored).toBe(10);
            expect(receipt.autoSellReport!.totalCredits).toBe(9_000);
            expect(receipt.planetHangar?.[CONQUEST_SOL_PLANET]?.['Helium-3 Isotope']).toBe(10);
            expect(receipt.autoSellReport!.heldOriginItems).toEqual([
                { commodity: 'Water Ice', tons: 4, originPlanetId: CONQUEST_SOL_PLANET },
            ]);
            expect(receipt.contractCompletions?.length).toBe(1);
            expect(receipt.contractCompletions![0]!.creditReward).toBe(35_000);
            expect(matchController.getState().federationScore).toBe(30);
            expect(receipt.credits).toBe(5_000 + 9_000 + 35_000);
            expect(receipt.holds).toEqual([
                {
                    commodity: 'Water Ice',
                    tons: 4,
                    isMissionCargo: false,
                    originPlanetId: CONQUEST_SOL_PLANET,
                    originSystemId: CONQUEST_SOL_SYSTEM,
                },
            ]);
            expect(persistedHolds.length).toBeGreaterThan(0);

            // Applying receipt on client updates wallet, hangar, holds, and clears completed contract
            applyCombatReceipt(clientState, receipt);
            expect(clientState.credits).toBe(49_000);
            expect(clientState.planetHangar?.[CONQUEST_SOL_PLANET]?.['Helium-3 Isotope']).toBe(10);
            expect(clientState.holds).toEqual([
                {
                    commodity: 'Water Ice',
                    tons: 4,
                    isMissionCargo: false,
                    originPlanetId: CONQUEST_SOL_PLANET,
                    originSystemId: CONQUEST_SOL_SYSTEM,
                },
            ]);
            expect(clientState.activeMissions.length).toBe(0);

            // Receipt formatter clearly lists sold cargo + hangar-stored rare cargo + held origin cargo
            const formatted = formatConquestAutoSellReceipt(receipt.autoSellReport!, 'Earth');
            expect(formatted).toContain('Sold 3t cargo at Earth');
            expect(formatted).toContain('Stored in Earth Hangar');
            expect(formatted).toContain('Helium-3 Isotope');
            expect(formatted).toContain('Cross-System +25%');
            expect(formatted).toContain('cannot sell at origin planet');
            expect(formatted).toContain('4t Water Ice');

            // Close Earth, fly to Aurora, and verify the Earth-harvested Water Ice now sells with +25% bonus!
            await ledger.transact('pilot-conquest', {
                action: 'close',
                planet: CONQUEST_SOL_PLANET,
                revision: authority.balance.revision,
                state: clientState,
            });
            authority.system = CONQUEST_AURORA_SYSTEM;
            clientState.currentSystem = CONQUEST_AURORA_SYSTEM;
            const auroraReceipt = await ledger.transact('pilot-conquest', {
                action: 'open',
                planet: CONQUEST_AURORA_PLANET,
                revision: authority.balance.revision,
                state: clientState,
            });
            expect(auroraReceipt.autoSellReport!.totalTonsSold).toBe(4);
            expect(auroraReceipt.autoSellReport!.totalCredits).toBe(Math.round(4 * 700 * 1.25));
            expect(auroraReceipt.holds).toEqual([]);
        });

        it('persists partial 6/12 Ore War Contract progress across two Shuttle trips and awards War Score on trip 2', async () => {
            const gameData = new MockGameData();
            gameData.data.Ship.map.set('nova:128', {
                ...getDefaultShipData(),
                id: 'nova:128',
                fuelCapacity: 300,
                cargoCapacity: 10,
                cost: 10_000,
            });
            gameData.data.Planet.map.set(CONQUEST_SOL_PLANET, {
                ...getDefaultPlanetData(),
                id: CONQUEST_SOL_PLANET,
                name: 'Earth',
                canLand: true,
                inhabited: true,
                position: [0, 0],
            });
            gameData.data.System.map.set(CONQUEST_SOL_SYSTEM, {
                ...getDefaultSystemData(),
                id: CONQUEST_SOL_SYSTEM,
                planets: [CONQUEST_SOL_PLANET],
            });

            const oreContract = generateConquestWarContracts({
                currentSystemId: CONQUEST_SOL_SYSTEM,
                currentPlanetId: CONQUEST_SOL_PLANET,
                faction: 'federation',
                activeMissions: [],
            }).find(c => c.meta.kind === 'ore')!;

            const initial = createInitialPlayerState();
            initial.gameMode = 'conquest';
            initial.conquestFaction = 'federation';
            initial.credits = 1_000;
            initial.cargoCapacity = 10;
            initial.currentSystem = CONQUEST_SOL_SYSTEM;
            initial.activeMissions = [{
                missionId: oreContract.mission.id,
                state: 'active',
                missionData: oreContract.mission,
            }];

            const store = {
                get: async () => structuredClone(initial),
                saveCombatResources: () => 1,
            } as unknown as PlayerStorePort;

            const matchController = new ConquestMatchController({ targetScore: 1_000 });
            const ledger = new CombatLedger(store, gameData);
            ledger.conquestMatchController = matchController;
            const authority = await ledger.get('pilot-shuttle');
            authority.position = [0, 0];
            authority.system = CONQUEST_SOL_SYSTEM;

            const clientState = structuredClone(initial);

            // Trip 1: deliver 6t Refined Metal in a 10t Shuttle
            noteServerHolds('peer-s', [{ commodity: 'Refined Metal', tons: 6, isMissionCargo: false }], ledger.reconciliation, authority);
            clientState.combatResources = copyCombatResources(authority.balance);

            const trip1Open = await ledger.transact('pilot-shuttle', {
                action: 'open',
                planet: CONQUEST_SOL_PLANET,
                revision: authority.balance.revision,
                state: clientState,
            });
            expect(trip1Open.contractCompletions).toBeUndefined();
            expect(trip1Open.activeMissions?.[0]?.shipGoalProgress?.destroyed).toBe(6);
            expect(matchController.getState().federationScore).toBe(0);
            applyCombatReceipt(clientState, trip1Open);
            expect(clientState.activeMissions[0]?.shipGoalProgress?.destroyed).toBe(6);

            const trip1Close = await ledger.transact('pilot-shuttle', {
                action: 'close',
                planet: CONQUEST_SOL_PLANET,
                revision: authority.balance.revision,
                state: clientState,
            });
            applyCombatReceipt(clientState, trip1Close);

            // Trip 2: deliver another 6t Refined Metal -> reaches 12/12, pays +35,000 cr & +30 War Score!
            noteServerHolds('peer-s', [{ commodity: 'Refined Metal', tons: 6, isMissionCargo: false }], ledger.reconciliation, authority);
            clientState.combatResources = copyCombatResources(authority.balance);

            const trip2Open = await ledger.transact('pilot-shuttle', {
                action: 'open',
                planet: CONQUEST_SOL_PLANET,
                revision: authority.balance.revision,
                state: clientState,
            });
            expect(trip2Open.contractCompletions?.length).toBe(1);
            expect(trip2Open.activeMissions).toEqual([]);
            expect(matchController.getState().federationScore).toBe(30);
            applyCombatReceipt(clientState, trip2Open);
            expect(clientState.activeMissions.length).toBe(0);
            // Trip 2 delivers the same ore to Earth, triggering live Supply & Demand oversupply (0.92x).
            const trip2Mult = trip2Open.autoSellReport?.soldItems[0]?.marketMultiplier ?? 1;
            expect(trip2Mult).toBeLessThan(1);
            expect(clientState.credits).toBe(
                1_000 + 6 * 1_900 + Math.round(6 * 1_900 * trip2Mult) + 35_000,
            );
        });

        it('does NOT grant Cross-System +25% bonus for same-system planetary hauls (e.g. Mars -> Earth in Sol)', () => {
            const marsToEarth = evaluateConquestLandingAutoSell({
                holds: [{
                    commodity: 'Silicates',
                    tons: 5,
                    isMissionCargo: false,
                    originPlanetId: 'nova:135', // Mars
                    originSystemId: CONQUEST_SOL_SYSTEM,
                }],
                landedPlanetId: CONQUEST_SOL_PLANET,
                landedSystemId: CONQUEST_SOL_SYSTEM,
                landedSystemPlanets: [CONQUEST_SOL_PLANET, 'nova:135'],
                faction: 'federation',
            });
            expect(marsToEarth.report.totalTonsSold).toBe(5);
            // Standard 900 cr/t * 5 = 4,500 cr (NO Cross-System +25%!)
            expect(marsToEarth.report.totalCredits).toBe(4_500);
            expect(marsToEarth.report.soldItems[0]!.bonusPercent).toBeUndefined();
        });

        it('preserves Story mode cargo on landing without Conquest auto-selling', async () => {
            const gameData = new MockGameData();
            gameData.data.Ship.map.set('nova:128', {
                ...getDefaultShipData(),
                id: 'nova:128',
                fuelCapacity: 300,
                cargoCapacity: 10,
            });
            gameData.data.Planet.map.set(CONQUEST_SOL_PLANET, {
                ...getDefaultPlanetData(),
                id: CONQUEST_SOL_PLANET,
                name: 'Earth',
                canLand: true,
                inhabited: true,
                position: [0, 0],
            });
            gameData.data.System.map.set(CONQUEST_SOL_SYSTEM, {
                ...getDefaultSystemData(),
                id: CONQUEST_SOL_SYSTEM,
                planets: [CONQUEST_SOL_PLANET],
            });

            const storyState = createInitialPlayerState();
            storyState.gameMode = 'story';
            storyState.credits = 2_000;
            storyState.holds = [{ commodity: 'Food', tons: 5, isMissionCargo: false }];
            const store = {
                get: async () => structuredClone(storyState),
                saveCombatResources: () => 1,
            } as unknown as PlayerStorePort;

            const ledger = new CombatLedger(store, gameData);
            const authority = await ledger.get('pilot-story');
            authority.position = [0, 0];
            authority.system = CONQUEST_SOL_SYSTEM;
            storyState.combatResources = copyCombatResources(authority.balance);

            const receipt = await ledger.transact('pilot-story', {
                action: 'open',
                planet: CONQUEST_SOL_PLANET,
                revision: authority.balance.revision,
                state: storyState,
            });
            expect(receipt.autoSellReport).toBeUndefined();
            expect(receipt.credits).toBe(2_000);
            expect(authority.state.holds).toEqual([{ commodity: 'Food', tons: 5, isMissionCargo: false }]);
        });

        it('pays +25% Frontier port bonus and +20% non-home outpost bonus for asteroid/salvage ore', () => {
            const holds = [{ commodity: 'Salvage Core', tons: 2, isMissionCargo: false }];
            const homeSale = evaluateConquestLandingAutoSell({
                holds,
                landedPlanetId: CONQUEST_SOL_PLANET,
                landedSystemId: CONQUEST_SOL_SYSTEM,
                faction: 'federation',
            });
            const outpostSale = evaluateConquestLandingAutoSell({
                holds,
                landedPlanetId: CONQUEST_AURORA_PLANET,
                landedSystemId: CONQUEST_AURORA_SYSTEM,
                faction: 'federation',
            });
            const frontierSale = evaluateConquestLandingAutoSell({
                holds,
                landedPlanetId: 'nova:900',
                landedSystemId: CONQUEST_FRONTIER_SYSTEM,
                faction: 'federation',
            });

            expect(homeSale.report.totalCredits).toBe(17_000);
            expect(outpostSale.report.totalCredits).toBe(20_400); // +20%
            expect(frontierSale.report.totalCredits).toBe(21_250); // +25%
        });
    });

    describe('Space stations, uninhabited planets, receipt cleanup, and Vell-os license pricing', () => {
        it('classifies space stations vs inhabited/uninhabited planets and blocks harvesting from space stations', () => {
            expect(isSpaceStationStellar({ flags: 0x0011, name: 'Titan Station' })).toBeTrue();
            expect(isSpaceStationStellar({ flags: 0x0001, name: 'Earth' })).toBeFalse();
            expect(isSpaceStationStellar({ name: 'Luna Orbital Station' })).toBeTrue();

            expect(isStellarInhabited({ flags: 0x0001, inhabited: true })).toBeTrue();
            expect(isStellarInhabited({ flags: 0x0021, inhabited: true })).toBeFalse();
            expect(isStellarInhabited({ flags: 0x0001, inhabited: false })).toBeFalse();

            // Only uninhabited extraction sites are harvestable; inhabited ports & stations are NOT
            expect(isPlanetHarvestable({ flags: 0x0001, inhabited: true, name: 'Earth' })).toBeFalse();
            expect(isPlanetHarvestable({ flags: 0x0021, inhabited: false, name: 'Barren Moon' })).toBeTrue();
            expect(isPlanetHarvestable({ flags: 0x0011, inhabited: true, name: 'Orbital Depot' })).toBeFalse();

            const stationRow = [
                'station-uuid',
                { id: 'nova:140', name: 'Orbital Depot', canLand: true, inhabited: true, flags: 0x0011 },
                { position: { x: 40, y: 0 } },
                undefined,
                undefined,
            ] as const;
            const barrenRow = [
                'barren-uuid',
                { id: 'nova:141', name: 'Barren Rock', canLand: true, inhabited: false, flags: 0x0021 },
                { position: { x: 110, y: 0 } },
                undefined,
                undefined,
            ] as const;

            // Only station nearby -> cannot harvest, detected as space station in range
            expect(findHarvestablePlanet({ x: 0, y: 0 }, [stationRow], undefined, CONQUEST_SOL_SYSTEM)).toBeUndefined();
            const nearStation = findSpaceStationInHarvestRange({ x: 0, y: 0 }, [stationRow], undefined);
            expect(nearStation).toBe('Orbital Depot');

            // Station + uninhabited planet nearby -> skips station and harvests the uninhabited planet
            const candidate = findHarvestablePlanet(
                { x: 0, y: 0 },
                [stationRow, barrenRow],
                undefined,
                CONQUEST_SOL_SYSTEM,
            );
            expect(candidate?.planet.id).toBe('nova:141');
            expect(candidate?.planetName).toBe('Barren Rock');

            // Uninhabited planet yields richer raw minerals (not Water Ice / Silicates)
            const barrenYield = planetaryHarvestYieldForPlanet('nova:141', CONQUEST_SOL_SYSTEM, 'Barren Rock', false);
            expect(['Helium-3 Isotope', 'Platinum-Group Metals', 'Fuel Isotopes', 'Industrial Alloys']).toContain(barrenYield.name);
        });

        it('awards +25% bonus when selling at a space station, refuses selling at uninhabited planets, and omits the old bonus tip', () => {
            const holds = [
                { commodity: 'Refined Metal', tons: 4, isMissionCargo: false },
                { commodity: 'Water Ice', tons: 2, isMissionCargo: false, originPlanetId: CONQUEST_SOL_PLANET, originSystemId: CONQUEST_SOL_SYSTEM },
            ];

            // Space station sale at home system: +25% Station bonus on all sellable cargo
            const stationSale = evaluateConquestLandingAutoSell({
                holds,
                landedPlanetId: 'nova:140',
                landedSystemId: CONQUEST_SOL_SYSTEM,
                landedSystemPlanets: [CONQUEST_SOL_PLANET, 'nova:140'],
                landedIsStation: true,
                landedInhabited: true,
                faction: 'federation',
            });
            expect(CONQUEST_STATION_BONUS_PERCENT).toBe(25);
            expect(stationSale.report.totalTonsSold).toBe(6);
            expect(stationSale.report.totalCredits).toBe(
                Math.round(4 * 1_900 * 1.25) + Math.round(2 * 700 * 1.25),
            );
            expect(stationSale.report.soldItems[0]!.bonusPercent).toBe(25);
            expect(stationSale.report.soldItems[0]!.bonusLabel).toBe('Station +25%');

            const stationReceipt = formatConquestAutoSellReceipt(stationSale.report, 'Titan Station');
            expect(stationReceipt).toContain('Station +25%');
            expect(stationReceipt).not.toContain('Tip: Haul cargo');

            // Uninhabited planet: cannot sell anything, holds preserved intact
            const uninhabitedSale = evaluateConquestLandingAutoSell({
                holds,
                landedPlanetId: 'nova:141',
                landedSystemId: CONQUEST_SOL_SYSTEM,
                landedIsStation: false,
                landedInhabited: false,
                faction: 'federation',
            });
            expect(uninhabitedSale.report.uninhabited).toBeTrue();
            expect(uninhabitedSale.report.totalTonsSold).toBe(0);
            expect(uninhabitedSale.report.totalCredits).toBe(0);
            expect(uninhabitedSale.remainingHolds.length).toBe(2);

            const uninhabitedReceipt = formatConquestAutoSellReceipt(uninhabitedSale.report, 'Barren Rock');
            expect(uninhabitedReceipt).toContain('uninhabited');
            expect(uninhabitedReceipt).not.toContain('Tip: Haul cargo');
        });

        it('guarantees Earth (inhabited planet), at least one Space Station, and at least one Uninhabited Planet in ffa_mega', () => {
            const roles = resolveMegaSystemStellarRoles([
                { id: 'nova:128', flags: 0x0001, canLand: true, inhabited: true, name: 'Earth' },
                { id: 'nova:129', flags: 0x0001, canLand: true, inhabited: true, name: 'Mars' },
                { id: 'nova:130', flags: 0x0001, canLand: true, inhabited: true, name: 'Luna' },
                { id: 'nova:131', flags: 0x0001, canLand: true, inhabited: true, name: 'Titan' },
            ]);
            const earth = roles.get('nova:128')!;
            expect(earth.inhabited).toBeTrue();
            expect(earth.isStation).toBeFalse();

            const all = [...roles.values()];
            expect(all.some(r => r.isStation && r.inhabited)).toBeTrue();
            expect(all.some(r => !r.inhabited && !r.isStation)).toBeTrue();
        });

        it('prices Vell-os Dart and Arrow licenses at ~2x their original costs', () => {
            expect(vellosDartLicenseJson.price).toBe(950_000);
            expect(vellosArrowLicenseJson.price).toBe(3_600_000);
            expect(vellosJavelinLicenseJson.price).toBe(7_500_000);
        });
    });
});

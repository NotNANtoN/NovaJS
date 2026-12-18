import 'jasmine';
import * as SAT from 'sat';
import { MockGameData } from 'novadatainterface/MockGameData';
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
    conquestCargoRarity,
    conquestCargoUnitPrice,
    conquestCommodityInfo,
    evaluateConquestLandingAutoSell,
    formatConquestAutoSellReceipt,
    planetaryHarvestYieldForPlanet,
    rollConquestAsteroidCommodity,
} from './conquest_cargo';
import {
    AURORAN_GOVT,
    CONQUEST_AURORA_PLANET,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_SOL_PLANET,
    CONQUEST_SOL_SYSTEM,
    ConquestBotComponent,
    FEDERATION_GOVT,
} from './conquest_config';
import { generateConquestWarContracts } from './conquest_contracts';
import { ConquestModePlugin } from './conquest_mode';
import { ControlAction } from './controls';
import { ControlStateEvent } from './control_state_event';
import { DEFAULT_CONTROL_SETTINGS } from './controls_plugin';
import { AppliedDamageEvent } from './damage_events';
import { DeathEvent } from './death_plugin';
import { EntityBudgetPlugin } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import { OutfitsStateComponent } from './outfit_plugin';
import { PlanetComponent } from './planet_plugin';
import {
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
import { SystemIdResource } from './system_id_resource';
import controlsJson from '../../settings/controls.json';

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
            expect(CONQUEST_COMMODITY_CATALOG.length).toBe(10);
            expect(conquestCargoUnitPrice('Water Ice')).toBe(700);
            expect(conquestCargoRarity('Water Ice')).toBe('common');
            expect(conquestCargoUnitPrice('Silicates')).toBe(900);
            expect(conquestCargoRarity('Silicates')).toBe('common');

            expect(conquestCargoUnitPrice('Refined Metal')).toBe(1_900);
            expect(conquestCargoRarity('Refined Metal')).toBe('industrial');
            expect(conquestCargoUnitPrice('Fuel Isotopes')).toBe(2_200);
            expect(conquestCargoUnitPrice('Industrial Alloys')).toBe(2_400);

            expect(conquestCargoUnitPrice('Rare Crystals')).toBe(4_600);
            expect(conquestCargoRarity('Rare Crystals')).toBe('rare');
            expect(conquestCargoUnitPrice('Exotic Minerals')).toBe(5_500);
            expect(conquestCargoUnitPrice('Quantum Dust')).toBe(6_200);

            expect(conquestCargoUnitPrice('Salvage Core')).toBe(8_500);
            expect(conquestCargoRarity('Salvage Core')).toBe('jackpot');
            expect(conquestCargoUnitPrice('Relic Alloys')).toBe(11_000);
            expect(conquestCargoRarity('Relic Alloys')).toBe('jackpot');

            // Retail EV Nova mappings
            expect(conquestCommodityInfo('Water').name).toBe('Water Ice');
            expect(conquestCommodityInfo('Ice').rarity).toBe('common');
            expect(conquestCommodityInfo('Metal').name).toBe('Refined Metal');
            expect(conquestCommodityInfo('Gold').rarity).toBe('rare');
            expect(conquestCommodityInfo('Opals').rarity).toBe('rare');
            expect(conquestCommodityInfo('Crystals').name).toBe('Rare Crystals');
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
            expect(spilledQuantum[0]!.rarity).toBe('rare');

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
            gameData.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 300 });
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
                .addComponent(PlanetComponent, { id: CONQUEST_SOL_PLANET, name: 'Earth', canLand: true, inhabited: true })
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

            // Pressing G again toggles off
            browserWorld.emit(ControlStateEvent, controls);
            browserWorld.step();
            expect(clientShip.components.get(HarvestRequestComponent)?.active).toBeFalse();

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
                .addComponent(PlanetComponent, { id: CONQUEST_SOL_PLANET, name: 'Earth', canLand: true, inhabited: true })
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

            // Step 500ms -> 1 ton extracted, beam active
            for (let i = 0; i < 5; i++) {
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
                },
            ]);
            expect(serverShip.components.get(HarvestBeamStateComponent)?.active).toBeTrue();

            // Step another 500ms -> 2nd ton fills hold -> stops cleanly with full-hold notice!
            for (let i = 0; i < 5; i++) {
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
    });

    describe('Origin-aware landing auto-sell (CombatLedger & receipt)', () => {
        it('sells asteroid ore and foreign harvested cargo with bonuses, refuses origin-planet cargo, and completes ore contracts authoritatively', async () => {
            const gameData = new MockGameData();
            gameData.data.Ship.map.set('nova:128', {
                ...getDefaultShipData(),
                id: 'nova:128',
                fuelCapacity: 300,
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
            // Accept the Conquest "Mine 12t War Effort Ore" contract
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

            const ledger = new CombatLedger(store, gameData);
            const authority = await ledger.get('pilot-conquest');
            authority.position = [0, 0];
            authority.system = CONQUEST_SOL_SYSTEM;

            // Server loads 10t asteroid Rare Crystals + 4t Earth-harvested Water Ice + 3t Aurora-harvested Industrial Alloys
            const authHolds = [
                { commodity: 'Rare Crystals', tons: 10, isMissionCargo: false },
                { commodity: 'Water Ice', tons: 4, isMissionCargo: false, originPlanetId: CONQUEST_SOL_PLANET },
                { commodity: 'Industrial Alloys', tons: 3, isMissionCargo: false, originPlanetId: CONQUEST_AURORA_PLANET },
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

            // Expected sales at Earth (Sol, Federation home):
            // - 10t Rare Crystals (asteroid, home depot): 10 * 4,600 = 46,000 cr
            // - 3t Industrial Alloys (harvested at Aurora -> cross-system +25%): 3 * 2,400 * 1.25 = 9,000 cr
            // - 4t Water Ice (harvested at Earth -> REFUSED, held in cargo!)
            // - Total sold = 13t -> completes the 12t Ore War Contract (+35,000 cr)!
            expect(receipt.autoSellReport).toBeDefined();
            expect(receipt.autoSellReport!.totalTonsSold).toBe(13);
            expect(receipt.autoSellReport!.totalCredits).toBe(55_000);
            expect(receipt.autoSellReport!.heldOriginItems).toEqual([
                { commodity: 'Water Ice', tons: 4, originPlanetId: CONQUEST_SOL_PLANET },
            ]);
            expect(receipt.contractCompletions?.length).toBe(1);
            expect(receipt.contractCompletions![0]!.creditReward).toBe(35_000);
            expect(receipt.credits).toBe(5_000 + 55_000 + 35_000);
            expect(receipt.holds).toEqual([
                { commodity: 'Water Ice', tons: 4, isMissionCargo: false, originPlanetId: CONQUEST_SOL_PLANET },
            ]);
            expect(persistedHolds.length).toBeGreaterThan(0);

            // Applying receipt on client updates wallet, holds, and clears completed contract
            applyCombatReceipt(clientState, receipt);
            expect(clientState.credits).toBe(95_000);
            expect(clientState.holds).toEqual([
                { commodity: 'Water Ice', tons: 4, isMissionCargo: false, originPlanetId: CONQUEST_SOL_PLANET },
            ]);
            expect(clientState.activeMissions.length).toBe(0);

            // Receipt formatter clearly lists sold cargo + held origin cargo
            const formatted = formatConquestAutoSellReceipt(receipt.autoSellReport!, 'Earth');
            expect(formatted).toContain('Sold 13t cargo at Earth');
            expect(formatted).toContain('Rare Crystals');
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
});

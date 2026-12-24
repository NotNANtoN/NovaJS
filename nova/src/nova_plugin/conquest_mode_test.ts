import 'jasmine';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Entity } from 'nova_ecs/entity';
import { MovementPlugin, MovementStateComponent, MovementType } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { TimePlugin } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { AsteroidPlugin, enforceOreEntityCap, makeOre, MAX_ACTIVE_ORE_ENTITIES, OreComponent } from './asteroid_plugin';
import {
    ASTEROID_SPAWN_MIN_RADIUS,
    offscreenAsteroidSpawn,
} from './asteroid_spawn_plugin';
import { EntityBudgetPlugin, EntityBudgetResource, createEntityBudget } from './entity_budget';
import {
    advanceConquestContracts,
    advanceSectorCapture,
    applyConquestPocketSystems,
    AURORAN_ARCHETYPE_TREES,
    AURORAN_GARRISON_TIERS,
    AURORAN_GOVT,
    AURORAN_UPGRADE_TIERS,
    claimCompletedConquestContracts,
    clearConquestBotTransfers,
    CONQUEST_AURORA_PLANET,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_BOT_ARCHETYPES,
    CONQUEST_CAPTURE_TEAM_CREDIT_BONUS,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_ORE_SCATTER_DELAY_MS,
    CONQUEST_SOL_PLANET,
    CONQUEST_SOL_SYSTEM,
    CONQUEST_STARTING_SHIP_ID,
    CONQUEST_STATE_ENTITY_UUID,
    ConquestBotComponent,
    ConquestMatchController,
    ConquestMatchControllerResource,
    ConquestModePlugin,
    ConquestWorldStateComponent,
    conquestNextHopToward,
    conquestOreCreditValue,
    conquestRaidDestination,
    drainConquestBotTransfers,
    effectiveAsteroidDensity,
    enqueueConquestBotTransfer,
    ensureConquestPocketState,
    estimateHullCombatTier,
    evaluateShipCombatPower,
    FEDERATION_ARCHETYPE_TREES,
    FEDERATION_GARRISON_TIERS,
    FEDERATION_GOVT,
    FEDERATION_UPGRADE_TIERS,
    generateConquestWarContracts,
    hullTiersForBot,
    oppositeConquestSystem,
    pickConquestArchetype,
    pickUniqueConquestCallsign,
    playerConquestFaction,
    resetDefaultConquestMatchController,
    shouldBotRetreat,
} from './conquest_mode';
import {
    parseRealmRoomId,
    RealmModeResource,
    realmRoomId,
} from './realm';
import { GameDataResource } from './game_data_resource';
import { SystemIdResource } from './system_id_resource';
import { applyJumpBrakingControls, calculateJumpArrival, isValidNextHop } from './jump_plugin';
import { artworkUrl, CONQUEST_ARTWORK_VERSION } from '../client/artwork_url';
import { PlatformResource } from './platform_plugin';
import {
    createInitialPlayerState,
    PlayerStateComponent,
} from './player_state';
import { classifyOutfitCategory, formatShopItemDescription, isPurchaseAvailable } from '../spaceport/availability';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import * as SAT from 'sat';
import { sweptHullTime } from './swept_collision';
import { computeBoardingCaptureChance } from './boarding_plugin';
import { computeShipDeathShockwave } from './ship_death_blast';
import { AppliedDamageEvent, DeathPlugin } from './death_plugin';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { Stat } from './stat';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { DeathEvent, LastAttackerComponent, PlayerDeathComponent } from './death_plugin';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { createProvocationState, NpcHostilitySystems, ProvocationResource, recordProvocation } from './npc_hostility';
import { GovtComponent, NpcAIComponent } from './npc_components';
import { TargetComponent } from './target_component';
import { OutfitsStateComponent } from './outfit_plugin';
import { PlanetComponent } from './planet_plugin';
import { BASIC_ESCAPE_POD_SHIP_ID } from './escape_pod';
import { LegalRecordPlugin } from './legal_record_plugin';
import { GovernmentRelationResource, GovernmentRelationStore } from './govt_relations';
import { acceptMission } from './mission_plugin';
import { formatConquestHudSnapshot } from '../display/conquest_hud';
import { CONQUEST_FACTION_OPTIONS } from '../client/start_menu_model';
import { getDefaultGovtData } from 'novadatainterface/GovtData';

describe('Galactic Conquest Two-System Pocket & Lateral Jump Arrival', () => {
    it('preserves lateral offset when hyperjumping from a lower or upper point in System A to System B', () => {
        const sol: [number, number] = [-45, 0];
        const aurora: [number, number] = [45, 0];
        const radius = 1_400;

        // Jumping from a lower point (y = +500) in Sol arrives at y = +500 in Aurora
        const lowerArrival = calculateJumpArrival(
            sol,
            aurora,
            radius,
            100,
            new Position(-2_000, 500),
        );
        expect(lowerArrival.position.y).toBeCloseTo(500, 5);
        expect(lowerArrival.position.x).toBeLessThan(0);
        expect(Math.hypot(lowerArrival.position.x, lowerArrival.position.y))
            .toBeCloseTo(radius, 5);

        // Jumping from an upper point (y = -600) in Sol arrives at y = -600 in Aurora
        const upperArrival = calculateJumpArrival(
            sol,
            aurora,
            radius,
            100,
            new Position(-2_000, -600),
        );
        expect(upperArrival.position.y).toBeCloseTo(-600, 5);
        expect(upperArrival.position.x).toBeLessThan(0);
        expect(Math.hypot(upperArrival.position.x, upperArrival.position.y))
            .toBeCloseTo(radius, 5);
    });

    it('configures the 3-system Sol <-> Frontier <-> Aurora frontline corridor and 1-hop links', () => {
        const state = createInitialPlayerState();
        state.gameMode = 'conquest';
        state.currentSystem = 'nova:999';
        ensureConquestPocketState(state);

        expect(state.currentSystem).toBe(CONQUEST_SOL_SYSTEM);
        expect(state.exploredSystems).toContain(CONQUEST_SOL_SYSTEM);
        expect(state.exploredSystems).toContain(CONQUEST_FRONTIER_SYSTEM);
        expect(state.exploredSystems).toContain(CONQUEST_AURORA_SYSTEM);
        expect(oppositeConquestSystem(CONQUEST_SOL_SYSTEM)).toBe(CONQUEST_AURORA_SYSTEM);
        expect(oppositeConquestSystem(CONQUEST_AURORA_SYSTEM)).toBe(CONQUEST_SOL_SYSTEM);
        expect(conquestNextHopToward(CONQUEST_SOL_SYSTEM, CONQUEST_AURORA_SYSTEM)).toBe(CONQUEST_FRONTIER_SYSTEM);
        expect(conquestNextHopToward(CONQUEST_FRONTIER_SYSTEM, CONQUEST_AURORA_SYSTEM)).toBe(CONQUEST_AURORA_SYSTEM);
        expect(conquestRaidDestination(CONQUEST_SOL_SYSTEM, FEDERATION_GOVT)).toBe(CONQUEST_FRONTIER_SYSTEM);
        expect(conquestRaidDestination(CONQUEST_AURORA_SYSTEM, AURORAN_GOVT)).toBe(CONQUEST_FRONTIER_SYSTEM);

        const rawSystems = [
            { ...getDefaultSystemData(), id: CONQUEST_SOL_SYSTEM, name: 'Sol', links: ['nova:999'] },
            { ...getDefaultSystemData(), id: CONQUEST_AURORA_SYSTEM, name: 'Aurora', links: ['nova:316'] },
            { ...getDefaultSystemData(), id: CONQUEST_FRONTIER_SYSTEM, name: 'Alpha Centauri', links: [CONQUEST_SOL_SYSTEM] },
        ];
        const corridor = applyConquestPocketSystems(rawSystems, 'conquest');
        expect(corridor.map(s => s.id)).toEqual([
            CONQUEST_SOL_SYSTEM,
            CONQUEST_FRONTIER_SYSTEM,
            CONQUEST_AURORA_SYSTEM,
        ]);
        expect(corridor[0].links).toEqual([CONQUEST_FRONTIER_SYSTEM]);
        expect(corridor[1].links).toEqual([CONQUEST_SOL_SYSTEM, CONQUEST_AURORA_SYSTEM]);
        expect(corridor[2].links).toEqual([CONQUEST_FRONTIER_SYSTEM]);
        expect(corridor[1].government).toBe(-1);

        // Live sector ownership overrides political territory on starmap
        const capturedCorridor = applyConquestPocketSystems(rawSystems, 'conquest', {
            [CONQUEST_FRONTIER_SYSTEM]: 'federation',
        });
        expect(capturedCorridor[1].government).toBe(FEDERATION_GOVT);

        // Corridor jump validation
        expect(isValidNextHop(rawSystems[0], CONQUEST_FRONTIER_SYSTEM, undefined, false)).toBeFalse();
        expect(isValidNextHop(rawSystems[0], CONQUEST_FRONTIER_SYSTEM, undefined, true)).toBeTrue();
        expect(isValidNextHop(rawSystems[2], CONQUEST_AURORA_SYSTEM, undefined, true)).toBeTrue();
        expect(isValidNextHop(rawSystems[1], CONQUEST_FRONTIER_SYSTEM, undefined, true)).toBeTrue();

        // Graceful 2-system fallback if Frontier is absent in minimal test fixtures
        const minimalTwo = applyConquestPocketSystems([rawSystems[0], rawSystems[1]], 'conquest');
        expect(minimalTwo.map(s => s.id)).toEqual([CONQUEST_SOL_SYSTEM, CONQUEST_AURORA_SYSTEM]);
        expect(minimalTwo[0].links).toEqual([CONQUEST_AURORA_SYSTEM]);
        expect(minimalTwo[1].links).toEqual([CONQUEST_SOL_SYSTEM]);
    });

    it('auto-collects asteroid ore into physical cargo holds in Conquest mode without requiring a Cargo Scoop outfit', () => {
        const world = new World();
        world.resources.set(GameDataResource, new MockGameData());
        world.resources.set(PlatformResource, 'node');
        world.addPlugin(TimePlugin);
        world.addPlugin(EntityBudgetPlugin);
        world.addPlugin(DeltaPlugin);
        world.addPlugin(MovementPlugin);
        world.addPlugin(AsteroidPlugin);

        const state = createInitialPlayerState();
        state.gameMode = 'conquest';
        state.credits = 10_000;

        const player = new Entity('player')
            .addComponent(PlayerStateComponent, state)
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        world.entities.set('player', player);

        const ore = makeOre('nova:140', 'Rare Crystals', 3, new Position(20, 0));
        ore.components.set(MultiplayerData, { owner: 'server' });
        world.entities.set('ore-1', ore);

        world.step();

        const expectedEstimate = conquestOreCreditValue('Rare Crystals', 3, false);
        expect(expectedEstimate).toBe(14_400);
        // No instant credits: physical cargo must be hauled to a spaceport to sell.
        expect(player.components.get(PlayerStateComponent)!.credits).toBe(10_000);
        expect(player.components.get(PlayerStateComponent)!.holds).toEqual([
            { commodity: 'Rare Crystals', tons: 3, isMissionCargo: false },
        ]);
        expect(world.entities.has('ore-1')).toBeFalse();
    });

    it('lets freshly shattered asteroid ore scatter for CONQUEST_ORE_SCATTER_DELAY_MS before being scooped into cargo', () => {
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
        time.time = 1_000;

        const state = createInitialPlayerState();
        state.gameMode = 'conquest';
        state.credits = 5_000;

        const player = new Entity('player')
            .addComponent(PlayerStateComponent, state)
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        world.entities.set('player', player);

        const ore = makeOre(
            'nova:128',
            'Refined Metal',
            2,
            new Position(15, 0),
            new Vector(0, 0),
            1_000,
        );
        ore.components.set(MultiplayerData, { owner: 'server' });
        world.entities.set('ore-fresh', ore);

        // Immediately after shatter (t = 1,100ms), ore is still scattering
        time.time = 1_100;
        world.step();
        expect(world.entities.has('ore-fresh')).toBeTrue();
        expect(player.components.get(PlayerStateComponent)!.credits).toBe(5_000);
        expect(player.components.get(PlayerStateComponent)!.holds.length).toBe(0);

        // After scatter delay elapses, flying over the package scoops it into cargo holds
        time.time = 1_000 + CONQUEST_ORE_SCATTER_DELAY_MS + 50;
        world.step();
        expect(world.entities.has('ore-fresh')).toBeFalse();
        expect(player.components.get(PlayerStateComponent)!.credits).toBe(5_000);
        expect(player.components.get(PlayerStateComponent)!.holds).toEqual([
            { commodity: 'Refined Metal', tons: 2, isMissionCargo: false },
        ]);
    });

    it('unlocks Federation/Vell-os ships on Sol and Auroran ships on Aurora while excluding Polaris gear and classifying outfitter categories', () => {
        const earth = { ...getDefaultPlanetData(), id: 'nova:128', name: 'Earth', techLevel: 10 };
        const aurora = { ...getDefaultPlanetData(), id: 'nova:382', name: 'Aurora', techLevel: 17 };
        const state = createInitialPlayerState();
        state.gameMode = 'conquest';

        const fedDestroyer = {
            id: 'nova:141',
            techLevel: 14,
            cost: 2_500_000,
            displayWeight: 50,
            buyRandom: 50,
            availabilityNCB: 'b4000',
            require: [1, 0],
        };
        const vellosDart = {
            id: 'nova:173',
            techLevel: 1,
            cost: 500_000,
            displayWeight: 40,
            buyRandom: 50,
            availabilityNCB: 'b200',
        };
        const auroraCruiser = {
            id: 'nova:154',
            techLevel: 17,
            cost: 2_800_000,
            displayWeight: 50,
            buyRandom: 50,
            availabilityNCB: 'b5000',
        };
        const polarisManta = {
            id: 'nova:161',
            techLevel: 19,
            cost: 1_500_000,
            displayWeight: 50,
            buyRandom: 50,
            availabilityNCB: '',
        };
        const polarisOrganicShield = {
            id: 'nova:194',
            techLevel: 9,
            price: 600_000,
            displayWeight: 40,
            availabilityNCB: '',
        };
        const hyperthrusters = {
            id: 'conquest:hyperthrusters',
            techLevel: 1,
            price: 35_000,
            displayWeight: 90,
            availabilityNCB: '',
        };
        const shieldMatrix = {
            id: 'conquest:shield_overcharger',
            techLevel: 1,
            price: 45_000,
            displayWeight: 90,
            availabilityNCB: '',
        };
        const lightBlaster = {
            id: 'nova:128',
            techLevel: 4,
            price: 5_000,
            displayWeight: 50,
            availabilityNCB: '',
            weapons: { 'nova:128': 1 },
        };

        // Sol (Earth) stocks Federation, gates 0-cr Vell-os behind Attunement license, and blocks Auroran & Polaris
        expect(isPurchaseAvailable(fedDestroyer, earth, state)).toBeTrue();
        expect(isPurchaseAvailable(vellosDart, earth, state)).toBeFalse();
        const attunedOutfits = new Map([['conquest:vellos_dart_license', { count: 1 }]]);
        expect(isPurchaseAvailable(vellosDart, earth, state, attunedOutfits)).toBeTrue();
        expect(isPurchaseAvailable(auroraCruiser, earth, state)).toBeFalse();
        expect(isPurchaseAvailable(polarisManta, earth, state)).toBeFalse();

        // Aurora stocks Auroran, blocks Federation/Vell-os & Polaris
        expect(isPurchaseAvailable(auroraCruiser, aurora, state)).toBeTrue();
        expect(isPurchaseAvailable(fedDestroyer, aurora, state)).toBeFalse();
        expect(isPurchaseAvailable(vellosDart, aurora, state, attunedOutfits)).toBeFalse();
        expect(isPurchaseAvailable(polarisManta, aurora, state)).toBeFalse();

        // Outfitter blocks Polaris organic gear, stocks Conquest & faction items
        expect(isPurchaseAvailable(polarisOrganicShield, earth, state)).toBeFalse();
        expect(isPurchaseAvailable(polarisOrganicShield, aurora, state)).toBeFalse();
        expect(isPurchaseAvailable(hyperthrusters, earth, state)).toBeTrue();
        expect(isPurchaseAvailable(hyperthrusters, aurora, state)).toBeTrue();

        // Outfitter category classification
        expect(classifyOutfitCategory(lightBlaster)).toBe('weapons');
        expect(classifyOutfitCategory(shieldMatrix)).toBe('defenses');
        expect(classifyOutfitCategory(hyperthrusters)).toBe('upgrades');
    });

    it('turns inertialess Vell-os ships directly toward the jump vector without spinning around to retro-thrust', () => {
        const movement: import('nova_ecs/plugins/movement_plugin').MovementState = {
            position: new Position(1500, 0),
            velocity: new Vector(-200, 150),
            rotation: new Angle(Math.PI),
            accelerating: 1,
            turning: 0,
            turnBack: false,
            turnTo: null,
            targetSpeed: 250,
        };
        const destVector = new Vector(1, 0);
        applyJumpBrakingControls(movement, 375, destVector, MovementType.INERTIALESS);

        expect(movement.turnBack).toBeFalse();
        expect(movement.velocity.length).toBe(0);
        expect(movement.targetSpeed).toBe(0);
        expect((movement.turnTo as Angle)?.angle).toBeCloseTo(destVector.angle.angle, 6);
    });

    it('appends cache-busting version query string to conquest:* artwork URLs', () => {
        expect(artworkUrl('PictImage', 'conquest:hyperthrusters'))
            .toContain(`?v=${CONQUEST_ARTWORK_VERSION}`);
        expect(artworkUrl('PictImage', 'nova:6000'))
            .not.toContain('?v=');
    });

    it('cleanly removes ConquestModePlugin before EntityBudgetPlugin during world.removeAllPlugins() on hyperjump', async () => {
        const world = new World();
        world.resources.set(GameDataResource, new MockGameData());
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(PlatformResource, 'node');
        await world.addPlugin(TimePlugin);
        await world.addPlugin(EntityBudgetPlugin);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(ConquestModePlugin);

        await expectAsync(world.removeAllPlugins()).toBeResolved();
    });

    it('assigns unique faction callsigns, starts all upgrade trees in a Tier 0 Shuttle, and transfers raiding bots across pocket systems', () => {
        clearConquestBotTransfers();
        expect(FEDERATION_UPGRADE_TIERS[0]).toBe(CONQUEST_STARTING_SHIP_ID); // Tier 0 Shuttle ('nova:128')
        expect(AURORAN_UPGRADE_TIERS[0]).toBe(CONQUEST_STARTING_SHIP_ID);
        for (const arch of CONQUEST_BOT_ARCHETYPES) {
            expect(FEDERATION_ARCHETYPE_TREES[arch][0]).toBe('nova:128');
            expect(AURORAN_ARCHETYPE_TREES[arch][0]).toBe('nova:128');
        }

        const used = new Set<string>();
        for (let i = 0; i < 10; i++) {
            const name = pickUniqueConquestCallsign(FEDERATION_GOVT, used);
            expect(used.has(name)).toBeFalse();
            used.add(name);
        }
        const auroranName = pickUniqueConquestCallsign(AURORAN_GOVT, used);
        expect(auroranName.length).toBeGreaterThan(2);

        enqueueConquestBotTransfer({
            from: CONQUEST_AURORA_SYSTEM,
            to: CONQUEST_SOL_SYSTEM,
            departurePosition: [-1800, 420],
            botState: {
                callsign: auroranName,
                mode: 'attack',
                factionGovt: AURORAN_GOVT,
                homeSystem: CONQUEST_AURORA_SYSTEM,
                tier: 3,
                gatheredCredits: 2500,
                lastModeSwitchAt: 1000,
                upgradePending: false,
                squadId: 'squad-alpha',
            },
        });

        const drained = drainConquestBotTransfers(CONQUEST_SOL_SYSTEM);
        expect(drained.length).toBe(1);
        expect(drained[0].botState.callsign).toBe(auroranName);
        expect(drained[0].botState.tier).toBe(3);
        expect(drained[0].botState.squadId).toBe('squad-alpha');
        expect(drained[0].departurePosition).toEqual([-1800, 420]);
        expect(drainConquestBotTransfers(CONQUEST_SOL_SYSTEM).length).toBe(0);

        // Sol-spawned player has FEDERATION_GOVT, so Auroran defenders in Aurora recognize them as hostile
        const solPlayer = createInitialPlayerState();
        solPlayer.gameMode = 'conquest';
        ensureConquestPocketState(solPlayer);
        solPlayer.currentSystem = CONQUEST_AURORA_SYSTEM;
        expect(playerConquestFaction(solPlayer, 'nova:144')).toBe(FEDERATION_GOVT);
        expect(playerConquestFaction(solPlayer, 'nova:144') !== AURORAN_GOVT).toBeTrue();

        // Off-screen asteroid spawn places rocks outside every player's view with inward velocity
        const p1 = [{ position: new Position(0, 0) }, {}] as const;
        const p2 = [{ position: new Position(900, 0) }, {}] as const;
        for (let i = 0; i < 20; i++) {
            const { position, velocity } = offscreenAsteroidSpawn([p1, p2]);
            expect(position.subtract(p1[0].position).length)
                .toBeGreaterThanOrEqual(ASTEROID_SPAWN_MIN_RADIUS - 50);
            expect(position.subtract(p2[0].position).length)
                .toBeGreaterThanOrEqual(ASTEROID_SPAWN_MIN_RADIUS - 50);
            expect(velocity.length).toBeGreaterThan(35);
            // Velocity points inward toward the system interior (dot product with -position > 0)
            const inwardDot = (-position.x) * velocity.x + (-position.y) * velocity.y;
            expect(inwardDot).toBeGreaterThan(0);
        }
    });

    it('awards direct combat kill bounties and drops Salvage Core chunks when an enemy ship is destroyed', async () => {
        const world = new World();
        world.resources.set(GameDataResource, new MockGameData());
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(PlatformResource, 'node');
        await world.addPlugin(TimePlugin);
        await world.addPlugin(EntityBudgetPlugin);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(AsteroidPlugin);
        await world.addPlugin(ConquestModePlugin);

        const playerState = createInitialPlayerState();
        playerState.gameMode = 'conquest';
        playerState.credits = 10_000;
        playerState.kills = 0;

        const playerEnt = new Entity('Player Viper')
            .addComponent(PlayerStateComponent, playerState)
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        world.entities.set('player-1', playerEnt);

        const enemyShipData = {
            ...getDefaultShipData(),
            id: 'nova:156',
            name: 'Phoenix',
            cost: 100_000,
        };
        const enemyEnt = new Entity('Auroran Raider')
            .addComponent(ShipComponent, { id: 'nova:156' })
            .addComponent(ShipDataComponent, enemyShipData)
            .addComponent(LastAttackerComponent, 'player-1')
            .addComponent(ConquestBotComponent, {
                callsign: "Kar'Vosh",
                mode: 'attack',
                factionGovt: AURORAN_GOVT,
                homeSystem: CONQUEST_AURORA_SYSTEM,
                tier: 1,
                gatheredCredits: 0,
                lastModeSwitchAt: 0,
                upgradePending: false,
            })
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, {
                position: new Position(120, -80),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        world.entities.set('enemy-1', enemyEnt);

        const time = world.resources.get(TimeResource)!;
        world.emitNow(DeathEvent, time, ['enemy-1']);

        // Bounty: 35% of 100,000 = 35,000 cr
        const updatedPlayer = world.entities.get('player-1')!.components.get(PlayerStateComponent)!;
        expect(updatedPlayer.credits).toBe(45_000);
        expect(updatedPlayer.kills).toBe(1);
    });

    it('configures permanent Homeworld Defense Fleet Garrisons with Carriers, Destroyers/Cruisers, and Gunboats', () => {
        const fedGarrisonIds = FEDERATION_GARRISON_TIERS.map(t => FEDERATION_UPGRADE_TIERS[t]);
        expect(fedGarrisonIds).toContain('nova:143'); // Fed Carrier
        expect(fedGarrisonIds).toContain('nova:141'); // Fed Destroyer
        expect(fedGarrisonIds).toContain('nova:172'); // RAGE Gunboat
        expect(fedGarrisonIds).toContain('nova:142'); // Fed Patrol Boat

        const aurGarrisonIds = AURORAN_GARRISON_TIERS.map(t => AURORAN_UPGRADE_TIERS[t]);
        expect(aurGarrisonIds).toContain('nova:153'); // Aurora Carrier
        expect(aurGarrisonIds).toContain('nova:154'); // Aurora Cruiser
        expect(aurGarrisonIds).toContain('nova:152'); // Abomination
        expect(aurGarrisonIds).toContain('nova:138'); // Argosy
    });

    it('strips retail license requirement sentences in Galactic Conquest mode and computes realistic crew boarding odds', () => {
        const retailViperDesc = 'The Viper is a fast interceptor. To purchase a Viper, you must possess a valid Federation Heavy Weapons License.';
        expect(formatShopItemDescription(retailViperDesc, 'nova:144', true))
            .toBe('The Viper is a fast interceptor.');
        expect(formatShopItemDescription(retailViperDesc, 'nova:144', false))
            .toBe(retailViperDesc);

        const shuttleVsWarship = computeBoardingCaptureChance({
            playerCrew: 1,
            marinePlatoons: 0,
            playerKills: 0,
            victimCrew: 12,
            isDerelict: false,
        });
        const frigateWithMarinesVsFighter = computeBoardingCaptureChance({
            playerCrew: 20,
            marinePlatoons: 2,
            playerKills: 15,
            victimCrew: 2,
            isDerelict: false,
        });
        expect(shuttleVsWarship).toBeLessThan(0.15);
        expect(frigateWithMarinesVsFighter).toBeGreaterThan(0.75);
    });

    it('scales ship explosion blast damage by ship mass/armor (Leviathan vs Shuttle) and damages both player and NPC ships', async () => {
        const shuttleData = {
            ...getDefaultShipData(),
            id: 'nova:128',
            name: 'Shuttle',
            largeExplosion: false,
            physics: { ...getDefaultShipData().physics, mass: 20, armor: 50, shield: 100 },
        };
        const leviathanData = {
            ...getDefaultShipData(),
            id: 'nova:131',
            name: 'Leviathan',
            largeExplosion: true,
            physics: { ...getDefaultShipData().physics, mass: 600, armor: 600, shield: 800 },
        };

        const shuttleWave = computeShipDeathShockwave(shuttleData)!;
        const leviathanWave = computeShipDeathShockwave(leviathanData)!;
        expect(leviathanWave.radius).toBeGreaterThan(shuttleWave.radius * 2);
        expect(leviathanWave.shieldDamage).toBeGreaterThan(shuttleWave.shieldDamage * 4);

        const world = new World();
        world.resources.set(GameDataResource, new MockGameData());
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(PlatformResource, 'node');
        await world.addPlugin(TimePlugin);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(DeathPlugin);

        const dyingLeviathan = new Entity('Dying Leviathan')
            .addComponent(ShipComponent, { id: 'nova:131' })
            .addComponent(ShipDataComponent, leviathanData)
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        const nearbyPlayer = new Entity('Nearby Player')
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(ShieldComponent, new Stat({ current: 300, max: 300, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 200, max: 200, recharge: 0 }))
            .addComponent(MovementStateComponent, {
                position: new Position(90, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        const nearbyNpc = new Entity('Nearby NPC')
            .addComponent(ShipComponent, { id: 'nova:155' })
            .addComponent(ShieldComponent, new Stat({ current: 300, max: 300, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 200, max: 200, recharge: 0 }))
            .addComponent(MovementStateComponent, {
                position: new Position(0, -110),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });

        world.entities.set('leviathan', dyingLeviathan);
        world.entities.set('player', nearbyPlayer);
        world.entities.set('npc', nearbyNpc);

        const time = world.resources.get(TimeResource)!;
        world.emitNow(DeathEvent, time, ['leviathan']);

        // Rebalanced Leviathan shockwave (165 peak, 287 radius): deals ~137 dmg at 90px
        // and ~128 dmg at 110px without double-dipping a second blast entity.
        expect(nearbyPlayer.components.get(ShieldComponent)!.current).toBeLessThan(180);
        expect(nearbyPlayer.components.get(ShieldComponent)!.current).toBeGreaterThan(120);
        expect(nearbyNpc.components.get(ShieldComponent)!.current).toBeLessThan(190);
        expect(nearbyNpc.components.get(ShieldComponent)!.current).toBeGreaterThan(130);
    });

    it('ignores ship death explosion splash in ConquestFriendlyFireSystem so dying allies are not flagged rogue', async () => {
        const { AppliedDamageEvent } = await import('./death_plugin');
        const { DestructionStartedComponent } = await import('./destruction_state');
        const world = new World('friendly-fire-explosion-immunity');
        world.resources.set(GameDataResource, new MockGameData());
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        await world.addPlugin(TimePlugin);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(AsteroidPlugin);
        await world.addPlugin(ConquestModePlugin);

        const dyingAlly = new Entity('Dying Ally')
            .addComponent(ShipComponent, { id: 'nova:131' })
            .addComponent(ConquestBotComponent, {
                callsign: 'Fed-1',
                mode: 'attack',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 3,
                gatheredCredits: 0,
                lastModeSwitchAt: 0,
                upgradePending: false,
            })
            .addComponent(ShieldComponent, new Stat({ current: 0, max: 500, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 0, max: 500, recharge: 0 }));

        const victimAlly = new Entity('Victim Ally')
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(ConquestBotComponent, {
                callsign: 'Fed-2',
                mode: 'attack',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 1,
                gatheredCredits: 0,
                lastModeSwitchAt: 0,
                upgradePending: false,
                personality: 'opportunist',
            })
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 100, max: 100, recharge: 0 }));

        world.entities.set('ally-dying', dyingAlly);
        world.entities.set('ally-victim', victimAlly);

        // 1. Heavy explosion splash from ally -> neither attacker nor opportunist victim goes rogue.
        world.emitNow(AppliedDamageEvent, {
            shield: 100,
            armor: 50,
            damager: 'ally-dying',
            fromExplosion: true,
        }, ['ally-victim']);
        expect(dyingAlly.components.get(ConquestBotComponent)!.rogueUntil).toBeUndefined();
        expect(victimAlly.components.get(ConquestBotComponent)!.rogueUntil).toBeUndefined();

        // 2. Non-explosion hit from an ally already in DestructionStartedComponent -> still ignored.
        dyingAlly.components.set(DestructionStartedComponent, true);
        world.emitNow(AppliedDamageEvent, {
            shield: 100,
            armor: 50,
            damager: 'ally-dying',
            fromExplosion: false,
        }, ['ally-victim']);
        expect(dyingAlly.components.get(ConquestBotComponent)!.rogueUntil).toBeUndefined();
        expect(victimAlly.components.get(ConquestBotComponent)!.rogueUntil).toBeUndefined();
    });

    it('bypasses Immer Proxy drafts on MovementStateComponent and runs pure-TS swept collision geometry', async () => {
        const polyA = new SAT.Box(new SAT.Vector(40, -10), 20, 20).toPolygon();
        const polyB = new SAT.Box(new SAT.Vector(-10, -10), 20, 20).toPolygon();
        const circle = new SAT.Circle(new SAT.Vector(50, 0), 10);
        const tCircle = sweptHullTime([circle], [polyB], { x: 100, y: 0 }, { x: 0, y: 0 });
        expect(tCircle).toBeCloseTo(0.3, 4);
        const tPoly = sweptHullTime([polyA], [polyB], { x: 100, y: 0 }, { x: 0, y: 0 });
        expect(tPoly).toBeCloseTo(0.3, 4);

        const world = new World();
        await world.addPlugin(TimePlugin);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(MovementPlugin);
        const deltaMaker = world.resources.get(DeltaResource)!;

        const ship = new Entity('plain-movement-ship').addComponent(MovementStateComponent, {
            position: new Position(10, 20),
            velocity: new Vector(5, 0),
            rotation: new Angle(0),
            turning: 0,
            turnBack: false,
            accelerating: 0,
        });
        world.entities.set('ship', ship);

        // Initial snapshot consumes full state without wrapping MovementState in an Immer Proxy
        const initialDelta = deltaMaker.getDelta(ship);
        expect(initialDelta?.componentStates?.has(MovementStateComponent.name)).toBeTrue();
        const mov = ship.components.get(MovementStateComponent)!;

        // Mutating turning in-place on the plain object still produces a MovementStateDelta
        mov.turning = 1;
        expect(deltaMaker.isDirty(ship)).toBeTrue();
        const stepDelta = deltaMaker.getDelta(ship);
        expect(stepDelta?.componentDeltas?.has(MovementStateComponent.name)).toBeTrue();
        expect(ship.components.get(MovementStateComponent)).toBe(mov);
    });

    it('clears allied Federation hostility, LastAttackerComponent, and TargetComponent when a Conquest player dies and respawns', async () => {
        const world = new World();
        const gameData = new MockGameData();
        const shuttleHull = {
            ...getDefaultShipData(),
            id: BASIC_ESCAPE_POD_SHIP_ID,
            name: 'Shuttle',
            outfits: {},
        };
        const carrierHull = {
            ...getDefaultShipData(),
            id: 'nova:143',
            name: 'Fed Carrier',
            outfits: {},
        };
        gameData.data.Ship.map.set(BASIC_ESCAPE_POD_SHIP_ID, shuttleHull);
        gameData.data.Ship.map.set('nova:143', carrierHull);
        await gameData.data.Ship.get(BASIC_ESCAPE_POD_SHIP_ID);
        await gameData.data.Ship.get('nova:143');
        world.resources.set(GameDataResource, gameData);
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(PlatformResource, 'node');
        const provocations = createProvocationState();
        world.resources.set(ProvocationResource, provocations);

        await world.addPlugin(TimePlugin);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(EntityBudgetPlugin);
        await world.addPlugin(DeathPlugin);
        world.addSystem(NpcHostilitySystems.playerDeathCleanup);
        await world.addPlugin(ConquestModePlugin);

        const playerState = createInitialPlayerState();
        playerState.gameMode = 'conquest';
        playerState.shipId = 'nova:144';
        playerState.currentSystem = CONQUEST_SOL_SYSTEM;
        playerState.lastLandedSystem = CONQUEST_SOL_SYSTEM;
        playerState.legalRecords = { 'nova:128': -50 };

        const playerEnt = new Entity('Player')
            .addComponent(PlayerStateComponent, playerState)
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(ShipDataComponent, shuttleHull)
            .addComponent(OutfitsStateComponent, new Map())
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
            .addComponent(MultiplayerData, { owner: 'player-1' })
            .addComponent(MovementStateComponent, {
                position: new Position(100, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        world.entities.set('player-1', playerEnt);

        const fedBot = new Entity('Fed Carrier')
            .addComponent(ShipComponent, { id: 'nova:143' })
            .addComponent(ShipDataComponent, carrierHull)
            .addComponent(NpcAIComponent, undefined)
            .addComponent(GovtComponent, { id: FEDERATION_GOVT })
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(LastAttackerComponent, 'player-1')
            .addComponent(ConquestBotComponent, {
                callsign: 'Capt. Vance',
                mode: 'attack',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 9,
                gatheredCredits: 0,
                lastModeSwitchAt: 0,
                upgradePending: false,
                garrison: true,
            })
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, {
                position: new Position(200, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        world.entities.set('fed-bot-1', fedBot);

        // 1. With ProvocationResource present and unprovoked, a stale LastAttackerComponent
        // alone (e.g. from an accidental stray hit below the 3% threshold) must not trigger
        // allied fleet retaliation.
        world.step();
        expect(fedBot.components.get(TargetComponent)?.target).toBeUndefined();

        // 2. When sustained fire provokes the Federation fleet, the bot targets the player.
        const time = world.resources.get(TimeResource)!;
        recordProvocation(provocations, FEDERATION_GOVT, 'player-1', time.time, 'fed-bot-1', 'sustained-fire');
        world.step();
        expect(fedBot.components.get(TargetComponent)?.target).toBe('player-1');

        // 3. Player dies: hostility, LastAttackerComponent, and TargetComponent are cleared.
        world.emitNow(DeathEvent, time, ['player-1']);
        expect(playerEnt.components.has(PlayerDeathComponent)).toBeTrue();
        expect(fedBot.components.has(LastAttackerComponent)).toBeFalse();
        expect(fedBot.components.get(TargetComponent)?.target).toBeUndefined();

        // 4. Advance past respawn timer: player respawns with clean legal record,
        // and the allied Federation bot does NOT re-target the respawned player!
        const deathState = playerEnt.components.get(PlayerDeathComponent)!;
        time.fixedDelta_ms = 3_000;
        time.time = (deathState.respawnAt ?? time.time) + 100;
        world.step();
        world.step();

        expect(playerEnt.components.has(PlayerDeathComponent)).toBeFalse();
        expect(playerEnt.components.get(PlayerStateComponent)?.legalRecords?.['nova:128']).toBe(0);
        expect(fedBot.components.get(TargetComponent)?.target).toBeUndefined();
    });

    it('caps simultaneous floating OreComponent entities via enforceOreEntityCap', () => {
        const entities = new Map<string, Entity>();
        for (let i = 0; i < MAX_ACTIVE_ORE_ENTITIES; i++) {
            const ore = makeOre('nova:130', 'Metal', 1, new Position(i, 0), undefined, 100 + i);
            entities.set(`ore-${i}`, ore);
        }
        expect(entities.size).toBe(MAX_ACTIVE_ORE_ENTITIES);

        enforceOreEntityCap(entities, 3);
        expect(entities.size).toBe(MAX_ACTIVE_ORE_ENTITIES - 3);
        expect(entities.has('ore-0')).toBeFalse();
        expect(entities.has('ore-1')).toBeFalse();
        expect(entities.has('ore-2')).toBeFalse();
    });

    it('spawns home bots in Tier 0 Shuttles at a planet and requires flying back to a planet to upgrade along varied archetype branches', () => {
        const world = new World('conquest-planet-spawn-test');
        const gameData = new MockGameData();
        for (const id of ['nova:128', 'nova:129', 'nova:187', 'nova:144', 'nova:145', 'nova:143', 'nova:141', 'nova:172', 'nova:142']) {
            gameData.data.Ship.map.set(id, {
                ...getDefaultShipData(),
                id,
                name: `Hull ${id}`,
                outfits: {},
            });
        }
        world.resources.set(GameDataResource, gameData);
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        world.addPlugin(DeltaPlugin);
        world.addPlugin(TimePlugin);
        world.addPlugin(MovementPlugin);
        world.addPlugin(ConquestModePlugin);

        const earthPos = new Position(-120, 180);
        world.entities.set(
            'planet-earth',
            new Entity('Earth')
                .addComponent(PlanetComponent, {
                    id: 'nova:128',
                    name: 'Earth',
                    inhabited: true,
                    canLand: true,
                })
                .addComponent(MovementStateComponent, {
                    position: earthPos,
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    turning: 0,
                    turnBack: false,
                    accelerating: 0,
                }),
        );

        const playerState = createInitialPlayerState();
        playerState.gameMode = 'conquest';
        playerState.currentSystem = CONQUEST_SOL_SYSTEM;
        world.entities.set(
            'player-1',
            new Entity('Player')
                .addComponent(PlayerStateComponent, playerState)
                .addComponent(MultiplayerData, { owner: 'client-1' })
                .addComponent(MovementStateComponent, {
                    position: new Position(0, 0),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    turning: 0,
                    turnBack: false,
                    accelerating: 0,
                }),
        );

        world.step();

        const spawnedBots = [...world.entities.values()].filter(e =>
            e.components.has(ConquestBotComponent));
        expect(spawnedBots.length).toBeGreaterThan(0);
        for (const bot of spawnedBots) {
            const mov = bot.components.get(MovementStateComponent)!;
            const botState = bot.components.get(ConquestBotComponent)!;
            const distFromEarth = mov.position.subtract(earthPos).length;
            expect(distFromEarth).toBeLessThan(1e-3);
            expect(botState.tier).toBe(0);
            expect(botState.mode).toBe('gather');
            expect(bot.components.get(ShipComponent)?.id).toBe('nova:128');
        }

        // Place a Tier 0 Shuttle miner ('interceptor' branch) far out in open space with enough credits:
        // it must fly back toward Earth (upgradePending = true) instead of morphing in open space!
        const minerBot = new Entity('Miner')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(ConquestBotComponent, {
                callsign: 'Lt. Mercer',
                archetype: 'interceptor',
                mode: 'gather',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 0,
                gatheredCredits: 35_000,
                lastModeSwitchAt: 0,
                upgradePending: false,
            })
            .addComponent(MovementStateComponent, {
                position: new Position(900, -900),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        world.entities.set('miner-1', minerBot);

        world.step();
        const minerState = minerBot.components.get(ConquestBotComponent)!;
        expect(minerState.upgradePending).toBeTrue();
        expect(minerState.tier).toBe(0);
        expect(minerBot.components.get(ShipComponent)?.id).toBe('nova:128');

        // Move the miner to Earth so it docks and upgrades from Tier 0 ('nova:128') to Tier 1 ('nova:187')
        minerBot.components.get(MovementStateComponent)!.position = new Position(earthPos.x, earthPos.y);
        world.step();
        expect(minerState.upgradePending).toBeFalse();
        expect(minerState.tier).toBe(1);
        expect(minerBot.components.get(ShipComponent)?.id).toBe('nova:187');

        // With 25,000 remaining credits (>= 20,000 for Tier 2) and still at Earth,
        // the next step upgrades to Tier 2 ('nova:144' Fed Viper on the interceptor branch)!
        minerBot.components.get(MovementStateComponent)!.position = new Position(earthPos.x, earthPos.y);
        world.step();
        expect(minerState.tier).toBe(2);
        expect(minerBot.components.get(ShipComponent)?.id).toBe('nova:144');

        // Verify different archetypes produce distinct upgrade paths from the Tier 0 Shuttle
        expect(hullTiersForBot(FEDERATION_GOVT, 'interceptor').slice(0, 4))
            .toEqual(['nova:128', 'nova:187', 'nova:144', 'nova:135']);
        expect(hullTiersForBot(FEDERATION_GOVT, 'gunship').slice(0, 4))
            .toEqual(['nova:128', 'nova:129', 'nova:145', 'nova:133']);
        expect(hullTiersForBot(FEDERATION_GOVT, 'striker').slice(0, 4))
            .toEqual(['nova:128', 'nova:144', 'nova:133', 'nova:165']);
        expect(hullTiersForBot(AURORAN_GOVT, 'striker').slice(0, 3))
            .toEqual(['nova:128', 'nova:157', 'nova:155']);
    });

    it('triggers Tactical Utility AI retreat when a raiding squad encounters superior enemy forces or critical hull damage, and evades with early-game Shuttle miners', () => {
        // 1. Pure Lanchester combat power & retreat heuristics
        const shuttlePower = evaluateShipCombatPower(estimateHullCombatTier('nova:128', 0), 1, 100);
        const cruiserPower = evaluateShipCombatPower(estimateHullCombatTier('nova:154', 5), 1, 1200);
        expect(cruiserPower).toBeGreaterThan(shuttlePower * 4);
        expect(shouldBotRetreat({
            selfTier: 1,
            selfHealthRatio: 1,
            friendlyPower: shuttlePower * 2,
            enemyPower: cruiserPower,
            maxEnemyTier: 5,
        })).toBeTrue();
        expect(shouldBotRetreat({
            selfTier: 4,
            selfHealthRatio: 0.25, // critically damaged (< 35%)
            friendlyPower: 8,
            enemyPower: 7,
            maxEnemyTier: 4,
        })).toBeTrue();

        // 2. Live ECS simulation: Federation raiding squad in Aurora ('nova:315')
        // confronts an overwhelming Auroran Cruiser + Carrier defense force and retreats!
        const world = new World('conquest-tactical-retreat-test');
        const gameData = new MockGameData();
        for (const id of ['nova:128', 'nova:187', 'nova:144', 'nova:154', 'nova:153']) {
            gameData.data.Ship.map.set(id, {
                ...getDefaultShipData(),
                id,
                name: `Hull ${id}`,
                outfits: {},
            });
        }
        world.resources.set(GameDataResource, gameData);
        world.resources.set(SystemIdResource, CONQUEST_AURORA_SYSTEM);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        world.addPlugin(DeltaPlugin);
        world.addPlugin(TimePlugin);
        world.addPlugin(MovementPlugin);
        world.addPlugin(ConquestModePlugin);

        const auroraPos = new Position(0, 0);
        world.entities.set(
            'planet-aurora',
            new Entity('Aurora')
                .addComponent(PlanetComponent, {
                    id: 'nova:382',
                    name: 'Aurora',
                    inhabited: true,
                    canLand: true,
                })
                .addComponent(MovementStateComponent, {
                    position: auroraPos,
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    turning: 0,
                    turnBack: false,
                    accelerating: 0,
                }),
        );

        const playerState = createInitialPlayerState();
        playerState.gameMode = 'conquest';
        playerState.currentSystem = CONQUEST_AURORA_SYSTEM;
        playerState.lastLandedSystem = CONQUEST_AURORA_SYSTEM;
        playerState.shipId = 'nova:154'; // Player in an Aurora Cruiser
        world.entities.set(
            'player-auroran',
            new Entity('Auroran Player')
                .addComponent(PlayerStateComponent, playerState)
                .addComponent(ShipComponent, { id: 'nova:154' })
                .addComponent(ShieldComponent, new Stat({ current: 800, max: 800, recharge: 10 }))
                .addComponent(ArmorComponent, new Stat({ current: 600, max: 600, recharge: 0 }))
                .addComponent(MultiplayerData, { owner: 'client-1' })
                .addComponent(MovementStateComponent, {
                    position: new Position(100, 0),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    turning: 0,
                    turnBack: false,
                    accelerating: 0,
                }),
        );

        // Outmatched Federation raiding leader + wingman in Aurora
        const fedLeader = new Entity('Fed Raider Leader')
            .addComponent(ShipComponent, { id: 'nova:187' })
            .addComponent(TargetComponent, { target: 'player-auroran' })
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 2 }))
            .addComponent(ArmorComponent, new Stat({ current: 80, max: 80, recharge: 0 }))
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(ConquestBotComponent, {
                callsign: 'Capt. Vance',
                archetype: 'interceptor',
                mode: 'attack',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 1,
                gatheredCredits: 0,
                lastModeSwitchAt: 0,
                upgradePending: false,
                squadId: 'raid-squad-1',
                squadLeaderUuid: 'fed-leader',
            })
            .addComponent(MovementStateComponent, {
                position: new Position(300, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        const fedWingman = new Entity('Fed Raider Wingman')
            .addComponent(ShipComponent, { id: 'nova:187' })
            .addComponent(TargetComponent, { target: 'player-auroran' })
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 2 }))
            .addComponent(ArmorComponent, new Stat({ current: 80, max: 80, recharge: 0 }))
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(ConquestBotComponent, {
                callsign: 'Lt. Mercer',
                archetype: 'interceptor',
                mode: 'attack',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 1,
                gatheredCredits: 0,
                lastModeSwitchAt: 0,
                upgradePending: false,
                squadId: 'raid-squad-1',
                squadLeaderUuid: 'fed-leader',
            })
            .addComponent(MovementStateComponent, {
                position: new Position(350, 40),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        world.entities.set('fed-leader', fedLeader);
        world.entities.set('fed-wingman', fedWingman);

        // Also place an early-game Auroran Tier 0 Shuttle miner out in the belt
        // near an enemy Federation Destroyer: it must evade to Aurora rather than attack!
        const auroranShuttleMiner = new Entity('Auroran Shuttle Miner')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(ShieldComponent, new Stat({ current: 40, max: 100, recharge: 1 }))
            .addComponent(ArmorComponent, new Stat({ current: 30, max: 80, recharge: 0 }))
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(ConquestBotComponent, {
                callsign: "Kar'Vosh",
                archetype: 'capital',
                mode: 'gather',
                factionGovt: AURORAN_GOVT,
                homeSystem: CONQUEST_AURORA_SYSTEM,
                tier: 0,
                gatheredCredits: 0,
                lastModeSwitchAt: 0,
                upgradePending: false,
            })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 600),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        world.entities.set('auroran-miner', auroranShuttleMiner);

        world.step();

        // Both Federation raiders recognize they are outmatched by the Cruiser and switch to 'retreat'
        expect(fedLeader.components.get(ConquestBotComponent)?.mode).toBe('retreat');
        expect(fedWingman.components.get(ConquestBotComponent)?.mode).toBe('retreat');
        expect(fedLeader.components.get(TargetComponent)?.target).toBeUndefined();

        // The damaged Auroran Tier 0 Shuttle miner also switches to 'retreat' toward Aurora
        expect(auroranShuttleMiner.components.get(ConquestBotComponent)?.mode).toBe('retreat');

        // When the retreating Shuttle miner reaches Aurora (0, 0), it begins a brief repair dwell
        // and gradually ramps shields & armor (no instant 1-frame heal + bounce!).
        auroranShuttleMiner.components.get(MovementStateComponent)!.position = new Position(0, 0);
        const time = world.resources.get(TimeResource)!;
        time.fixedDelta_ms = 500;
        world.step();
        expect(auroranShuttleMiner.components.get(ShieldComponent)!.current).toBeGreaterThan(40);
        expect(auroranShuttleMiner.components.get(ShieldComponent)!.current).toBeLessThan(100);
        expect(auroranShuttleMiner.components.get(ConquestBotComponent)?.mode).toBe('retreat');

        // Stepping through the repair dwell (~3s) restores shields & armor to 100%.
        for (let i = 0; i < 6; i++) {
            world.step();
        }
        expect(auroranShuttleMiner.components.get(ShieldComponent)?.current).toBe(100);
        expect(auroranShuttleMiner.components.get(ArmorComponent)?.current).toBe(80);
    });
});

describe('Galactic Conquest Faction Warfare, Sector Capture, War Contracts, Realm Isolation & HUD', () => {
    beforeEach(() => {
        resetDefaultConquestMatchController();
    });

    it('namespaces Conquest and Story rooms via realmRoomId while preserving bare systemId when unscoped', () => {
        expect(realmRoomId('conquest', CONQUEST_SOL_SYSTEM)).toBe(`conquest:${CONQUEST_SOL_SYSTEM}`);
        expect(realmRoomId('conquest', `conquest:${CONQUEST_SOL_SYSTEM}`)).toBe(`conquest:${CONQUEST_SOL_SYSTEM}`);
        expect(realmRoomId('story', CONQUEST_SOL_SYSTEM)).toBe(`story:${CONQUEST_SOL_SYSTEM}`);
        expect(realmRoomId(undefined, CONQUEST_SOL_SYSTEM)).toBe(CONQUEST_SOL_SYSTEM);

        expect(parseRealmRoomId(`conquest:${CONQUEST_FRONTIER_SYSTEM}`)).toEqual({
            gameMode: 'conquest',
            systemId: CONQUEST_FRONTIER_SYSTEM,
        });
        expect(parseRealmRoomId(CONQUEST_SOL_SYSTEM)).toEqual({
            systemId: CONQUEST_SOL_SYSTEM,
        });

        // Verify ConquestBotLifecycleSystem refuses to spawn bots or purge NPCs in a Story room!
        const storyWorld = new World('story-sol-isolation-test');
        storyWorld.resources.set(GameDataResource, new MockGameData());
        storyWorld.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        storyWorld.resources.set(PlatformResource, 'node');
        storyWorld.resources.set(RealmModeResource, 'story');
        storyWorld.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        storyWorld.addPlugin(DeltaPlugin);
        storyWorld.addPlugin(TimePlugin);
        storyWorld.addPlugin(MovementPlugin);
        storyWorld.addPlugin(ConquestModePlugin);

        const storyNpc = new Entity('Story Trader')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, {
                position: new Position(50, 50),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        storyWorld.entities.set('story-npc-1', storyNpc);

        const strayConquestState = createInitialPlayerState();
        strayConquestState.gameMode = 'conquest';
        storyWorld.entities.set(
            'player-stray',
            new Entity('Player')
                .addComponent(PlayerStateComponent, strayConquestState)
                .addComponent(MultiplayerData, { owner: 'client-1' })
                .addComponent(MovementStateComponent, {
                    position: new Position(0, 0),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    turning: 0,
                    turnBack: false,
                    accelerating: 0,
                }),
        );

        storyWorld.step();
        expect(storyWorld.entities.has('story-npc-1')).toBeTrue();
        const botsInStory = [...storyWorld.entities.values()].filter(e =>
            e.components.has(ConquestBotComponent));
        expect(botsInStory.length).toBe(0);
    });

    it('supports Federation and Auroran faction choice, spawns at faction homeworlds, and boosts Frontier mining', () => {
        expect(CONQUEST_FACTION_OPTIONS.map(o => o.id)).toEqual(['federation', 'auroran']);

        const fedPilot = createInitialPlayerState();
        fedPilot.gameMode = 'conquest';
        fedPilot.conquestFaction = 'federation';
        fedPilot.currentSystem = 'nova:999';
        fedPilot.legalRecords = { 'nova:128': -30 };
        ensureConquestPocketState(fedPilot);
        expect(fedPilot.currentSystem).toBe(CONQUEST_SOL_SYSTEM);
        expect(fedPilot.lastLandedPlanet).toBe(CONQUEST_SOL_PLANET);
        expect(playerConquestFaction(fedPilot)).toBe(FEDERATION_GOVT);
        expect(fedPilot.legalRecords['nova:128']).toBe(0);

        const aurPilot = createInitialPlayerState();
        aurPilot.gameMode = 'conquest';
        aurPilot.conquestFaction = 'auroran';
        aurPilot.legalRecords = { 'nova:129': -40 };
        ensureConquestPocketState(aurPilot, true);
        expect(aurPilot.currentSystem).toBe(CONQUEST_AURORA_SYSTEM);
        expect(aurPilot.lastLandedSystem).toBe(CONQUEST_AURORA_SYSTEM);
        expect(aurPilot.lastLandedPlanet).toBe(CONQUEST_AURORA_PLANET);
        expect(playerConquestFaction(aurPilot)).toBe(AURORAN_GOVT);
        expect(aurPilot.legalRecords['nova:129']).toBe(0);

        // Frontier belt is richer and yields +25% mining credit bonus
        expect(effectiveAsteroidDensity(CONQUEST_FRONTIER_SYSTEM, 4, true))
            .toBeGreaterThan(effectiveAsteroidDensity(CONQUEST_SOL_SYSTEM, 4, true));
        const solValue = conquestOreCreditValue('Metal', 4, false, false);
        const frontierValue = conquestOreCreditValue('Metal', 4, false, true);
        expect(frontierValue).toBe(Math.round(solValue * 1.25));
    });

    it('advances orbital sector capture, handles contested stalemates, flips ownership, pays team bonus, spawns patrols, and replicates ConquestWorldState', async () => {
        // 1. Pure capture progression & contested stalemate
        const controller = resetDefaultConquestMatchController({ targetScore: 500, resetDelayMs: 5_000 }, 1_000);
        const frontier = controller.getSector(CONQUEST_FRONTIER_SYSTEM)!;
        expect(frontier.owner).toBe('neutral');
        expect(frontier.captureProgress).toBe(0);

        // Equal ships inside capture radius stalemate
        const stalemate = advanceSectorCapture(frontier, 2, 2, 1.0);
        expect(frontier.contested).toBeTrue();
        expect(frontier.capturingRate).toBe(0);
        expect(frontier.captureProgress).toBe(0);
        expect(stalemate.flippedTo).toBeUndefined();

        // 2 Federation vs 1 Auroran pushes capture toward +100
        advanceSectorCapture(frontier, 2, 1, 1.0);
        expect(frontier.contested).toBeTrue();
        expect(frontier.capturingRate).toBeGreaterThan(0);
        expect(frontier.captureProgress).toBeGreaterThan(0);

        // 2. Live ECS ConquestMatchSystem integration in Frontier Sector
        const matchController = new ConquestMatchController({ targetScore: 500, resetDelayMs: 5_000 }, 1_000);
        const world = new World('conquest-frontier-capture-test');
        const gameData = new MockGameData();
        for (const id of ['nova:128', 'nova:187', 'nova:144', 'nova:129', 'nova:145', 'nova:167']) {
            gameData.data.Ship.map.set(id, {
                ...getDefaultShipData(),
                id,
                name: `Hull ${id}`,
                outfits: {},
            });
        }
        world.resources.set(GameDataResource, gameData);
        world.resources.set(SystemIdResource, CONQUEST_FRONTIER_SYSTEM);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'conquest');
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        world.resources.set(ConquestMatchControllerResource, matchController);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(TimePlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(ConquestModePlugin);

        world.entities.set(
            'planet-frontier',
            new Entity('Alpha Centauri')
                .addComponent(PlanetComponent, {
                    id: 'nova:129',
                    name: 'Alpha Centauri',
                    inhabited: true,
                    canLand: true,
                })
                .addComponent(MovementStateComponent, {
                    position: new Position(0, 0),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    turning: 0,
                    turnBack: false,
                    accelerating: 0,
                }),
        );

        const fedState = createInitialPlayerState();
        fedState.gameMode = 'conquest';
        fedState.conquestFaction = 'federation';
        fedState.currentSystem = CONQUEST_FRONTIER_SYSTEM;
        fedState.credits = 10_000;
        const frontierOffer = generateConquestWarContracts({
            currentSystemId: CONQUEST_FRONTIER_SYSTEM,
            currentPlanetId: CONQUEST_SOL_PLANET,
            faction: 'federation',
            activeMissions: [],
        }).find(o => o.meta.kind === 'frontier')!;
        acceptMission(fedState, frontierOffer.mission, { initialPlanetId: CONQUEST_SOL_PLANET });

        const fedPlayer = new Entity('Fed Capturer')
            .addComponent(PlayerStateComponent, fedState)
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(MultiplayerData, { owner: 'client-fed' })
            .addComponent(MovementStateComponent, {
                position: new Position(80, 0), // inside capture zone
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        world.entities.set('fed-player-1', fedPlayer);

        // Step with 1-second fixed deltas until Frontier flips to Federation
        const time = world.resources.get(TimeResource)!;
        time.fixedDelta_ms = 1_000;
        for (let s = 1; s <= 15; s++) {
            time.time = 1_000 + s * 1_000;
            world.step();
        }

        const stateEnt = world.entities.get(CONQUEST_STATE_ENTITY_UUID);
        expect(stateEnt).toBeDefined();
        const replicated = stateEnt!.components.get(ConquestWorldStateComponent)!;
        const frontierSector = replicated.sectors.find(s => s.systemId === CONQUEST_FRONTIER_SYSTEM)!;
        expect(frontierSector.owner).toBe('federation');
        expect(frontierSector.captureProgress).toBe(100);
        expect(replicated.federationScore).toBeGreaterThanOrEqual(160);

        // Team capture bonus (+25,000 cr) + Frontier War Contract (+60,000 cr) paid out!
        const updatedCredits = fedPlayer.components.get(PlayerStateComponent)!.credits;
        expect(updatedCredits).toBe(10_000 + CONQUEST_CAPTURE_TEAM_CREDIT_BONUS + 60_000);

        // Allied Federation defense patrol warships spawned upon capture
        const spawnedFedPatrols = [...world.entities.values()].filter(e =>
            e.components.get(ConquestBotComponent)?.factionGovt === FEDERATION_GOVT);
        expect(spawnedFedPatrols.length).toBeGreaterThanOrEqual(2);
    });

    it('triggers Victory on target war score or 3-sector domination and auto-resets cleanly to the next match', () => {
        const controller = new ConquestMatchController({ targetScore: 300, resetDelayMs: 10_000 }, 0);
        controller.tickMatch(0);

        // Ticket accumulation: both sides start with 1 homeworld (3 pts/sec each)
        controller.tickMatch(5_000);
        expect(controller.getState().federationScore).toBe(15);
        expect(controller.getState().auroranScore).toBe(15);

        // Reach war score target -> Federation Victory!
        controller.addWarScore('federation', 300, 6_000);
        expect(controller.getState().status).toBe('victory');
        expect(controller.getState().winner).toBe('federation');
        expect(controller.getState().resetAt).toBe(16_000);

        // Before resetAt, stay in victory state
        expect(controller.tickMatch(12_000).matchReset).toBeFalse();
        expect(controller.getState().status).toBe('victory');

        // At resetAt, match cleanly resets to Match #2
        const resetResult = controller.tickMatch(16_000);
        expect(resetResult.matchReset).toBeTrue();
        expect(controller.getState().matchNumber).toBe(2);
        expect(controller.getState().status).toBe('active');
        expect(controller.getState().winner).toBeUndefined();
        expect(controller.getState().federationScore).toBe(0);
        expect(controller.getState().auroranScore).toBe(0);
        expect(controller.getSector(CONQUEST_FRONTIER_SYSTEM)?.owner).toBe('neutral');

        // Total Sector Domination victory (Auroran captures all 3 sectors)
        for (const sector of controller.getState().sectors) {
            sector.owner = 'auroran';
            sector.captureProgress = -100;
        }
        const domTick = controller.tickMatch(17_000);
        expect(domTick.victoryTriggered).toBe('auroran');
        expect(controller.getState().status).toBe('victory');
        expect(controller.getState().victoryReason).toContain('Domination');
    });

    it('generates and completes Conquest War Contracts (raiders, ore, frontier, capital) and supports spaceport turn-in', () => {
        const state = createInitialPlayerState();
        state.gameMode = 'conquest';
        state.conquestFaction = 'federation';
        state.credits = 5_000;

        const offers = generateConquestWarContracts({
            currentSystemId: CONQUEST_SOL_SYSTEM,
            currentPlanetId: CONQUEST_SOL_PLANET,
            faction: 'federation',
            activeMissions: state.activeMissions,
        });
        expect(offers.map(o => o.meta.kind)).toEqual(['raiders', 'ore', 'frontier', 'capital']);

        // Accept raiders, ore, and capital contracts
        for (const offer of offers.filter(o => o.meta.kind !== 'frontier')) {
            acceptMission(state, offer.mission, { initialPlanetId: CONQUEST_SOL_PLANET });
        }

        // Duplicate kinds are excluded from fresh board offers
        const remaining = generateConquestWarContracts({
            currentSystemId: CONQUEST_SOL_SYSTEM,
            currentPlanetId: CONQUEST_SOL_PLANET,
            faction: 'federation',
            activeMissions: state.activeMissions,
        });
        expect(remaining.map(o => o.meta.kind)).toEqual(['frontier']);

        // 2 Tier-1 Auroran kills advance raiders (2/3) but do NOT complete capital (requires Tier 3+)
        expect(advanceConquestContracts(state, { kind: 'kill', victimTier: 1, victimFaction: 'auroran' }).length).toBe(0);
        expect(advanceConquestContracts(state, { kind: 'kill', victimTier: 1, victimFaction: 'auroran' }).length).toBe(0);
        // 3rd kill is a Tier 4 Abomination -> completes BOTH raiders (+45k) and capital (+85k)!
        const killCompletions = advanceConquestContracts(state, { kind: 'kill', victimTier: 4, victimFaction: 'auroran' });
        expect(killCompletions.map(c => c.kind).sort()).toEqual(['capital', 'raiders']);
        expect(state.credits).toBe(5_000 + 45_000 + 85_000);

        // Ore contract completed without autoClaim -> claimed upon spaceport landing
        advanceConquestContracts(state, { kind: 'ore', tons: 12 }, false);
        const claimed = claimCompletedConquestContracts(state);
        expect(claimed.claimed.length).toBe(1);
        expect(claimed.claimed[0].kind).toBe('ore');
        expect(claimed.totalCredits).toBe(35_000);
        expect(claimed.totalWarScore).toBe(30);
        expect(state.credits).toBe(5_000 + 45_000 + 85_000 + 35_000);
    });

    it('counts kills exactly once and applies zero criminal legal-record penalties when LegalRecordPlugin and ConquestModePlugin both run', async () => {
        const world = new World('conquest-single-kill-test');
        const gameData = new MockGameData();
        const fedGovt = {
            ...getDefaultGovtData(),
            id: 'nova:128',
            killPenalty: 50,
            crimeTolerance: 6,
        };
        const aurGovt = {
            ...getDefaultGovtData(),
            id: 'nova:129',
            killPenalty: 50,
            crimeTolerance: 6,
        };
        gameData.data.Govt.map.set('nova:128', fedGovt);
        gameData.data.Govt.map.set('nova:129', aurGovt);
        await gameData.data.Govt.get('nova:128');
        await gameData.data.Govt.get('nova:129');

        world.resources.set(GameDataResource, gameData);
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'conquest');
        const relations = new GovernmentRelationStore(gameData);
        relations.getCached(FEDERATION_GOVT);
        relations.getCached(AURORAN_GOVT);
        await new Promise(resolve => setTimeout(resolve, 0));
        world.resources.set(GovernmentRelationResource, relations);

        await world.addPlugin(TimePlugin);
        await world.addPlugin(EntityBudgetPlugin);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(AsteroidPlugin);
        await world.addPlugin(LegalRecordPlugin);
        await world.addPlugin(ConquestModePlugin);

        const playerState = createInitialPlayerState();
        playerState.gameMode = 'conquest';
        playerState.conquestFaction = 'federation';
        playerState.kills = 0;
        playerState.legalRecords = {};

        const playerEnt = new Entity('Player')
            .addComponent(PlayerStateComponent, playerState)
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        world.entities.set('player-1', playerEnt);

        const enemyEnt = new Entity('Auroran Phoenix')
            .addComponent(ShipComponent, { id: 'nova:156' })
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), id: 'nova:156', name: 'Phoenix', cost: 100_000 })
            .addComponent(GovtComponent, { id: AURORAN_GOVT })
            .addComponent(LastAttackerComponent, 'player-1')
            .addComponent(ConquestBotComponent, {
                callsign: "Kar'Vosh",
                mode: 'attack',
                factionGovt: AURORAN_GOVT,
                homeSystem: CONQUEST_AURORA_SYSTEM,
                tier: 2,
                gatheredCredits: 0,
                lastModeSwitchAt: 0,
                upgradePending: false,
            })
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, {
                position: new Position(100, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        world.entities.set('enemy-1', enemyEnt);

        const time = world.resources.get(TimeResource)!;
        // Record hit via AppliedDamageEvent (which triggers LegalRecordPlugin in non-Conquest) then destroy
        world.emitNow(AppliedDamageEvent, { shield: 50, armor: 100, damager: 'player-1' }, ['enemy-1']);
        world.emitNow(DeathEvent, time, ['enemy-1']);

        const updatedState = world.entities.get('player-1')!.components.get(PlayerStateComponent)!;
        // Single-counted kill (NOT 2!) and zero criminal legal record penalty!
        expect(updatedState.kills).toBe(1);
        expect(updatedState.legalRecords?.['nova:129']).toBeUndefined();
        expect(updatedState.legalRecords?.['nova:128']).toBeUndefined();
    });

    it('formats skimmable Conquest HUD snapshots with sector pips, capture progress, victory banner, and scoreboard', () => {
        const storyPlayer = createInitialPlayerState();
        storyPlayer.gameMode = 'story';
        expect(formatConquestHudSnapshot({
            worldState: undefined,
            playerState: storyPlayer,
            currentSystemId: CONQUEST_SOL_SYSTEM,
            now: 1_000,
        }).visible).toBeFalse();

        const controller = new ConquestMatchController({ targetScore: 500, resetDelayMs: 12_000 }, 1_000);
        controller.stepSectorCapture({
            systemId: CONQUEST_FRONTIER_SYSTEM,
            fedShipsInZone: 2,
            aurShipsInZone: 0,
            capturingPilotIds: { federation: ['p1'], auroran: [] },
            dtSeconds: 2.0,
            now: 3_000,
        });
        controller.recordKill({
            killerId: 'p1',
            killerName: 'Cmdr. Nova',
            killerFaction: 'federation',
            killerTier: 3,
            systemId: CONQUEST_FRONTIER_SYSTEM,
            isBot: false,
            victimTier: 2,
            bounty: 25_000,
            now: 3_000,
        });

        const conquestPlayer = createInitialPlayerState();
        conquestPlayer.gameMode = 'conquest';
        conquestPlayer.conquestFaction = 'federation';
        conquestPlayer.kills = 4;
        conquestPlayer.shipId = 'nova:141'; // Fed Destroyer (Tier 6 -> display Tier 7)

        const hud = formatConquestHudSnapshot({
            worldState: controller.toReplicatedSnapshot(),
            playerState: conquestPlayer,
            currentSystemId: CONQUEST_FRONTIER_SYSTEM,
            shipId: 'nova:141',
            now: 3_500,
        });
        expect(hud.visible).toBeTrue();
        expect(hud.sectors.map(s => s.label)).toEqual(['Sol', 'Frontier', 'Aurora']);
        expect(hud.sectors[1].isCurrent).toBeTrue();
        expect(hud.activeCapture).toBeDefined();
        expect(hud.activeCapture!.fedShips).toBe(2);
        expect(hud.activeCapture!.statusText).toContain('FEDERATION CAPTURING FRONTIER');
        expect(hud.pilotTier).toBe(7);
        expect(hud.pilotKills).toBe(4);
        expect(hud.federationRoster.length).toBe(1);
        expect(hud.federationRoster[0].name).toBe('Cmdr. Nova');

        // Trigger victory and verify victory banner countdown
        controller.addWarScore('federation', 500, 4_000);
        const victoryHud = formatConquestHudSnapshot({
            worldState: controller.toReplicatedSnapshot(),
            playerState: conquestPlayer,
            currentSystemId: CONQUEST_FRONTIER_SYSTEM,
            now: 6_000,
        });
        expect(victoryHud.victoryBanner?.title).toBe('VICTORY');
        expect(victoryHud.victoryBanner?.isPlayerVictory).toBeTrue();
        expect(victoryHud.victoryBanner?.resetInSec).toBe(10);
    });

    it('never flags same-faction human players as enemies outside home system unless provoked', async () => {
        const {
            assessLocalForceBalanceInto,
            buildTacticalShipSummaries,
        } = await import('./conquest/tactical_assess');
        const { createProvocationState, recordProvocation } = await import('./npc_hostility');

        const botState = {
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            callsign: 'Fed-Viper-1',
            archetype: 'interceptor' as const,
            tier: 2,
            gatheredCredits: 0,
            mode: 'gather' as const,
            lastModeSwitchAt: 0,
            upgradePending: false,
        };
        const botEntity = new Entity('bot-1');
        const fedPlayer = createInitialPlayerState();
        fedPlayer.gameMode = 'conquest';
        fedPlayer.conquestFaction = 'federation';

        const aurPlayer = createInitialPlayerState();
        aurPlayer.gameMode = 'conquest';
        aurPlayer.conquestFaction = 'auroran';

        const movAt = (x: number, y: number) => ({
            position: new Position(x, y),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            turning: 0,
            turnBack: false,
            accelerating: 0,
        });

        const rows = [
            [
                'bot-1', movAt(0, 0), { id: 'nova:144' }, undefined,
                { id: FEDERATION_GOVT }, undefined, undefined, botState,
                undefined, undefined, undefined, undefined, undefined, undefined,
                { current: 100, max: 100 }, { current: 100, max: 100 },
            ],
            [
                'human-fed', movAt(200, 0), { id: 'nova:144' }, undefined,
                undefined, fedPlayer, undefined, undefined,
                undefined, undefined, undefined, undefined, undefined, undefined,
                { current: 100, max: 100 }, { current: 100, max: 100 },
            ],
        ];
        buildTacticalShipSummaries(rows as never);

        const cache = {
            friendlyPower: 0,
            enemyPower: 0,
            maxEnemyTier: 0,
            bestEnemyUuid: undefined as string | undefined,
            closestEnemyUuid: undefined as string | undefined,
            closestEnemyDistSq: Infinity,
            retreatRecommended: false,
            assessedAt: 0,
            lastAttacker: undefined,
            provocationSig: 0,
            shipCount: 0,
        };

        // In Frontier AND enemy home (Aurora), an unprovoked Federation human is an ALLY, never an enemy!
        for (const foreignSystem of [CONQUEST_FRONTIER_SYSTEM, CONQUEST_AURORA_SYSTEM]) {
            assessLocalForceBalanceInto(
                cache, 'bot-1', botState, 0, 0, botEntity, 2, 10, undefined,
                foreignSystem, createProvocationState(),
            );
            expect(cache.bestEnemyUuid).toBeUndefined();
            expect(cache.enemyPower).toBe(0);
            expect(cache.friendlyPower).toBeGreaterThan(10);
        }

        // If the allied human explicitly provokes the bot, then it becomes hostile.
        const provoked = createProvocationState();
        recordProvocation(provoked, FEDERATION_GOVT, 'human-fed', 100, 'bot-1');
        assessLocalForceBalanceInto(
            cache, 'bot-1', botState, 0, 0, botEntity, 2, 10, undefined,
            CONQUEST_FRONTIER_SYSTEM, provoked,
        );
        expect(cache.bestEnemyUuid).toBe('human-fed');

        // Opposite-faction human in Frontier IS an enemy immediately.
        rows.push([
            'human-aur', movAt(150, 0), { id: 'nova:155' }, undefined,
            undefined, aurPlayer, undefined, undefined,
            undefined, undefined, undefined, undefined, undefined, undefined,
            { current: 100, max: 100 }, { current: 100, max: 100 },
        ]);
        buildTacticalShipSummaries(rows as never);
        assessLocalForceBalanceInto(
            cache, 'bot-1', botState, 0, 0, botEntity, 2, 10, undefined,
            CONQUEST_FRONTIER_SYSTEM, createProvocationState(),
        );
        expect(cache.bestEnemyUuid).toBe('human-aur');
    });

    it('awards zero bounty credits and zero kills for friendly-fire kills in Conquest', async () => {
        const { BoardingNoticeComponent } = await import('./boarding_notice');
        const world = new World('conquest-friendly-fire-test');
        const matchController = new ConquestMatchController({ targetScore: 500 }, 1_000);
        world.resources.set(GameDataResource, new MockGameData());
        world.resources.set(SystemIdResource, CONQUEST_FRONTIER_SYSTEM);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'conquest');
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        world.resources.set(ConquestMatchControllerResource, matchController);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(TimePlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(ConquestModePlugin);

        const killerState = createInitialPlayerState();
        killerState.gameMode = 'conquest';
        killerState.conquestFaction = 'federation';
        killerState.credits = 10_000;
        killerState.kills = 0;

        const killer = new Entity('fed-human')
            .addComponent(PlayerStateComponent, killerState)
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });

        const alliedVictim = new Entity('fed-ally-bot')
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), id: 'nova:144', name: 'Fed Viper', cost: 100_000 })
            .addComponent(ConquestBotComponent, {
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                callsign: 'Fed-Ally',
                archetype: 'interceptor',
                tier: 2,
                gatheredCredits: 0,
                mode: 'gather',
                lastModeSwitchAt: 0,
                upgradePending: false,
            })
            .addComponent(LastAttackerComponent, 'fed-human')
            .addComponent(MovementStateComponent, {
                position: new Position(100, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });

        world.entities.set('fed-human', killer);
        world.entities.set('fed-ally-bot', alliedVictim);

        world.emit(DeathEvent, world.resources.get(TimeResource)!, ['fed-ally-bot']);
        world.step();

        expect(killerState.credits).toBe(10_000);
        expect(killerState.kills).toBe(0);
        const notice = killer.components.get(BoardingNoticeComponent)?.text ?? '';
        expect(notice).toContain('Friendly fire');
    });

    it('plots valid single-hop Conquest quick-jump routes when pressing J without a route', async () => {
        const { conquestQuickJumpDestination, isValidNextHop } = await import('./jump_plugin');
        const fedPlayer = createInitialPlayerState();
        fedPlayer.gameMode = 'conquest';
        fedPlayer.conquestFaction = 'federation';

        const aurPlayer = createInitialPlayerState();
        aurPlayer.gameMode = 'conquest';
        aurPlayer.conquestFaction = 'auroran';

        const solNext = conquestQuickJumpDestination(CONQUEST_SOL_SYSTEM, fedPlayer);
        const aurNext = conquestQuickJumpDestination(CONQUEST_AURORA_SYSTEM, aurPlayer);
        const fedFrontierNext = conquestQuickJumpDestination(CONQUEST_FRONTIER_SYSTEM, fedPlayer);
        const aurFrontierNext = conquestQuickJumpDestination(CONQUEST_FRONTIER_SYSTEM, aurPlayer);

        expect(solNext).toBe(CONQUEST_FRONTIER_SYSTEM);
        expect(aurNext).toBe(CONQUEST_FRONTIER_SYSTEM);
        expect(fedFrontierNext).toBe(CONQUEST_AURORA_SYSTEM);
        expect(aurFrontierNext).toBe(CONQUEST_SOL_SYSTEM);

        expect(isValidNextHop({ id: CONQUEST_SOL_SYSTEM, links: [] }, solNext, undefined, true)).toBeTrue();
        expect(isValidNextHop({ id: CONQUEST_AURORA_SYSTEM, links: [] }, aurNext, undefined, true)).toBeTrue();
        expect(isValidNextHop({ id: CONQUEST_FRONTIER_SYSTEM, links: [] }, fedFrontierNext, undefined, true)).toBeTrue();
        expect(isValidNextHop({ id: CONQUEST_FRONTIER_SYSTEM, links: [] }, aurFrontierNext, undefined, true)).toBeTrue();
    });
});

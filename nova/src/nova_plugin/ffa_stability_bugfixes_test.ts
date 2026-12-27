import 'jasmine';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { MockCommunicator } from 'nova_ecs/plugins/mock_communicator';
import {
    MovementPhysicsComponent,
    MovementStateComponent,
    MovementType,
} from 'nova_ecs/plugins/movement_plugin';
import {
    ChatMessageEvent,
    Comms,
    multiplayer,
    MultiplayerData,
    replicationPolicies,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { SingletonComponent, World } from 'nova_ecs/world';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { MockGameData } from 'novadatainterface/MockGameData';
import {
    DEFAULT_MASTER_VOLUME,
    masterVolumeToSliderPercent,
    MAX_SLIDER_MASTER_VOLUME,
    sliderPercentToMasterVolume,
} from '../display/music';
import {
    FULL_FILTER_TABS,
    OUTFITTER_ACTION_BUTTONS,
    UPGRADE_FILTER_TABS,
    WEAPON_FILTER_TABS,
} from '../spaceport/outfitter';
import { PlayerStore } from '../server/player_store';
import { AlienGuardianComponent } from './alien_guardian_component';
import {
    ArenaProtectionComponent,
    createArenaProtectionState,
    ArenaProtectionStateResource,
} from './arena_protection_component';
import { AssistanceOutcomeComponent, AssistancePlugin, AssistanceRequestComponent } from './assistance_plugin';
import {
    BoardingOutcomeComponent,
    BoardingPlugin,
    BoardingRequestComponent,
} from './boarding_plugin';
import {
    CloakDeviceComponent,
    CloakingPlugin,
    CloakStateComponent,
} from './cloaking_plugin';
import {
    CombatAuthorityComponent,
    CombatLedger,
    consumeShot,
    mergeCombatOutfits,
    mergeCombatPlayerState,
} from './combat_resources';
import {
    computeOutfitHangarDiscount,
    computeShipHangarDiscount,
    getHangarDiscountHintForShip,
} from './conquest_cargo';
import {
    computeConquestTractorStats,
    CONQUEST_BASE_MAGNET_RADIUS,
    CONQUEST_MAGNET_ACCEL_BY_STACK,
    CONQUEST_MAGNET_RADIUS_BY_STACK,
    CONQUEST_MAX_MINING_TRACTORS,
    CONQUEST_UPGRADED_MAGNET_RADIUS,
    ConquestBotComponent,
    FEDERATION_GOVT,
} from './conquest_config';
import { ControlStateEvent } from './control_state_event';
import {
    AppliedDamageEvent,
    DeathPlugin,
    DisabledComponent,
    PlayerDeathComponent,
} from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { DisableOnDamageSystem } from './disabled_plugin';
import {
    EscortDefenseSystem,
    EscortOrderComponent,
    EscortRosterComponent,
} from './escort_plugin';
import { EntityBudgetPlugin } from './entity_budget';
import { FireWeaponPlugin, WeaponEntries } from './fire_weapon_plugin';
import { HiredEscortComponent } from './fleet_lineage';
import { GameDataResource } from './game_data_resource';
import { GovernmentRelationResource, GovernmentRelationStore } from './govt_relations';
import { ArmorComponent } from './health_plugin';
import { NpcAIComponent } from './npc_components';
import { OutfitsStateComponent, OutfitPlugin, outfitsStateFromRecord } from './outfit_plugin';
import { SystemComponent } from './nova_plugin';
import {
    HarvestBeamStateComponent,
    harvestIntervalMs,
    HarvestRequestComponent,
    PlanetaryHarvestPlugin,
} from './planetary_harvest_plugin';
import { landingResultMessage } from './planet_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import {
    createInitialPlayerState,
    PlayerStateComponent,
    toPersistentPlayerState,
} from './player_state';
import { ProjectilePlugin } from './projectile_plugin';
import { RealmModeResource } from './realm';
import { flushOnlinePilotsForShutdown } from './server_plugin';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import { Stat } from './stat';
import { SurrenderOutcomeComponent, SurrenderPlugin, SurrenderRequestComponent } from './surrender_plugin';
import { TargetComponent } from './target_component';
import { TargetPlugin } from './target_plugin';

describe('FFA stability, authority, economy, controls, and UI bugfixes', () => {
    let tmpDir: string;
    const stores: PlayerStore[] = [];

    beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-ffa-bugfixes-'));
    });

    afterEach(async () => {
        for (const s of stores.splice(0)) {
            await s.flush();
        }
        await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it('rebalances Magnetic Ore Attractor to weaker stackable coils (1..4) and stacks seismic drills', async () => {
        expect(CONQUEST_MAX_MINING_TRACTORS).toBe(4);
        expect(CONQUEST_UPGRADED_MAGNET_RADIUS).toBe(280);
        expect(computeConquestTractorStats(0)).toEqual({
            radius: CONQUEST_BASE_MAGNET_RADIUS,
            accel: CONQUEST_MAGNET_ACCEL_BY_STACK[0],
        });
        for (let stack = 1; stack <= 4; stack++) {
            expect(computeConquestTractorStats(stack)).toEqual({
                radius: CONQUEST_MAGNET_RADIUS_BY_STACK[stack],
                accel: CONQUEST_MAGNET_ACCEL_BY_STACK[stack],
            });
            expect(CONQUEST_MAGNET_RADIUS_BY_STACK[stack]).toBeGreaterThan(
                CONQUEST_MAGNET_RADIUS_BY_STACK[stack - 1],
            );
        }
        // Capped at 4 coils
        expect(computeConquestTractorStats(9)).toEqual(computeConquestTractorStats(4));

        // JSON outfit definition reflects max=4 and no bogus +50% credit bonus
        const outfitPath = path.resolve(process.cwd(), 'nova/objects/Outfit/conquest%3Amining_tractor.json');
        const tractorJson = JSON.parse(await fs.readFile(outfitPath, 'utf8')) as { max: number; desc: string };
        expect(tractorJson.max).toBe(4);
        expect(tractorJson.desc).not.toContain('+50%');

        // Planetary harvest interval stacks BOTH seismic drills (1..3) AND tractors (1..4)
        const base = harvestIntervalMs(new Map(), 1);
        const drill1 = harvestIntervalMs(new Map([['conquest:seismic_drill', { count: 1 }]]), 1);
        const drill2 = harvestIntervalMs(new Map([['conquest:seismic_drill', { count: 2 }]]), 1);
        const drill3 = harvestIntervalMs(new Map([['conquest:seismic_drill', { count: 3 }]]), 1);
        expect(drill1).toBeLessThan(base);
        expect(drill2).toBeLessThan(drill1);
        expect(drill3).toBeLessThan(drill2);

        const tractor1 = harvestIntervalMs(new Map([['conquest:mining_tractor', { count: 1 }]]), 1);
        const tractor4 = harvestIntervalMs(new Map([['conquest:mining_tractor', { count: 4 }]]), 1);
        expect(tractor1).toBeLessThan(base);
        expect(tractor4).toBeLessThan(tractor1);
    });

    it('halts planetary harvesting cleanly when the harvesting ship dies', async () => {
        const world = new World('harvest-death-halt');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, { time: 5_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        world.resources.set(RealmModeResource, 'ffa_mega');
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(PlanetaryHarvestPlugin);

        const state = createInitialPlayerState();
        state.gameMode = 'ffa_mega';
        const ship = new Entity('miner')
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(PlayerStateComponent, state)
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            })
            .addComponent(HarvestRequestComponent, { active: true, planetId: 'conquest:moon_luna', sequence: 1 })
            .addComponent(HarvestBeamStateComponent, {
                active: true,
                planetId: 'conquest:moon_luna',
                planetUuid: 'luna',
                commodity: 'Refined Metal',
                rarity: 'common',
                progress: 0.5,
            })
            .addComponent(PlayerDeathComponent, { wreckPosition: [0, 0], visualFallbackAt: 6_000, respawnAt: 7_000 });
        world.entities.set('miner', ship);
        world.step();

        expect(ship.components.has(HarvestBeamStateComponent)).toBeFalse();
        // Even after respawn clears PlayerDeathComponent with stale sequence=1, harvesting stays halted!
        ship.components.delete(PlayerDeathComponent);
        world.step();
        expect(ship.components.has(HarvestBeamStateComponent)).toBeFalse();
    });

    it('prevents Hangar auto-burn on ammo refills, cheap utilities, and zero-credit ship trade-downs', () => {
        const hangar = {
            'nova:128': {
                'Helium-3 Isotope': 10,
                'Platinum-Group Metals': 10,
                'Metallic Hydrogen': 10,
                'Superconducting Lattice': 10,
                'Exotic Matter': 10,
            },
        };
        // Ammo refill must never burn rares even if expensive
        const ammoOutfit = { ...getDefaultOutfitData(), id: 'nova:135', name: 'IR Missile', price: 30_000 };
        expect(computeOutfitHangarDiscount(ammoOutfit, hangar, 'nova:128', { isAmmo: true })).toBeUndefined();

        // Cheap utility (<20k cr / <5k savings) must never burn Helium-3
        const cheapUtil = { ...getDefaultOutfitData(), id: 'nova:160', name: 'Fuel Tank', price: 8_000 };
        expect(computeOutfitHangarDiscount(cheapUtil, hangar, 'nova:128')).toBeUndefined();

        // Legitimate 40,000 cr weapon still gets a discount
        const weapon = {
            ...getDefaultOutfitData(),
            id: 'nova:130',
            name: 'Heavy Blaster',
            price: 40_000,
            weapons: { 'nova:130': 1 },
        };
        const discount = computeOutfitHangarDiscount(weapon, hangar, 'nova:128');
        expect(discount).toBeDefined();
        expect(discount!.savedCredits).toBeGreaterThanOrEqual(5_000);

        // Zero-credit ship trade-down (tradeInValue >= ship cost) must never burn rares
        const shuttle = { id: 'nova:128', name: 'Shuttle', cost: 40_000 };
        expect(computeShipHangarDiscount(shuttle, hangar, 'nova:128', 200_000)).toBeUndefined();
        expect(getHangarDiscountHintForShip(shuttle, hangar, 'nova:128', 200_000)).toBeUndefined();

        // Genuine upgrade (cost 500k, trade-in 50k) still gets a discount
        const cruiser = { id: 'nova:200', name: 'Destroyer', cost: 500_000 };
        const shipDiscount = computeShipHangarDiscount(cruiser, hangar, 'nova:128', 50_000);
        expect(shipDiscount).toBeDefined();
        expect(shipDiscount!.savedCredits).toBeGreaterThan(5_000);
    });

    it('persists non-ammo installedOutfits across PlayerStore reload and blocks Arena outfit injection, grant, and kills spoofing', async () => {
        const gd = new MockGameData();
        const shuttle = { ...getDefaultShipData(), id: 'nova:128', cost: 40_000, outfits: { 'nova:128': 1 }, physics: { ...getDefaultShipData().physics, freeMass: 40 } };
        const carrier = { ...getDefaultShipData(), id: 'nova:143', cost: 500_000, outfits: {} };
        const blaster = { ...getDefaultOutfitData(), id: 'nova:128', price: 10_000, max: 4 };
        const drill = { ...getDefaultOutfitData(), id: 'conquest:seismic_drill', price: 25_000, max: 3, techLevel: 1 };
        const earth = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            canLand: true,
            inhabited: true,
            hasOutfitter: true,
            hasShipyard: true,
            techLevel: 100,
        };
        gd.data.Ship.map.set(shuttle.id, shuttle);
        gd.data.Ship.map.set(carrier.id, carrier);
        gd.data.Outfit.map.set(blaster.id, blaster);
        gd.data.Outfit.map.set(drill.id, drill);
        gd.data.Planet.map.set(earth.id, earth);
        gd.data.System.map.set('nova:130', { ...getDefaultSystemData(), id: 'nova:130', planets: [earth.id] });

        const storePath = path.join(tmpDir, 'outfits-persist.json');
        const store1 = new PlayerStore(storePath);
        stores.push(store1);
        const token = 'arena-pilot-1';
        const initial = createInitialPlayerState();
        initial.gameMode = 'ffa_mega';
        initial.shipId = shuttle.id;
        initial.credits = 200_000;
        initial.currentSystem = 'nova:130';
        await store1.save(token, toPersistentPlayerState(initial));

        const ledger1 = new CombatLedger(store1, gd);
        await ledger1.ready;
        const auth1 = await ledger1.get(token);
        await ledger1.transact(token, { action: 'open', planet: earth.id, revision: auth1.balance.revision, state: auth1.state });
        const buyReceipt = await ledger1.transact(token, {
            action: 'buy',
            planet: earth.id,
            item: drill.id,
            revision: auth1.balance.revision,
            state: auth1.state,
        });
        expect(buyReceipt.installedOutfits?.['conquest:seismic_drill']).toBe(1);

        // Action 'grant' is strictly blocked in Arena mode
        await expectAsync(ledger1.transact(token, {
            action: 'grant',
            planet: earth.id,
            item: carrier.id,
            source: { kind: 'outfit', id: blaster.id },
            revision: auth1.balance.revision,
            state: auth1.state,
        })).toBeRejectedWithError(/unavailable in Arena/i);
        await store1.flush();

        // Reload fresh PlayerStore + CombatLedger from disk (simulates browser refresh / server restart)
        const store2 = new PlayerStore(storePath);
        stores.push(store2);
        const ledger2 = new CombatLedger(store2, gd);
        await ledger2.ready;
        const auth2 = await ledger2.get(token);
        expect(auth2.installedOutfits.get('conquest:seismic_drill')).toBe(1);

        // Unowned outfit injection and kills spoofing are both blocked in Arena
        const ent = new Entity('p1')
            .addComponent(CombatAuthorityComponent, auth2)
            .addComponent(OutfitsStateComponent, outfitsStateFromRecord({ 'nova:128': 1, 'conquest:seismic_drill': 1 }))
            .addComponent(PlayerStateComponent, auth2.state);
        const ctx = {
            owner: 'peer-1',
            source: 'peer-1',
            localUuid: 'server',
            localIsAdmin: true,
            peerIsAdmin: false,
            localEntity: ent,
        };
        const hackedOutfits = outfitsStateFromRecord({ 'nova:128': 1, 'conquest:seismic_drill': 1, 'conquest:hacked_gun': 9 });
        const mergedOutfits = mergeCombatOutfits(ent.components.get(OutfitsStateComponent)!, hackedOutfits, ctx);
        expect(mergedOutfits.has('conquest:hacked_gun')).toBeFalse();
        expect(mergedOutfits.get('conquest:seismic_drill')?.count).toBe(1);

        const spoofedState = { ...auth2.state, kills: 999 };
        const mergedState = mergeCombatPlayerState(auth2.state, spoofedState, ctx);
        expect(mergedState.kills).toBe(0);
    });

    it('preserves elapsed landed repair across refresh-while-landed via applyLandedRepairOnReconnect', async () => {
        const gd = new MockGameData();
        const shuttle = { ...getDefaultShipData(), id: 'nova:128', outfits: {} };
        gd.data.Ship.map.set(shuttle.id, shuttle);
        const store = new PlayerStore(path.join(tmpDir, 'landed-repair.json'));
        stores.push(store);
        const ledger = new CombatLedger(store, gd);
        await ledger.ready;
        const auth = await ledger.get('tok-landed');
        auth.landed = 'nova:128';
        auth.landedCanRepair = true;
        auth.landedAt = 10_000;
        auth.landedMaxShield = 100;
        auth.landedMaxArmor = 100;
        auth.landedMaxIonization = 100;
        auth.shield = 20;
        auth.armor = 20;
        auth.ionization = 50;

        // After 2 seconds docked (+50% shield/armor, -100% ionization)
        auth.applyLandedRepairOnReconnect(12_000);
        expect(auth.shield).toBeCloseTo(70, 5);
        expect(auth.armor).toBeCloseTo(70, 5);
        expect(auth.ionization).toBe(0);

        // After 10 seconds docked, repair is complete and tracked damage clears
        auth.applyLandedRepairOnReconnect(20_000);
        expect(auth.shield).toBeUndefined();
        expect(auth.armor).toBeUndefined();
        expect(auth.ionization).toBeUndefined();
    });

    it('blocks Arena boarding capture/commandeer, disabling Alien Guardians, and Arena surrender/assistance exploits', async () => {
        const world = new World('arena-exploits-test');
        const gd = new MockGameData();
        world.resources.set(GameDataResource, gd);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, { time: 5_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        world.resources.set(GovernmentRelationResource, new GovernmentRelationStore(gd));
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(BoardingPlugin);
        await world.addPlugin(SurrenderPlugin);
        await world.addPlugin(AssistancePlugin);
        world.addSystem(DisableOnDamageSystem);

        const arenaState = createInitialPlayerState();
        arenaState.gameMode = 'ffa_mega';
        arenaState.fuel = 0; // looks stranded
        const player = new Entity('player')
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(PlayerStateComponent, arenaState)
            .addComponent(ShipDataComponent, getDefaultShipData())
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            })
            .addComponent(BoardingRequestComponent, { target: 'bot-1', sequence: 1, action: 'capture' })
            .addComponent(SurrenderRequestComponent, { target: 'bot-1', sequence: 1 })
            .addComponent(AssistanceRequestComponent, { helper: 'bot-1', sequence: 1, action: 'request' as const });

        const bot = new Entity('bot-1')
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(NpcAIComponent, undefined)
            .addComponent(ConquestBotComponent, {
                callsign: 'Bot',
                factionGovt: FEDERATION_GOVT,
                homeSystem: 'nova:130',
                mode: 'gather' as const,
                tier: 1,
                gatheredCredits: 0,
                lastModeSwitchAt: 0,
                upgradePending: false,
            })
            .addComponent(DisabledComponent, true)
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(ShipDataComponent, getDefaultShipData())
            .addComponent(MovementStateComponent, {
                position: new Position(80, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            })
            .addComponent(MovementPhysicsComponent, {
                acceleration: 100,
                maxVelocity: 300,
                turnRate: 3,
                movementType: MovementType.INERTIAL,
            });

        const guardian = new Entity('guardian-1')
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(ShipComponent, { id: 'nova:200' })
            .addComponent(AlienGuardianComponent, { tier: 8, bountyCredits: 150_000, callsign: 'Void Wraith' })
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 100, recharge: 0 }))
            .addComponent(MovementStateComponent, {
                position: new Position(500, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            })
            .addComponent(MovementPhysicsComponent, {
                acceleration: 100,
                maxVelocity: 300,
                turnRate: 3,
                movementType: MovementType.INERTIAL,
            });

        world.entities.set('player', player);
        world.entities.set('bot-1', bot);
        world.entities.set('guardian-1', guardian);
        world.step();

        expect(player.components.get(BoardingOutcomeComponent)?.resisted).toBeTrue();
        expect(world.entities.has('bot-1')).toBeTrue();
        expect(player.components.get(SurrenderOutcomeComponent)?.status).toBe('rejected');
        expect(player.components.get(AssistanceOutcomeComponent)?.phase).toBe('failed');

        // AlienGuardian refuses to enter Disabled state when armor drops below 33%
        world.emitNow(AppliedDamageEvent, { shield: 0, armor: 20, damager: 'player' }, ['guardian-1']);
        expect(guardian.components.has(DisabledComponent)).toBeFalse();
    });

    it('validates CloakStateComponent merge on server and drains CombatAuthority fuel via CloakEnergyDrainSystem', async () => {
        const policy = replicationPolicies.get(CloakStateComponent.name)!;
        expect(policy.merge).toBeDefined();

        const noCloakShip = new Entity('cheater')
            .addComponent(OutfitsStateComponent, outfitsStateFromRecord({ 'nova:128': 1 }))
            .addComponent(CloakDeviceComponent, { canCloak: false })
            .addComponent(PlayerStateComponent, createInitialPlayerState());
        const mergedFake = policy.merge!(
            { cloaked: false, transitionStartedAt: 0, alpha: 1 },
            { cloaked: true, transitionStartedAt: 100, alpha: 0.12 },
            {
                source: 'peer-1',
                peerIsAdmin: false,
                localUuid: 'server',
                localIsAdmin: true,
                owner: 'peer-1',
                localEntity: noCloakShip,
            },
        ) as { cloaked: boolean; alpha: number };
        expect(mergedFake.cloaked).toBeFalse();
        expect(mergedFake.alpha).toBe(1);

        // Server drain debits CombatAuthority.balance.fuel and collapses cloak at 0
        const gd = new MockGameData();
        gd.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128', outfits: {} });
        const store = new PlayerStore(path.join(tmpDir, 'cloak-drain.json'));
        stores.push(store);
        const ledger = new CombatLedger(store, gd);
        await ledger.ready;
        const auth = await ledger.get('cloak-tok');
        auth.balance.fuel = 3;
        auth.commit();

        const world = new World('cloak-auth-drain');
        const time = { time: 1_000, delta_ms: 1_000, delta_s: 1, frame: 1 };
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, time);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(CloakingPlugin);

        const cloaked = new Entity('cloak-ship')
            .addComponent(CombatAuthorityComponent, auth)
            .addComponent(PlayerStateComponent, auth.state)
            .addComponent(CloakDeviceComponent, { canCloak: true })
            .addComponent(CloakStateComponent, { cloaked: true, transitionStartedAt: 0, alpha: 0.12 });
        world.entities.set('cloak-ship', cloaked);
        world.step();
        expect(auth.balance.fuel).toBe(1);
        expect(cloaked.components.get(CloakStateComponent)?.cloaked).toBeTrue();

        time.time = 2_000;
        world.step();
        expect(auth.balance.fuel).toBe(0);
        expect(cloaked.components.get(CloakStateComponent)?.cloaked).toBeFalse();
    });

    it('rejects implausible fireFromPose rotations and velocities while accepting normal predicted shots', async () => {
        const gd = new MockGameData();
        const fixedWeapon = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:128',
            guidance: 'unguided' as const,
            accuracy: 2,
            shotSpeed: 600,
        };
        const turretWeapon = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:131',
            guidance: 'turret' as const,
            accuracy: 0,
            shotSpeed: 600,
            turretBlindSpots: { front: false, side: false, back: true },
        };
        gd.data.Weapon.map.set(fixedWeapon.id, fixedWeapon);
        gd.data.Weapon.map.set(turretWeapon.id, turretWeapon);

        const world = new World('fire-pose-validation');
        world.resources.set(GameDataResource, gd);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(EntityBudgetPlugin);
        await world.addPlugin(FireWeaponPlugin);
        await world.addPlugin(ProjectilePlugin);

        const ship = new Entity('shooter')
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(100, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            })
            .addComponent(MovementPhysicsComponent, {
                acceleration: 300,
                maxVelocity: 400,
                turnRate: 3,
                movementType: MovementType.INERTIAL,
            })
            .addComponent(
                (await import('./animation_plugin')).AnimationComponent,
                getDefaultShipData().animation,
            );
        world.entities.set('shooter', ship);
        const entries = world.resources.get(WeaponEntries)!;
        const fixed = (await entries.get(fixedWeapon.id))!;
        const turret = (await entries.get(turretWeapon.id))!;

        // Valid forward shot passes
        expect(fixed.fireFromPose('shooter', {
            seed: 1, exitIndex: 0, at: 960,
            position: new Position(10, 0), rotation: new Angle(0.05),
            sourceVelocity: new Vector(110, 0), inaccuracy: 0.01, entityId: 'shot-ok',
        }, 1_000, 1_000, 400)).toBeDefined();

        // 180-degree backwards aim on fixed forward blaster is rejected
        expect(fixed.fireFromPose('shooter', {
            seed: 2, exitIndex: 0, at: 960,
            position: new Position(0, 0), rotation: new Angle(Math.PI),
            sourceVelocity: new Vector(100, 0), inaccuracy: 0, entityId: 'shot-backwards',
        }, 1_000, 1_000, 400)).toBeUndefined();

        // Absurd forged sourceVelocity is rejected
        expect(fixed.fireFromPose('shooter', {
            seed: 3, exitIndex: 0, at: 960,
            position: new Position(0, 0), rotation: new Angle(0),
            sourceVelocity: new Vector(25_000, 0), inaccuracy: 0, entityId: 'shot-fast',
        }, 1_000, 1_000, 400)).toBeUndefined();

        // Turret firing directly into rear blind spot is rejected
        expect(turret.fireFromPose('shooter', {
            seed: 4, exitIndex: 0, at: 960,
            position: new Position(0, 0), rotation: new Angle(Math.PI),
            sourceVelocity: new Vector(100, 0), inaccuracy: 0, entityId: 'shot-blind',
        }, 1_000, 1_000, 400)).toBeUndefined();
    });

    it('holds escort attack-mode fire inside safe orbit, sets server replication policy on escorts, and filters own escorts/wrecks in ChooseTarget', async () => {
        expect(replicationPolicies.get(HiredEscortComponent.name)?.authority).toBe('server');
        expect(replicationPolicies.get(EscortRosterComponent.name)?.authority).toBe('server');

        // EscortDefenseSystem in attack mode must NOT target a safe-orbit victim
        const world = new World('escort-safe-attack');
        const protState = createArenaProtectionState();
        protState.inhabitedPorts.push({ id: 'nova:128', name: 'Earth', x: 0, y: 0 });
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, { time: 5_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        world.resources.set(ArenaProtectionStateResource, protState);
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.addSystem(EscortDefenseSystem);

        const ownerState = createInitialPlayerState();
        ownerState.gameMode = 'ffa_mega';
        const owner = new Entity('owner')
            .addComponent(PlayerStateComponent, ownerState)
            .addComponent(EscortOrderComponent, { mode: 'attack', targetUuid: 'victim', sequence: 1 })
            .addComponent(MovementStateComponent, {
                position: new Position(500, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
                turning: 0, turnBack: false, accelerating: 0,
            });
        const escort = new Entity('escort')
            .addComponent(HiredEscortComponent, { ownerUuid: 'owner', contractId: 'c1', slot: 0 })
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(MovementStateComponent, {
                position: new Position(480, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
                turning: 0, turnBack: false, accelerating: 0,
            });
        const victim = new Entity('victim')
            .addComponent(ArenaProtectionComponent, { spawnProtected: false, safeOrbit: true })
            .addComponent(MovementStateComponent, {
                position: new Position(50, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
                turning: 0, turnBack: false, accelerating: 0,
            });
        world.entities.set('owner', owner);
        world.entities.set('escort', escort);
        world.entities.set('victim', victim);
        world.step();
        expect(escort.components.get(TargetComponent)?.target).toBeUndefined();

        // ChooseTargetSystem skips own hired escorts and dying ships
        const tWorld = new World('target-filter');
        await tWorld.addPlugin(DeltaPlugin);
        await tWorld.addPlugin(TargetPlugin);
        const me = new Entity('me')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
                turning: 0, turnBack: false, accelerating: 0,
            });
        const myEscort = new Entity('my-escort')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(HiredEscortComponent, { ownerUuid: 'me', contractId: 'c1', slot: 0 })
            .addComponent(MovementStateComponent, {
                position: new Position(30, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
                turning: 0, turnBack: false, accelerating: 0,
            });
        const wreck = new Entity('wreck')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(DestructionStartedComponent, true)
            .addComponent(MovementStateComponent, {
                position: new Position(40, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
                turning: 0, turnBack: false, accelerating: 0,
            });
        const enemy = new Entity('enemy')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(MovementStateComponent, {
                position: new Position(200, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
                turning: 0, turnBack: false, accelerating: 0,
            });
        tWorld.entities.set('me', me);
        tWorld.entities.set('my-escort', myEscort);
        tWorld.entities.set('wreck', wreck);
        tWorld.entities.set('enemy', enemy);
        tWorld.step();
        tWorld.emitNow(ControlStateEvent, new Map([['nearestTarget', 'start']]), ['me']);
        expect(me.components.get(TargetComponent)?.target).toBe('enemy');
    });

    it('keeps controls.json collision-free, Outfitter buttons/tabs non-overlapping, volume curve smooth, and hostile-port countdown clear', async () => {
        // 1. Controls collision check
        const controlsPath = path.resolve(process.cwd(), 'nova/settings/controls.json');
        const controls = JSON.parse(await fs.readFile(controlsPath, 'utf8')) as Record<string, unknown>;
        expect(controls.transferEnergy).toBe('KeyU');
        expect(controls.formation).toBe('KeyK');
        expect(controls.defend).toBe('KeyD');
        expect(controls.escorts).toBe('KeyE');

        // 2. Outfitter physical geometry (Button total width = width + 26px caps)
        const CAP_WIDTH = 26;
        const assertRowNonOverlapping = (row: ReadonlyArray<{ x: number; width: number }>) => {
            for (let i = 1; i < row.length; i++) {
                const prevEnd = row[i - 1]!.x + row[i - 1]!.width + CAP_WIDTH;
                expect(row[i]!.x).toBeGreaterThanOrEqual(prevEnd + 4);
            }
        };
        assertRowNonOverlapping([
            OUTFITTER_ACTION_BUTTONS.buy,
            OUTFITTER_ACTION_BUTTONS.sell,
            OUTFITTER_ACTION_BUTTONS.refill,
            OUTFITTER_ACTION_BUTTONS.done,
        ]);
        assertRowNonOverlapping(FULL_FILTER_TABS);
        assertRowNonOverlapping(WEAPON_FILTER_TABS);
        assertRowNonOverlapping(UPGRADE_FILTER_TABS);

        // 3. Perceptual master volume slider curve
        expect(masterVolumeToSliderPercent(DEFAULT_MASTER_VOLUME)).toBe(30);
        expect(sliderPercentToMasterVolume(30)).toBeCloseTo(DEFAULT_MASTER_VOLUME, 5);
        expect(sliderPercentToMasterVolume(50)).toBeCloseTo(0.125, 5);
        expect(sliderPercentToMasterVolume(100)).toBeCloseTo(MAX_SLIDER_MASTER_VOLUME, 5);
        expect(sliderPercentToMasterVolume(0)).toBe(0);

        // 4. Hostile port refusal message includes remaining countdown seconds
        expect(landingResultMessage({
            outcome: 'rejected',
            reason: 'hostile-port',
            planetName: 'Earth',
            remainingSec: 11.2,
        })).toContain('(12s)');
    });

    it('derives chat fromName from the real PlayerStateComponent across live multiplayer worlds', async () => {
        const serverComm = new MockCommunicator('server');
        const senderComm = new MockCommunicator('sender');
        const observerComm = new MockCommunicator('observer');
        const peersMap = new Map([
            ['server', serverComm],
            ['sender', senderComm],
            ['observer', observerComm],
        ]);
        const peerSet = new Set(['server', 'sender', 'observer']);
        for (const c of peersMap.values()) {
            c.mockPeers = peersMap;
            c.peers.current.next(peerSet);
        }

        const server = new World('chat-real-server');
        await server.addPlugin(multiplayer(serverComm));
        server.addComponent(PlayerStateComponent);
        server.singletonEntity.components.get(Comms)!.admins = new Set(['server']);

        const realState = createInitialPlayerState();
        realState.pilotName = 'Commander Real';
        server.entities.set('sender-ship', new Entity('sender-ship')
            .addComponent(MultiplayerData, { owner: 'sender' })
            .addComponent(PlayerStateComponent, realState));

        const observer = new World('chat-real-observer');
        await observer.addPlugin(multiplayer(observerComm));
        observer.singletonEntity.components.get(Comms)!.admins = new Set(['server']);

        const received: Array<{ from: string; fromName: string }> = [];
        observer.addSystem(new System({
            name: 'ObserveRealChat',
            events: [ChatMessageEvent],
            args: [ChatMessageEvent, SingletonComponent] as const,
            step(entry) {
                received.push({ from: entry.from, fromName: entry.fromName });
            },
        }));

        server.singletonEntity.components.get(Comms)!.messages.push({
            source: 'sender',
            message: {
                chat: [{
                    id: 'real-1',
                    from: 'server',
                    fromName: 'Impersonated Admin',
                    to: 'all',
                    text: 'hello space',
                    time: 123,
                    kind: 'chat',
                }],
            },
        });
        server.step();
        observer.step();

        expect(received).toEqual([{ from: 'sender', fromName: 'Commander Real' }]);
    });

    it('blocks forged CloakStateComponent via initial entity state AND fresh delta addition in real multiplayer worlds', async () => {
        const serverComm = new MockCommunicator('server');
        const cheaterComm = new MockCommunicator('cheater');
        const observerComm = new MockCommunicator('observer');
        const peersMap = new Map([
            ['server', serverComm],
            ['cheater', cheaterComm],
            ['observer', observerComm],
        ]);
        const peerSet = new Set(['server', 'cheater', 'observer']);
        for (const c of peersMap.values()) {
            c.mockPeers = peersMap;
            c.peers.current.next(peerSet);
        }

        const gd = new MockGameData();
        gd.data.Outfit.map.set('nova:128', { ...getDefaultOutfitData(), id: 'nova:128', cloak: false });
        gd.data.Outfit.map.set('nova:cloak', { ...getDefaultOutfitData(), id: 'nova:cloak', cloak: true });

        const makeWorld = async (name: string, comm: MockCommunicator, platform: 'node' | 'browser') => {
            const w = new World(name);
            w.resources.set(GameDataResource, gd);
            w.resources.set(PlatformResource, platform);
            w.resources.set(TimeResource, { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
            await w.addPlugin(multiplayer(comm));
            await w.addPlugin(OutfitPlugin);
            await w.addPlugin(CloakingPlugin);
            w.singletonEntity.components.get(Comms)!.admins = new Set(['server']);
            return w;
        };

        const server = await makeWorld('cloak-sec-server', serverComm, 'node');
        const cheater = await makeWorld('cloak-sec-cheater', cheaterComm, 'browser');
        const observer = await makeWorld('cloak-sec-observer', observerComm, 'browser');

        // Case A: Cheater spawns an entity with forged CloakStateComponent in initial message.state
        const cheaterShip = new Entity('cheater-ship')
            .addComponent(MultiplayerData, { owner: 'cheater' })
            .addComponent(OutfitsStateComponent, outfitsStateFromRecord({ 'nova:128': 1 }))
            .addComponent(CloakStateComponent, { cloaked: true, transitionStartedAt: 0, alpha: 0.12 });
        cheater.entities.set('cheater-ship', cheaterShip);

        for (let i = 0; i < 4; i++) {
            cheater.step();
            server.step();
            observer.step();
        }
        const serverShip = server.entities.get('cheater-ship')!;
        expect(serverShip).toBeDefined();
        expect(serverShip.components.get(CloakStateComponent)?.cloaked ?? false).toBeFalse();
        expect(observer.entities.get('cheater-ship')?.components.get(CloakStateComponent)?.cloaked ?? false).toBeFalse();

        // Case B: Cheater on an uncloaked ship WITHOUT CloakStateComponent on server sends a fresh delta adding cloaked=true
        const freshCheater = new Entity('fresh-cheater')
            .addComponent(MultiplayerData, { owner: 'cheater' })
            .addComponent(OutfitsStateComponent, outfitsStateFromRecord({ 'nova:128': 1 }));
        cheater.entities.set('fresh-cheater', freshCheater);
        for (let i = 0; i < 4; i++) {
            cheater.step();
            server.step();
            observer.step();
        }
        const serverFresh = server.entities.get('fresh-cheater')!;
        expect(serverFresh.components.has(CloakStateComponent)).toBeFalse();

        freshCheater.components.set(CloakStateComponent, { cloaked: true, transitionStartedAt: 500, alpha: 0.12 });
        for (let i = 0; i < 4; i++) {
            cheater.step();
            server.step();
            observer.step();
        }
        expect(serverFresh.components.get(CloakStateComponent)?.cloaked).toBeFalse();
        expect(serverFresh.components.get(CloakStateComponent)?.alpha).toBe(1);
        expect(observer.entities.get('fresh-cheater')?.components.get(CloakStateComponent)?.cloaked ?? false).toBeFalse();

        // Case C: Legitimate pilot WITH a cloaking device CAN freshly attach CloakStateComponent and cloak for observers
        const legitShip = new Entity('legit-cloaker')
            .addComponent(MultiplayerData, { owner: 'cheater' })
            .addComponent(OutfitsStateComponent, outfitsStateFromRecord({ 'nova:cloak': 1 }));
        cheater.entities.set('legit-cloaker', legitShip);
        for (let i = 0; i < 4; i++) {
            cheater.step();
            server.step();
            observer.step();
        }
        expect(server.entities.get('legit-cloaker')?.components.get(CloakDeviceComponent)?.canCloak).toBeTrue();
        legitShip.components.set(CloakStateComponent, { cloaked: true, transitionStartedAt: 600, alpha: 0.8 });
        for (let i = 0; i < 4; i++) {
            cheater.step();
            server.step();
            observer.step();
        }
        expect(server.entities.get('legit-cloaker')?.components.get(CloakStateComponent)?.cloaked).toBeTrue();
        expect(observer.entities.get('legit-cloaker')?.components.get(CloakStateComponent)?.cloaked).toBeTrue();

        // Case D: Fail-closed when modified client omits OutfitsStateComponent completely on initial spawn
        const noOutfitsCheater = new Entity('no-outfits-cheater')
            .addComponent(MultiplayerData, { owner: 'cheater' })
            .addComponent(CloakStateComponent, { cloaked: true, transitionStartedAt: 0, alpha: 0.12 });
        cheater.entities.set('no-outfits-cheater', noOutfitsCheater);
        for (let i = 0; i < 4; i++) {
            cheater.step();
            server.step();
            observer.step();
        }
        expect(server.entities.get('no-outfits-cheater')?.components.get(CloakStateComponent)?.cloaked).toBeFalse();
        expect(server.entities.get('no-outfits-cheater')?.components.get(CloakStateComponent)?.alpha).toBe(1);
        expect(observer.entities.get('no-outfits-cheater')?.components.get(CloakStateComponent)?.cloaked ?? false).toBeFalse();
    });

    it('preserves OutfitsStateComponent map identity on Arena ammo shots, projects kills/installedOutfits, and persists consumed Escape Pods & Arena kills across reload', async () => {
        const gd = new MockGameData();
        const missileWeapon = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:134',
            ammoType: ['outfit', 'nova:135'] as ['outfit', string],
        };
        const launcher = { ...getDefaultOutfitData(), id: 'nova:134', weapons: { 'nova:134': 1 } };
        const ammo = { ...getDefaultOutfitData(), id: 'nova:135', max: 20 };
        const pod = { ...getDefaultOutfitData(), id: 'nova:219', name: 'Escape Pod', escapePod: true, max: 1 };
        const shuttle = {
            ...getDefaultShipData(),
            id: 'nova:128',
            outfits: { 'nova:134': 1, 'nova:135': 5 },
        };
        gd.data.Weapon.map.set(missileWeapon.id, missileWeapon);
        gd.data.Outfit.map.set(launcher.id, launcher);
        gd.data.Outfit.map.set(ammo.id, ammo);
        gd.data.Outfit.map.set(pod.id, pod);
        gd.data.Ship.map.set(shuttle.id, shuttle);

        const storePath = path.join(tmpDir, 'arena-ammo-pod-kills.json');
        const store1 = new PlayerStore(storePath);
        stores.push(store1);
        const token = 'pilot-ammo-pod';
        const initial = createInitialPlayerState();
        initial.gameMode = 'ffa_mega';
        initial.shipId = shuttle.id;
        initial.installedOutfits = { 'nova:134': 1, 'nova:219': 1 };
        await store1.save(token, toPersistentPlayerState(initial));

        const ledger1 = new CombatLedger(store1, gd);
        await ledger1.ready;
        const auth1 = await ledger1.get(token);
        auth1.state.kills = 7;
        auth1.commit();

        const outfitsMap = outfitsStateFromRecord({ 'nova:134': 1, 'nova:135': 5, 'nova:219': 1 });
        const playerEntity = new Entity('p-ammo')
            .addComponent(CombatAuthorityComponent, auth1)
            .addComponent(OutfitsStateComponent, outfitsMap)
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(ShipComponent, { id: shuttle.id })
            .addComponent(MovementStateComponent, {
                position: new Position(500, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        auth1.project(playerEntity);

        // 1. Firing a missile in Arena mutates OutfitsStateComponent in-place (preserving Map identity!)
        const beforeRef = playerEntity.components.get(OutfitsStateComponent)!;
        expect(consumeShot(playerEntity, ['outfit', 'nova:135'])).toBeTrue();
        const afterRef = playerEntity.components.get(OutfitsStateComponent)!;
        expect(Object.is(beforeRef, afterRef)).toBeTrue();
        expect(afterRef.get('nova:135')?.count).toBe(4);
        // Kills & installedOutfits projected onto live PlayerStateComponent
        expect(playerEntity.components.get(PlayerStateComponent)?.kills).toBe(7);
        expect(playerEntity.components.get(PlayerStateComponent)?.installedOutfits?.['nova:219']).toBe(1);

        // 2. Consuming Arena Escape Pod commits immediately and stays gone across PlayerStore reload
        const deathWorld = new World('escape-pod-durability');
        deathWorld.resources.set(GameDataResource, gd);
        deathWorld.resources.set(PlatformResource, 'node');
        deathWorld.resources.set(TimeResource, { time: 10_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        await deathWorld.addPlugin(DeltaPlugin);
        await deathWorld.addPlugin(DeathPlugin);
        playerEntity.components.set(PlayerDeathComponent, {
            wreckPosition: [500, 0],
            visualFallbackAt: 8_000,
            messageAt: 8_000,
            respawnAt: 9_000,
            outcome: 'escaped',
            escapePodOutfitId: 'nova:219',
        });
        deathWorld.entities.set('p-ammo', playerEntity);
        deathWorld.step();
        expect(auth1.installedOutfits.has('nova:219')).toBeFalse();
        await store1.flush();

        // Reload from disk: Escape Pod stays consumed, kills=7 persisted, and snapshot restore cannot inflate kills!
        const store2 = new PlayerStore(storePath);
        stores.push(store2);
        const reloaded = await store2.get(token);
        expect(reloaded?.installedOutfits?.['nova:219']).toBeUndefined();
        expect(reloaded?.kills).toBe(7);

        const forgedSnap = { ...toPersistentPlayerState(reloaded!), kills: 999 };
        const snap = await store2.archiveSnapshot(token, forgedSnap, undefined, 'manual');
        const restored = await store2.restoreSnapshot(token, snap.id);
        expect(restored?.kills).toBe(7);
    });

    it('accepts high-agility fighter turns, inertialess velocity reversals, and lead-aimed quadrant shots in fireFromPose', async () => {
        const gd = new MockGameData();
        const fixedWeapon = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:128',
            guidance: 'unguided' as const,
            accuracy: 2,
            shotSpeed: 600,
        };
        const frontQuad = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:132',
            guidance: 'frontQuadrant' as const,
            accuracy: 0,
            shotSpeed: 400,
        };
        gd.data.Weapon.map.set(fixedWeapon.id, fixedWeapon);
        gd.data.Weapon.map.set(frontQuad.id, frontQuad);

        const world = new World('fire-pose-agility');
        world.resources.set(GameDataResource, gd);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(EntityBudgetPlugin);
        await world.addPlugin(FireWeaponPlugin);
        await world.addPlugin(ProjectilePlugin);

        const fighter = new Entity('agile-fighter')
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(650, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            })
            .addComponent(MovementPhysicsComponent, {
                acceleration: 500,
                maxVelocity: 700,
                turnRate: 8,
                movementType: MovementType.INERTIALESS,
            })
            .addComponent(
                (await import('./animation_plugin')).AnimationComponent,
                getDefaultShipData().animation,
            );
        world.entities.set('agile-fighter', fighter);
        const entries = world.resources.get(WeaponEntries)!;
        const fixed = (await entries.get(fixedWeapon.id))!;
        const quad = (await entries.get(frontQuad.id))!;

        // 1. High-agility player fighter at 200ms latency turning ~105 deg + inertialess full reversal (+650 -> -650)
        expect(fixed.fireFromPose('agile-fighter', {
            seed: 10, exitIndex: 0, at: 800,
            position: new Position(40, 0), rotation: new Angle(1.83),
            sourceVelocity: new Vector(-650, 0), inaccuracy: 0, entityId: 'shot-agile-rev',
        }, 1_000, 1_000, 400)).toBeDefined();

        // 2. Lead-aimed frontQuadrant shot at ~70 deg off nose passes
        expect(quad.fireFromPose('agile-fighter', {
            seed: 11, exitIndex: 0, at: 960,
            position: new Position(0, 0), rotation: new Angle(1.22),
            sourceVelocity: new Vector(650, 0), inaccuracy: 0, entityId: 'shot-quad-lead',
        }, 1_000, 1_000, 400)).toBeDefined();
    });

    it('flushes only authority-attached pilots during graceful shutdown without clobbering pre-authority arrivals', async () => {
        const gd = new MockGameData();
        gd.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128', outfits: {} });
        const store = new PlayerStore(path.join(tmpDir, 'shutdown-flush.json'));
        stores.push(store);

        const goodState = createInitialPlayerState();
        goodState.pilotName = 'Authorized Pilot';
        goodState.currentSystem = 'nova:130';
        await store.save('tok-good', toPersistentPlayerState(goodState));
        store.bindPeer('peer-good', 'tok-good');

        const unauthSaved = createInitialPlayerState();
        unauthSaved.pilotName = 'Persisted Story Pilot';
        unauthSaved.credits = 500_000;
        await store.save('tok-unauth', toPersistentPlayerState(unauthSaved));
        store.bindPeer('peer-unauth', 'tok-unauth');

        const ledger = new CombatLedger(store, gd);
        await ledger.ready;
        const goodAuth = await ledger.get('tok-good');
        goodAuth.state.currentSystem = 'nova:129';

        const rootWorld = new World('root');
        const roomWorld = new World('room-sol');
        const goodEnt = new Entity('p-good')
            .addComponent(MultiplayerData, { owner: 'peer-good' })
            .addComponent(CombatAuthorityComponent, goodAuth)
            .addComponent(PlayerStateComponent, { ...goodAuth.state, currentSystem: 'nova:129' });
        const unauthArrival = createInitialPlayerState();
        unauthArrival.pilotName = 'Corrupted Unvalidated Arrival';
        unauthArrival.credits = 1;
        const unauthEnt = new Entity('p-unauth')
            .addComponent(MultiplayerData, { owner: 'peer-unauth' })
            .addComponent(PlayerStateComponent, unauthArrival);
        roomWorld.entities.set('p-good', goodEnt);
        roomWorld.entities.set('p-unauth', unauthEnt);
        rootWorld.entities.set('room-sol', new Entity('room-sol').addComponent(SystemComponent, roomWorld));

        await flushOnlinePilotsForShutdown(rootWorld, store);
        await store.flush();

        expect((await store.get('tok-good'))?.currentSystem).toBe('nova:129');
        expect((await store.get('tok-unauth'))?.pilotName).toBe('Persisted Story Pilot');
        expect((await store.get('tok-unauth'))?.credits).toBe(500_000);
    });
});

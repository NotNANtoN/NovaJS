import 'jasmine';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { MovementPlugin, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData, ShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { formatConquestHudSnapshot, resolvePilotShipClassName } from '../display/conquest_hud';
import { formatAuxTacticalPanel } from '../display/status_bar_content';
import { isRight } from 'nova_ecs/either';
import { CloakStateComponent } from './cloak_state';
import { CombatLedger } from './combat_resources';
import {
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_SOL_SYSTEM,
    ConquestBotComponent,
    ConquestBotState,
    estimateHullCombatTier,
    FEDERATION_GOVT,
} from './conquest_config';
import {
    CONQUEST_STATE_ENTITY_UUID,
    ConquestMatchController,
    ConquestMatchControllerResource,
    ConquestWorldStateCodec,
    ConquestWorldStateComponent,
    PersistedArenaRealmStateCodec,
} from './conquest_match';
import { ConquestMatchSystem } from './conquest/match_loop';
import { ConquestRuntimeResource, createConquestRuntimeState } from './conquest/runtime';
import {
    computeArenaHullValuation,
    computeArenaKillBounty,
    ConquestSalvageDropSystem,
} from './conquest/salvage';
import {
    DamagedEvent,
    DeathEvent,
    DeathPlugin,
    ExplodingComponent,
    LastAttackerComponent,
    PlayerDeathComponent,
} from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { createEntityBudget, EntityBudgetResource } from './entity_budget';
import { HiredEscortComponent, OwnerComponent } from './fleet_lineage';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import {
    AlienGuardianComponent,
    AlienGuardianDeathSystem,
} from './mega_system_plugin';
import { resolveMegaSystemOrbitPositions } from './mega_system_layout';
import { OutfitsStateComponent } from './outfit_plugin';
import { PlatformResource } from './platform_plugin';
import {
    createInitialPlayerState,
    PlayerStateComponent,
    PlayerStorePort,
    PlayerStoreResource,
} from './player_state';
import { PlayerShipSelector } from './player_ship_plugin';
import { RealmModeResource } from './realm';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import { Stat } from './stat';
import { SystemIdResource } from './system_id_resource';
import { OreComponent } from './asteroid_plugin';

function makeShipData(id: string, name: string, cost: number, deathDelay = 1): ShipData {
    return {
        id,
        name,
        cost,
        deathDelay,
        outfits: {},
        physics: {
            shield: 200,
            shieldRecharge: 0,
            armor: 200,
            armorRecharge: 0,
            energy: 200,
            energyRecharge: 10,
            ionization: 100,
            deionize: 1,
            mass: 50,
            freeMass: 20,
            acceleration: 300,
            maxVelocity: 300,
            turnRate: 3,
            cargoSpace: 20,
            fuelCapacity: 200,
        },
        animation: { id: 'anim:1', images: {} },
    } as unknown as ShipData;
}

function movAt(x: number, y: number) {
    return {
        position: new Position(x, y),
        velocity: new Vector(0, 0),
        rotation: new Angle(0),
        accelerating: 0,
        turning: 0,
        turnBack: false,
    };
}

function makeBotState(overrides: Partial<ConquestBotState> = {}): ConquestBotState {
    return {
        botId: 'ffa-0',
        callsign: 'Capt. Vance',
        factionGovt: FEDERATION_GOVT,
        homeSystem: CONQUEST_SOL_SYSTEM,
        archetype: 'interceptor',
        personality: 'raider',
        tier: 3,
        gatheredCredits: 0,
        mode: 'attack',
        lastModeSwitchAt: 0,
        upgradePending: false,
        ...overrides,
    };
}

describe('Leaderboard & Bounty accuracy', () => {
    it('awards calibrated combat bounties and heavy salvage for 0-cost Vell-os and 1-credit exotic hulls while preserving retail costs', () => {
        // Retail priced ships keep exact 35% of retail cost (floor 4,500)
        expect(computeArenaKillBounty('nova:128', { cost: 10_000 })).toBe(4_500);
        expect(computeArenaKillBounty('nova:141', { cost: 2_000_000 })).toBe(700_000);
        expect(computeArenaKillBounty('nova:143', { cost: 12_000_000 })).toBe(4_200_000);

        // Combat tiers must be derived directly from SHIP_COMBAT_TIER_BY_ID (no fabricated victimTier!)
        expect(estimateHullCombatTier('nova:173')).toBe(4);
        expect(estimateHullCombatTier('nova:174')).toBe(6);
        expect(estimateHullCombatTier('nova:175')).toBe(7);
        expect(estimateHullCombatTier('nova:383')).toBe(7);
        expect(estimateHullCombatTier('nova:168')).toBe(7);
        expect(estimateHullCombatTier('nova:169')).toBe(5);
        expect(estimateHullCombatTier('nova:170')).toBe(3);
        expect(estimateHullCombatTier('nova:171')).toBe(7);
        expect(estimateHullCombatTier('nova:176')).toBe(7);

        // 0-cost Vell-os psychic hulls must NOT fall back to 4,500 cr Shuttle floor!
        expect(computeArenaHullValuation('nova:173', { cost: 0 })).toBe(600_000);
        expect(computeArenaKillBounty('nova:173', { cost: 0 })).toBe(210_000);
        expect(computeArenaHullValuation('nova:174', { cost: 0 })).toBe(2_000_000);
        expect(computeArenaKillBounty('nova:174', { cost: 0 })).toBe(700_000);
        expect(computeArenaHullValuation('nova:175', { cost: 0 })).toBe(5_000_000);
        expect(computeArenaKillBounty('nova:175', { cost: 0 })).toBe(1_750_000);
        expect(computeArenaKillBounty('nova:383', { cost: 0 })).toBe(1_750_000);

        // 1-credit exotic hulls (Wraith/Hyperioid/Krypt Pod) derive valuation from real hull tier
        expect(computeArenaKillBounty('nova:168', { cost: 1 })).toBe(1_750_000);
        expect(computeArenaKillBounty('nova:169', { cost: 1 })).toBe(420_000);
        expect(computeArenaKillBounty('nova:170', { cost: 1 })).toBe(105_000);
        expect(computeArenaKillBounty('nova:171', { cost: 1 })).toBe(1_750_000);
        expect(computeArenaKillBounty('nova:176', { cost: 1 })).toBe(1_750_000);
    });

    it('blocks own-fleet kill/bounty/War-Score farming when destroying own bay fighter or hired escort', async () => {
        for (const mode of ['ffa_mega', 'conquest'] as const) {
            const controller = new ConquestMatchController({ ruleset: mode }, 1_000);
            const world = new World(`own-fleet-anti-farm-${mode}`);
            world.resources.set(PlatformResource, 'node');
            world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
            world.resources.set(RealmModeResource, mode);
            world.resources.set(ConquestMatchControllerResource, controller);
            world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
            await world.addPlugin(TimePlugin);
            world.addSystem(ConquestSalvageDropSystem);

            const playerState = createInitialPlayerState();
            playerState.pilotName = 'Exploit Tester';
            playerState.gameMode = mode;
            playerState.conquestFaction = 'federation';
            playerState.credits = 25_000;
            playerState.kills = 0;

            const flagship = new Entity('flagship')
                .addComponent(MultiplayerData, { owner: 'peer-farmer' })
                .addComponent(MovementStateComponent, movAt(0, 0))
                .addComponent(ShipComponent, { id: 'nova:175' })
                .addComponent(PlayerStateComponent, playerState);
            world.entities.set('flagship', flagship);

            // Own Create Dart bay fighter (0-cost nova:173 valued at 600k / 210k bounty)
            const bayFighter = new Entity('own-bay-dart')
                .addComponent(MultiplayerData, { owner: 'server' })
                .addComponent(MovementStateComponent, movAt(40, 0))
                .addComponent(ShipComponent, { id: 'nova:173' })
                .addComponent(ShipDataComponent, makeShipData('nova:173', 'Vell-os Dart', 0))
                .addComponent(OwnerComponent, { owner: 'flagship' })
                .addComponent(LastAttackerComponent, 'flagship');
            world.entities.set('own-bay-dart', bayFighter);

            // Own hired escort (no OwnerComponent; uses HiredEscortComponent)
            const hiredEscort = new Entity('own-escort')
                .addComponent(MultiplayerData, { owner: 'server' })
                .addComponent(MovementStateComponent, movAt(60, 0))
                .addComponent(ShipComponent, { id: 'nova:141' })
                .addComponent(ShipDataComponent, makeShipData('nova:141', 'Fed Destroyer', 2_000_000))
                .addComponent(HiredEscortComponent, {
                    ownerUuid: 'flagship',
                    contractId: 'esc-1',
                    slot: 0,
                })
                .addComponent(LastAttackerComponent, 'flagship');
            world.entities.set('own-escort', hiredEscort);

            world.resources.get(TimeResource)!.time = 2_000;
            world.emit(DeathEvent, world.resources.get(TimeResource)!, ['own-bay-dart']);
            world.emit(DeathEvent, world.resources.get(TimeResource)!, ['own-escort']);
            world.step();

            expect(playerState.kills).toBe(0);
            expect(playerState.credits).toBe(25_000);
            expect(controller.getState().federationScore).toBe(0);
            expect(controller.getState().topPilots.find(p => p.id === 'peer-farmer')).toBeUndefined();
        }
    });

    it('awards Javelin kill bounty + heavy salvage + fleet-root escort credit through ConquestSalvageDropSystem', async () => {
        const controller = new ConquestMatchController({ ruleset: 'ffa_mega' }, 1_000);
        const world = new World('salvage-bounty-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.resources.set(ConquestMatchControllerResource, controller);
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        await world.addPlugin(TimePlugin);
        world.addSystem(ConquestSalvageDropSystem);

        const humanState = createInitialPlayerState();
        humanState.pilotName = 'Cmdr. Nova';
        humanState.gameMode = 'ffa_mega';
        humanState.credits = 50_000;
        humanState.kills = 0;

        const human = new Entity('human-ship')
            .addComponent(MultiplayerData, { owner: 'peer-human' })
            .addComponent(MovementStateComponent, movAt(0, 0))
            .addComponent(ShipComponent, { id: 'nova:141' })
            .addComponent(PlayerStateComponent, humanState);
        world.entities.set('human-ship', human);

        const escort = new Entity('hired-escort')
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, movAt(25, 0))
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(HiredEscortComponent, {
                ownerUuid: 'human-ship',
                contractId: 'esc-1',
                slot: 0,
            });
        world.entities.set('hired-escort', escort);

        const javelinBot = new Entity('vellos-victim')
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, movAt(100, 0))
            .addComponent(ShipComponent, { id: 'nova:175' })
            .addComponent(ShipDataComponent, makeShipData('nova:175', 'Vell-os Javelin', 0))
            .addComponent(ConquestBotComponent, makeBotState({
                botId: 'ffa-5',
                callsign: 'Psychic Ace',
                tier: 7,
                shipId: 'nova:175',
            }))
            // Killing blow came from the player's hired escort
            .addComponent(LastAttackerComponent, 'hired-escort');
        world.entities.set('vellos-victim', javelinBot);

        world.resources.get(TimeResource)!.time = 5_000;
        world.emit(DeathEvent, world.resources.get(TimeResource)!, ['vellos-victim']);
        world.step();

        expect(humanState.kills).toBe(1);
        expect(humanState.credits).toBe(50_000 + 1_750_000);
        const entry = controller.getState().topPilots.find(p => p.id === 'peer-human');
        expect(entry?.kills).toBe(1);
        expect(entry?.bountyEarned).toBe(1_750_000);
        expect(entry?.shipId).toBe('nova:141');

        // Capital-grade salvage drops (24 tons across 3 chunks = 8t each, not 1t shuttle scraps)
        const ores = [...world.entities.values()]
            .map(e => e.components.get(OreComponent))
            .filter((o): o is NonNullable<typeof o> => Boolean(o));
        const totalSalvageTons = ores.reduce((sum, o) => sum + o.tons, 0);
        expect(totalSalvageTons).toBe(24);
    });

    it('records Alien Guardian kills and bounties on the leaderboard for humans, escorts, and bots', async () => {
        const controller = new ConquestMatchController({ ruleset: 'ffa_mega' }, 1_000);
        const world = new World('guardian-leaderboard-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(ConquestMatchControllerResource, controller);
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        world.resources.set(PlayerStoreResource, {
            getTokenForPeer: (peer: string) => peer === 'peer-1' ? 'tok-1' : undefined,
            getPublicPilotId: (tok: string) => tok === 'tok-1' ? 'pub-pilot-1' : tok,
        } as never);
        await world.addPlugin(TimePlugin);
        world.addSystem(AlienGuardianDeathSystem);

        const humanState = createInitialPlayerState();
        humanState.pilotName = 'Void Hunter';
        humanState.gameMode = 'ffa_mega';
        humanState.credits = 10_000;
        humanState.kills = 0;

        const human = new Entity('human-1')
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(MovementStateComponent, movAt(0, 0))
            .addComponent(ShipComponent, { id: 'nova:162' })
            .addComponent(PlayerStateComponent, humanState);
        world.entities.set('human-1', human);

        const escort = new Entity('escort-1')
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, movAt(10, 0))
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(HiredEscortComponent, {
                ownerUuid: 'human-1',
                contractId: 'esc-1',
                slot: 0,
            });
        world.entities.set('escort-1', escort);

        const guardian1 = new Entity('guardian-1')
            .addComponent(AlienGuardianComponent, { tier: 8, bountyCredits: 180_000, callsign: 'Void Wraith' })
            .addComponent(MovementStateComponent, movAt(100, 0))
            .addComponent(LastAttackerComponent, 'escort-1');
        world.entities.set('guardian-1', guardian1);

        const botState = makeBotState({ botId: 'ffa-2', callsign: 'Bot Slayer', tier: 6, shipId: 'nova:159' });
        const bot = new Entity('bot-ent')
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, movAt(200, 0))
            .addComponent(ShipComponent, { id: 'nova:159' })
            .addComponent(ConquestBotComponent, botState);
        world.entities.set('bot-ent', bot);

        const guardian2 = new Entity('guardian-2')
            .addComponent(AlienGuardianComponent, { tier: 8, bountyCredits: 150_000, callsign: 'Krypt Pod' })
            .addComponent(MovementStateComponent, movAt(300, 0))
            .addComponent(LastAttackerComponent, 'bot-ent');
        world.entities.set('guardian-2', guardian2);

        world.resources.get(TimeResource)!.time = 4_000;
        world.emit(DeathEvent, world.resources.get(TimeResource)!, ['guardian-1']);
        world.emit(DeathEvent, world.resources.get(TimeResource)!, ['guardian-2']);
        world.step();

        // Human credited via fleet root and recorded under stable publicPilotId
        expect(humanState.kills).toBe(1);
        expect(humanState.credits).toBe(190_000);
        const humanStat = controller.getState().topPilots.find(p => p.id === 'pub-pilot-1');
        expect(humanStat).toBeDefined();
        expect(humanStat?.kills).toBe(1);
        expect(humanStat?.bountyEarned).toBe(180_000);
        expect(humanStat?.shipId).toBe('nova:162');

        // Bot also credited & recorded on leaderboard
        expect(botState.gatheredCredits).toBe(150_000);
        const botStat = controller.getState().topPilots.find(p => p.id === 'ffa-2');
        expect(botStat?.kills).toBe(1);
        expect(botStat?.bountyEarned).toBe(150_000);
        expect(botStat?.shipId).toBe('nova:159');
        expect(controller.getState().lastAlert).toContain('[GUARDIAN SLAIN]');
    });

    it('credits a just-docked roster bot when its in-flight missile kills a target after docking', async () => {
        const controller = new ConquestMatchController({ ruleset: 'ffa_mega' }, 1_000);
        const rosterBot = controller.getRoster()[0]!;
        controller.markBotSpawned(rosterBot.botId, CONQUEST_SOL_SYSTEM, 'bot-entity-99', 'nova:141');
        rosterBot.tier = 6;
        const dockedOk = controller.dockRosterBot(
            rosterBot.botId,
            'bot-entity-99',
            {
                planetId: 'nova:128',
                planetName: 'Earth',
                planetPos: [0, 0],
                planetRadius: 100,
                systemId: CONQUEST_SOL_SYSTEM,
                dockedAt: 2_000,
                dockedElapsedMs: 0,
                hullUpgraded: false,
                startHealthRatio: 0.8,
                shieldRatio: 0.8,
                armorRatio: 0.9,
                escapeAfterUndock: false,
                nextMode: 'attack',
                botState: makeBotState({
                    botId: rosterBot.botId,
                    callsign: rosterBot.callsign,
                    tier: 6,
                    gatheredCredits: 10_000,
                    shipId: 'nova:141',
                }),
            },
            'nova:141',
        );
        expect(dockedOk).toBeTrue();

        const world = new World('docked-bot-missile-kill');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.resources.set(ConquestMatchControllerResource, controller);
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        await world.addPlugin(TimePlugin);
        world.addSystem(ConquestSalvageDropSystem);

        // Victim destroyed by in-flight missile whose shooter entity already docked & left world.entities
        const victim = new Entity('victim-1')
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, movAt(500, 0))
            .addComponent(ShipComponent, { id: 'nova:133' })
            .addComponent(ShipDataComponent, makeShipData('nova:133', 'Starbridge', 600_000))
            .addComponent(ConquestBotComponent, makeBotState({ botId: 'ffa-1', callsign: 'Target', tier: 3 }))
            .addComponent(LastAttackerComponent, 'bot-entity-99');
        world.entities.set('victim-1', victim);

        world.resources.get(TimeResource)!.time = 3_000;
        world.emit(DeathEvent, world.resources.get(TimeResource)!, ['victim-1']);
        world.step();

        const expectedBounty = Math.round(600_000 * 0.35);
        expect(rosterBot.gatheredCredits).toBe(10_000 + expectedBounty);
        expect(rosterBot.docked?.botState.gatheredCredits).toBe(10_000 + expectedBounty);
        const stat = controller.getState().topPilots.find(p => p.id === rosterBot.botId);
        expect(stat?.kills).toBe(1);
        expect(stat?.bountyEarned).toBe(expectedBounty);
        expect(stat?.shipId).toBe('nova:141');
    });

    it('prevents corpse-hit kill stealing during explosion window and clears LastAttackerComponent + syncs hull on human respawn', async () => {
        const gameData = new MockGameData();
        const shuttle = makeShipData('nova:128', 'Shuttle', 10_000, 1);
        const carrier = makeShipData('nova:143', 'Fed Carrier', 12_000_000, 2);
        gameData.data.Ship.map.set('nova:128', shuttle);
        gameData.data.Ship.map.set('nova:143', carrier);

        const controller = new ConquestMatchController({ ruleset: 'ffa_mega' }, 1_000);
        const world = new World('corpse-steal-and-respawn-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, gameData);
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.resources.set(ConquestMatchControllerResource, controller);
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(TimePlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(DeathPlugin);
        world.addSystem(ConquestSalvageDropSystem);

        const killerAState = createInitialPlayerState();
        killerAState.pilotName = 'Killer A';
        killerAState.gameMode = 'ffa_mega';
        const killerA = new Entity('killer-a')
            .addComponent(MultiplayerData, { owner: 'peer-a' })
            .addComponent(MovementStateComponent, movAt(0, 0))
            .addComponent(ShipComponent, { id: 'nova:143' })
            .addComponent(PlayerStateComponent, killerAState);
        world.entities.set('killer-a', killerA);

        const thiefCState = createInitialPlayerState();
        thiefCState.pilotName = 'Thief C';
        thiefCState.gameMode = 'ffa_mega';
        const thiefC = new Entity('thief-c')
            .addComponent(MultiplayerData, { owner: 'peer-c' })
            .addComponent(MovementStateComponent, movAt(50, 0))
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(PlayerStateComponent, thiefCState);
        world.entities.set('thief-c', thiefC);

        // Victim is already exploding (DestructionStarted + ExplodingComponent) after Killer A dealt the lethal blow
        const victim = new Entity('victim-carrier')
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, movAt(100, 0))
            .addComponent(ShipComponent, { id: 'nova:143' })
            .addComponent(ShipDataComponent, carrier)
            .addComponent(ShieldComponent, new Stat({ current: 0, max: 200, min: 0, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 0, max: 200, min: 0, recharge: 0 }))
            .addComponent(ConquestBotComponent, makeBotState({ botId: 'ffa-3', callsign: 'Doomed', tier: 7 }))
            .addComponent(LastAttackerComponent, 'killer-a')
            .addComponent(DestructionStartedComponent, true)
            .addComponent(ExplodingComponent, 5_000);
        world.entities.set('victim-carrier', victim);

        // Thief C shoots the already-exploding wreck before ExplodingFinishedSystem fires DeathEvent
        world.resources.get(TimeResource)!.time = 4_000;
        world.emit(DamagedEvent, {
            damage: { shield: 50, armor: 50, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'thief-c',
        }, ['victim-carrier']);
        world.step();

        expect(victim.components.get(LastAttackerComponent)).toBe('killer-a');

        // Explosion finishes -> Killer A (NOT Thief C) gets the kill & 4.2M bounty
        world.resources.get(TimeResource)!.time = 5_100;
        world.step();
        world.step();
        expect(killerAState.kills).toBe(1);
        expect(thiefCState.kills).toBe(0);
        expect(controller.getState().topPilots.find(p => p.id === 'peer-a')?.bountyEarned).toBe(4_200_000);
        expect(controller.getState().topPilots.find(p => p.id === 'peer-c')).toBeUndefined();

        // Now verify human respawn clears LastAttackerComponent and immediately resets leaderboard shipId/tier to Shuttle
        const dyingHumanState = createInitialPlayerState();
        dyingHumanState.pilotName = 'Respawner';
        dyingHumanState.gameMode = 'ffa_mega';
        dyingHumanState.shipId = 'nova:143';
        dyingHumanState.currentSystem = CONQUEST_SOL_SYSTEM;
        dyingHumanState.lastLandedSystem = CONQUEST_SOL_SYSTEM;
        dyingHumanState.lastLandedPosition = [1_500, 0];

        controller.syncPilotShip({
            id: 'peer-respawn',
            name: 'Respawner',
            faction: 'federation',
            tier: 7,
            shipId: 'nova:143',
            systemId: CONQUEST_SOL_SYSTEM,
            isBot: false,
            now: 5_200,
        });
        expect(controller.getState().topPilots.find(p => p.id === 'peer-respawn')?.tier).toBe(7);

        const dyingHuman = new Entity('human-respawn')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MultiplayerData, { owner: 'peer-respawn' })
            .addComponent(MovementStateComponent, movAt(800, 0))
            .addComponent(ShipComponent, { id: 'nova:143' })
            .addComponent(ShipDataComponent, carrier)
            .addComponent(OutfitsStateComponent, new Map())
            .addComponent(ShieldComponent, new Stat({ current: 0, max: 200, min: 0, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 0, max: 200, min: 0, recharge: 0 }))
            .addComponent(PlayerStateComponent, dyingHumanState)
            .addComponent(LastAttackerComponent, 'killer-a')
            .addComponent(PlayerDeathComponent, {
                wreckPosition: [800, 0],
                visualFallbackAt: 5_500,
                outcome: 'escaped',
                messageAt: 5_500,
                respawnAt: 6_000,
            });
        world.entities.set('human-respawn', dyingHuman);

        world.resources.get(TimeResource)!.time = 6_100;
        world.step();

        expect(dyingHuman.components.has(LastAttackerComponent)).toBeFalse();
        const afterRespawn = controller.getState().topPilots.find(p => p.id === 'peer-respawn');
        expect(afterRespawn?.tier).toBe(0);
        expect(afterRespawn?.shipId).toBe('nova:128');
    });

    it('keeps #13..#18 contenders ranked with accurate bounty, totalContenders, and docked multi-faction shipId', () => {
        const controller = new ConquestMatchController({ ruleset: 'ffa_mega' }, 1_000);
        // Seed 16 bots ranked #1..#16 with higher tiers/kills
        for (let i = 0; i < 16; i++) {
            controller.recordKill({
                killerId: `ffa-${i}`,
                killerName: `Bot-${i}`,
                killerFaction: i % 2 === 0 ? 'federation' : 'auroran',
                killerTier: 3 + (i % 5),
                killerShipId: i === 0 ? 'nova:159' : 'nova:141',
                systemId: CONQUEST_SOL_SYSTEM,
                isBot: true,
                victimTier: 4,
                bounty: 300_000 + i * 25_000,
                now: 2_000,
            });
        }
        // Human pilot ranked #17 (below top 12!) with real earned bounty
        controller.recordKill({
            killerId: 'pub-human-17',
            killerName: 'Underdog',
            killerFaction: 'federation',
            killerTier: 1,
            killerShipId: 'nova:173', // Vell-os Dart
            systemId: CONQUEST_SOL_SYSTEM,
            isBot: false,
            victimTier: 2,
            bounty: 85_000,
            now: 2_500,
        });

        const snapshot = controller.toReplicatedSnapshot();
        expect(isRight(ConquestWorldStateCodec.decode(snapshot))).toBeTrue();
        expect(snapshot.totalContenders).toBe(17);
        expect(snapshot.topPilots.length).toBe(17);

        const player = createInitialPlayerState();
        player.pilotName = 'Underdog';
        player.gameMode = 'ffa_mega';
        player.shipId = 'nova:173';
        player.kills = 1;

        // Pass EMPTY liveLookup to prove shipId resolves docked/off-screen hulls accurately!
        const hudSnap = formatConquestHudSnapshot({
            worldState: snapshot,
            playerState: player,
            currentSystemId: CONQUEST_SOL_SYSTEM,
            shipId: 'nova:173',
            localPilotId: 'pub-human-17',
            now: 3_000,
            pilotShips: new Map(),
        });
        expect(hudSnap.totalContenders).toBe(17);
        expect(hudSnap.pilotRank).toBe(17);
        expect(hudSnap.pilotBounty).toBe(85_000);
        // Bot-0 flying Polaris Dragon (nova:159) resolves accurately when docked/off-screen!
        const bot0Row = hudSnap.ffaLeaderboard.find(p => p.id === 'ffa-0');
        expect(bot0Row?.shipClassName).toBe('Polaris Dragon');
        const selfRow = hudSnap.ffaLeaderboard.find(p => p.id === 'pub-human-17');
        expect(selfRow?.shipClassName).toBe('Vell-os Dart');

        // Sidebar aux panel shows exact #17/17 and 85k cr (NOT Unranked / 0 cr!)
        const aux = formatAuxTacticalPanel({
            mode: 'ffa_mega',
            matchNumber: snapshot.matchNumber,
            playerRank: hudSnap.pilotRank,
            totalContenders: hudSnap.totalContenders,
            leaderName: hudSnap.leader?.name,
            kills: player.kills,
            bounty: hudSnap.pilotBounty,
        });
        expect(aux.lines[0]?.text).toContain('#17/17');
        expect(aux.lines[2]?.text).toBe('Bounty: 85k cr');
    });

    it('immediately updates leaderboard on bot death (plain & Escape Pod) and preserves cloaked pilot sync', async () => {
        const controller = new ConquestMatchController({ ruleset: 'ffa_mega' }, 1_000);
        const botA = controller.getRoster()[0]!;
        const botB = controller.getRoster()[1]!;

        // Bot A dies without Escape Pod -> resets to Shuttle immediately
        controller.markBotSpawned(botA.botId, CONQUEST_SOL_SYSTEM, 'ent-a', 'nova:143');
        controller.syncRosterBotProgress(botA.botId, CONQUEST_SOL_SYSTEM, 7, 500_000, 'ent-a', {}, 'nova:143');
        controller.upsertPilot({
            id: botA.botId,
            name: botA.callsign,
            faction: botA.faction,
            tier: 7,
            shipId: 'nova:143',
            systemId: CONQUEST_SOL_SYSTEM,
            isBot: true,
        });
        controller.refreshTopPilots();
        const verBeforeDeath = controller.getVersion();
        controller.markBotDied(botA.botId, 4_000);
        expect(controller.getVersion()).toBeGreaterThan(verBeforeDeath);
        const statA = controller.getState().topPilots.find(p => p.id === botA.botId);
        expect(statA?.tier).toBe(0);
        expect(statA?.shipId).toBe('nova:128');

        // Bot B dies WITH Escape Pod in Vell-os Javelin -> drops to Vell-os Arrow (tier 6) immediately
        controller.markBotSpawned(botB.botId, CONQUEST_SOL_SYSTEM, 'ent-b', 'nova:175');
        controller.syncRosterBotProgress(
            botB.botId,
            CONQUEST_SOL_SYSTEM,
            7,
            900_000,
            'ent-b',
            { 'nova:188': 1 },
            'nova:175',
        );
        controller.upsertPilot({
            id: botB.botId,
            name: botB.callsign,
            faction: botB.faction,
            tier: 7,
            shipId: 'nova:175',
            systemId: CONQUEST_SOL_SYSTEM,
            isBot: true,
        });
        controller.refreshTopPilots();
        controller.markBotDied(botB.botId, 4_100);
        const statB = controller.getState().topPilots.find(p => p.id === botB.botId);
        expect(statB?.tier).toBe(6);
        expect(statB?.shipId).toBe('nova:174');
        expect(resolvePilotShipClassName(statB!).shipName).toBe('Vell-os Arrow');

        // Cloaked human pilot is STILL synced onto the leaderboard by ConquestMatchSystem
        const gameData = new MockGameData();
        const world = new World('cloaked-sync-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, gameData);
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.resources.set(ConquestMatchControllerResource, controller);
        world.resources.set(ConquestRuntimeResource, createConquestRuntimeState());
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        await world.addPlugin(TimePlugin);
        world.addSystem(ConquestMatchSystem);

        const ghostState = createInitialPlayerState();
        ghostState.pilotName = 'Ghost Pilot';
        ghostState.gameMode = 'ffa_mega';
        const ghost = new Entity('ghost-ship')
            .addComponent(MultiplayerData, { owner: 'peer-ghost' })
            .addComponent(MovementStateComponent, movAt(0, 0))
            .addComponent(ShipComponent, { id: 'nova:164' })
            .addComponent(PlayerStateComponent, ghostState)
            .addComponent(CloakStateComponent, { cloaked: true, transitionStartedAt: 0, alpha: 0.1 });
        world.entities.set('ghost-ship', ghost);

        world.resources.get(TimeResource)!.time = 5_000;
        world.step();

        const ghostEntry = controller.getState().topPilots.find(p => p.id === 'peer-ghost');
        expect(ghostEntry).toBeDefined();
        expect(ghostEntry?.shipId).toBe('nova:164');
        expect(ghostEntry?.tier).toBe(8);
    });

    it('reconciles roster & pilotStats kills and backfills shipId cleanly across persistent snapshots', () => {
        const ctrl1 = new ConquestMatchController({ ruleset: 'ffa_mega' }, 1_000);
        const bot = ctrl1.getRoster()[0]!;
        ctrl1.markBotSpawned(bot.botId, CONQUEST_SOL_SYSTEM, 'e-1', 'nova:162');
        ctrl1.syncRosterBotProgress(bot.botId, CONQUEST_SOL_SYSTEM, 7, 100_000, 'e-1', {}, 'nova:162');
        ctrl1.recordKill({
            killerId: bot.botId,
            killerName: bot.callsign,
            killerFaction: bot.faction,
            killerTier: 7,
            killerShipId: 'nova:162',
            systemId: CONQUEST_SOL_SYSTEM,
            isBot: true,
            victimTier: 5,
            bounty: 420_000,
            now: 2_000,
        });

        // Simulate a legacy persisted snapshot missing shipId on pilotStat and drifted roster kills
        const exported = ctrl1.exportPersistentState(3_000);
        expect(isRight(PersistedArenaRealmStateCodec.decode(exported))).toBeTrue();
        const savedStat = exported.pilotStats.find(p => p.id === bot.botId)!;
        delete savedStat.shipId;
        const savedRoster = exported.roster.find(r => r.botId === bot.botId)!;
        savedRoster.kills = 4;

        const ctrl2 = new ConquestMatchController({ ruleset: 'ffa_mega' }, 5_000);
        expect(ctrl2.restorePersistentState(exported, 5_000)).toBeTrue();
        const restoredStat = ctrl2.getState().topPilots.find(p => p.id === bot.botId)!;
        expect(restoredStat.shipId).toBe('nova:162');
        expect(restoredStat.kills).toBe(4);
        expect(ctrl2.getRosterBot(bot.botId)?.kills).toBe(4);
        expect(resolvePilotShipClassName(restoredStat).shipName).toBe('Polaris Scarab');
    });

    it('immediately syncs a human pilot ship purchase onto ConquestMatchController while docked', async () => {
        const gameData = new MockGameData();
        gameData.data.Ship.map.set('nova:128', {
            ...getDefaultShipData(),
            id: 'nova:128',
            name: 'Shuttle',
            cost: 10_000,
            fuelCapacity: 200,
            outfits: {},
        });
        gameData.data.Ship.map.set('nova:141', {
            ...getDefaultShipData(),
            id: 'nova:141',
            name: 'Fed Destroyer',
            cost: 2_000_000,
            fuelCapacity: 400,
            outfits: {},
            displayWeight: 1,
            buyRandom: 100,
            techLevel: 0,
        });
        gameData.data.Planet.map.set('nova:128', {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            canLand: true,
            inhabited: true,
            hasShipyard: true,
            hasOutfitter: true,
            techLevel: 100,
            position: [0, 0],
        });
        gameData.data.System.map.set(CONQUEST_SOL_SYSTEM, {
            ...getDefaultSystemData(),
            id: CONQUEST_SOL_SYSTEM,
            planets: ['nova:128'],
        });

        const initial = createInitialPlayerState();
        initial.pilotName = 'Buyer One';
        initial.gameMode = 'ffa_mega';
        initial.credits = 3_000_000;
        initial.shipId = 'nova:128';
        initial.currentSystem = CONQUEST_SOL_SYSTEM;

        const store = {
            get: async () => ({ ...initial }),
            getPublicPilotId: (token: string) => `pub-${token}`,
            saveCombatResources: () => {},
        } as unknown as PlayerStorePort;

        const controller = new ConquestMatchController({ ruleset: 'ffa_mega' }, 1_000);
        const ledger = new CombatLedger(store, gameData);
        ledger.setArenaMatchController('ffa_mega', controller);

        const authority = await ledger.get('tok-buyer');
        const earthPos = resolveMegaSystemOrbitPositions([{ id: 'nova:128', name: 'Earth' }]).get('nova:128') ?? [0, 0];
        authority.position = [earthPos[0], earthPos[1]];
        authority.system = CONQUEST_SOL_SYSTEM;

        await ledger.transact('tok-buyer', {
            action: 'open',
            planet: 'nova:128',
            revision: authority.balance.revision,
            state: authority.state,
            outfits: [],
        });
        await ledger.transact('tok-buyer', {
            action: 'ship',
            planet: 'nova:128',
            item: 'nova:141',
            revision: authority.balance.revision,
            state: authority.state,
            outfits: [],
        });

        const stat = controller.getState().topPilots.find(p => p.id === 'pub-tok-buyer');
        expect(stat).toBeDefined();
        expect(stat?.shipId).toBe('nova:141');
        expect(stat?.tier).toBe(6);
        expect(resolvePilotShipClassName(stat!).shipName).toBe('Fed Destroyer');
    });

    it('keeps bot stat.tier stable across syncRosterBotProgress and ConquestMatchSystem without oscillating or spamming broadcasts', () => {
        const gameData = new MockGameData();
        const controller = new ConquestMatchController({ ruleset: 'ffa_mega' }, 1_000);
        const rosterBot = controller.getRoster()[0]!;
        // Striker archetype tree index 5 holds nova:175 (Vell-os Javelin, effective hull tier 7 > tree index 5)
        controller.markBotSpawned(rosterBot.botId, CONQUEST_SOL_SYSTEM, 'bot-javelin', 'nova:175');

        const world = new World('tier-stability-test');
        const simTime = { time: 2_000, delta_ms: 16, delta_s: 0.016, frame: 1 };
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, gameData);
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.resources.set(ConquestMatchControllerResource, controller);
        world.resources.set(ConquestRuntimeResource, createConquestRuntimeState());
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        world.resources.set(TimeResource, simTime);
        world.addSystem(ConquestMatchSystem);

        const botEnt = new Entity('bot-javelin')
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, movAt(0, 0))
            .addComponent(ShipComponent, { id: 'nova:175' })
            .addComponent(ConquestBotComponent, makeBotState({
                botId: rosterBot.botId,
                callsign: rosterBot.callsign,
                tier: 5,
                shipId: 'nova:175',
            }));
        world.entities.set('bot-javelin', botEnt);

        // Initial ConquestMatchSystem sync establishes tier 7
        world.step();
        expect(controller.getState().topPilots.find(p => p.id === rosterBot.botId)?.tier).toBe(7);
        const stableVersion = controller.getVersion();

        // Simulate 8 Hz syncRosterBotProgress with raw tree index 5 + 2 Hz ConquestMatchSystem ticks
        for (let i = 1; i <= 5; i++) {
            controller.syncRosterBotProgress(
                rosterBot.botId,
                CONQUEST_SOL_SYSTEM,
                5,
                100_000 + i * 1_000,
                'bot-javelin',
                {},
                'nova:175',
            );
            expect(controller.refreshTopPilots()).toBeFalse();
            simTime.time = 2_000 + i * 600;
            simTime.frame++;
            world.step();
            expect(controller.getState().topPilots.find(p => p.id === rosterBot.botId)?.tier).toBe(7);
        }
        expect(controller.getVersion()).toBe(stableVersion);
    });

    it('propagates pilot leaderboard updates across all corridor rooms sharing one ConquestMatchController', () => {
        const gameData = new MockGameData();
        const sharedController = new ConquestMatchController({ ruleset: 'ffa' }, 1_000);

        const makeRoom = (sysId: string) => {
            const world = new World(`room-${sysId}`);
            const simTime = { time: 2_000, delta_ms: 16, delta_s: 0.016, frame: 1 };
            world.resources.set(PlatformResource, 'node');
            world.resources.set(GameDataResource, gameData);
            world.resources.set(SystemIdResource, sysId);
            world.resources.set(RealmModeResource, 'ffa');
            world.resources.set(ConquestMatchControllerResource, sharedController);
            world.resources.set(ConquestRuntimeResource, createConquestRuntimeState());
            world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
            world.resources.set(TimeResource, simTime);
            world.addSystem(ConquestMatchSystem);
            return { world, simTime };
        };

        const sol = makeRoom(CONQUEST_SOL_SYSTEM);
        const frontier = makeRoom(CONQUEST_FRONTIER_SYSTEM);

        // Initial tick in both rooms at t=2_000
        sol.world.step();
        frontier.world.step();

        // A human pilot joins Sol in a Polaris Dragon -> Sol syncs & bumps controller.version
        const pilotState = createInitialPlayerState();
        pilotState.pilotName = 'Sol Pilot';
        pilotState.gameMode = 'ffa';
        const solPilot = new Entity('sol-pilot')
            .addComponent(MultiplayerData, { owner: 'peer-sol' })
            .addComponent(MovementStateComponent, movAt(0, 0))
            .addComponent(ShipComponent, { id: 'nova:159' })
            .addComponent(PlayerStateComponent, pilotState);
        sol.world.entities.set('sol-pilot', solPilot);

        sol.simTime.time = 2_600;
        sol.simTime.frame++;
        sol.world.step();

        // Frontier room ticks after broadcast interval (250ms) and MUST see the updated standings!
        frontier.simTime.time = 2_600;
        frontier.simTime.frame++;
        frontier.world.step();

        const frontierState = frontier.world.entities
            .get(CONQUEST_STATE_ENTITY_UUID)
            ?.components.get(ConquestWorldStateComponent);
        const seenInFrontier = frontierState?.topPilots.find(p => p.id === 'peer-sol');
        expect(seenInFrontier).toBeDefined();
        expect(seenInFrontier?.shipId).toBe('nova:159');
        expect(seenInFrontier?.tier).toBe(6);
        expect(frontierState?.totalContenders).toBe(1);
    });
});

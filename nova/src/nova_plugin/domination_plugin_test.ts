import 'jasmine';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { MockGameData } from 'novadatainterface/MockGameData';
import { AsyncSystemResource } from 'nova_ecs/async_system';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimePlugin } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { DisabledComponent } from './death_plugin';
import {
    computeDefenseFleetCount,
    computeMercyChance,
    DemandTributeRequestComponent,
    DominationOutcomeComponent,
    DominationPlugin,
    DominationRandomResource,
    evaluateDominationReadiness,
    HOSTILE_BRIBE_COST,
    MercyOutcomeComponent,
    MercyRequestComponent,
    PlanetaryDefenderComponent,
    PlanetarySiegeResource,
} from './domination_plugin';
import { GameDataResource } from './game_data_resource';
import { GovernmentFlags } from './govt_relations';
import { ArmorComponent } from './health_plugin';
import { GovtComponent, NpcAIComponent } from './npc_components';
import {
    createProvocationState,
    isPersonallyProvoked,
    ProvocationResource,
    recordPersonalProvocation,
} from './npc_hostility';
import { PlanetDataComponent } from './planet_plugin';
import { PlatformResource } from './platform_plugin';
import { createInitialPlayerState, PlayerStateComponent } from './player_state';
import { ShipDataComponent } from './ship_plugin';
import { Stat } from './stat';
import { SystemIdResource } from './system_id_resource';
import { TargetComponent } from './target_component';

async function createServerWorld() {
    const world = new World('domination-test');
    const gameData = new MockGameData();
    const baseIds = await gameData.ids;
    Object.defineProperty(gameData, 'ids', {
        value: Promise.resolve({
            ...baseIds,
            System: ['nova:130'],
            Ship: ['nova:142'],
        }),
    });
    const patrolShip = {
        ...getDefaultShipData(),
        id: 'nova:142',
        name: 'Fed Patrol Boat',
        cost: 350_000,
        inherentGovt: 128,
    };
    const origGetShip = gameData.data.Ship.get.bind(gameData.data.Ship);
    gameData.data.Ship.get = async (id: string) =>
        id === 'nova:142' ? patrolShip : origGetShip(id);
    world.resources.set(GameDataResource, gameData);
    world.resources.set(PlatformResource, 'node');
    world.resources.set(SystemIdResource, 'nova:130');
    world.resources.set(ProvocationResource, createProvocationState());
    await world.addPlugin(TimePlugin);
    await world.addPlugin(DeltaPlugin);
    await world.addPlugin(DominationPlugin);
    return { world, gameData };
}

describe('Planetary Domination Siege & Beg for Mercy', () => {
    it('blocks weak Tier 0 shuttles from demanding tribute and allows combat-ready pilots', () => {
        const planet = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            inhabited: true,
            canLand: true,
        };
        const shuttle = { ...getDefaultShipData(), id: 'nova:128', cost: 25_000 };
        const destroyer = { ...getDefaultShipData(), id: 'nova:141', cost: 450_000 };

        const rookie = createInitialPlayerState();
        rookie.kills = 0;
        expect(evaluateDominationReadiness(rookie, shuttle, planet)).toEqual(
            jasmine.objectContaining({ ready: false, status: 'too-weak' }),
        );

        const veteran = createInitialPlayerState();
        veteran.kills = 12;
        expect(evaluateDominationReadiness(veteran, shuttle, planet).ready).toBeTrue();
        expect(evaluateDominationReadiness(rookie, destroyer, planet).ready).toBeTrue();

        const dominated = createInitialPlayerState();
        dominated.kills = 20;
        dominated.dominatedStellars = ['nova:128'];
        expect(evaluateDominationReadiness(dominated, destroyer, planet).status)
            .toBe('already-dominated');

        expect(evaluateDominationReadiness(
            veteran,
            destroyer,
            { ...planet, inhabited: false },
        ).status).toBe('uninhabited');
    });

    it('computes planetary defense fleet counts from DefCount and techLevel', () => {
        expect(computeDefenseFleetCount({ defenseCount: 4 })).toBe(4);
        expect(computeDefenseFleetCount({ defenseCount: 5003 })).toBe(5);
        expect(computeDefenseFleetCount({ defenseCount: 50 })).toBe(8);
        expect(computeDefenseFleetCount({ techLevel: 6 })).toBe(5);
    });

    it('spawns a planetary defense wave and completes domination once all defenders are defeated', async () => {
        const { world, gameData } = await createServerWorld();
        const shipId = (await gameData.ids).Ship[0];
        const shipData = await gameData.data.Ship.get(shipId);
        const warship = { ...shipData, cost: 500_000 };

        const planetData = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            government: 128,
            defenseCount: 3,
            tribute: 7_500,
            onDominate: 'b6101',
            inhabited: true,
            canLand: true,
        };
        const planetEntity = new Entity('Earth')
            .addComponent(PlanetDataComponent, planetData)
            .addComponent(MovementStateComponent, {
                position: new Position(400, -200),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turnBack: false,
                turning: 0,
            });
        world.entities.set('planet-earth', planetEntity);

        const playerState = createInitialPlayerState();
        playerState.credits = 10_000;
        playerState.kills = 15;
        const player = new Entity('Player')
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(PlayerStateComponent, playerState)
            .addComponent(ShipDataComponent, warship)
            .addComponent(DemandTributeRequestComponent, {
                planetId: 'nova:128',
                planetUuid: 'planet-earth',
                sequence: 1,
            });
        world.entities.set('player-1', player);

        world.step();
        await world.resources.get(AsyncSystemResource)?.done;

        // Siege started, planet NOT yet dominated, defense fleet spawned!
        const startOutcome = player.components.get(DominationOutcomeComponent);
        const midState = player.components.get(PlayerStateComponent)!;
        expect(startOutcome?.status).toBe('siege-started');
        expect(startOutcome?.totalDefenders).toBe(3);
        expect(midState.dominatedStellars).not.toContain('nova:128');
        expect(midState.credits).toBe(10_000);
        expect(midState.legalRecords?.['nova:128']).toBeLessThan(0);

        const defenders = [...world.entities.entries()].filter(([, e]) =>
            e.components.has(PlanetaryDefenderComponent),
        );
        expect(defenders.length).toBe(3);
        for (const [, defender] of defenders) {
            expect(defender.components.get(TargetComponent)?.target).toBe('player-1');
        }

        // Demanding tribute again mid-siege reports siege-active
        player.components.set(DemandTributeRequestComponent, {
            planetId: 'nova:128',
            planetUuid: 'planet-earth',
            sequence: 2,
        });
        world.step();
        await world.resources.get(AsyncSystemResource)?.done;
        expect(player.components.get(DominationOutcomeComponent)?.status).toBe('siege-active');
        expect(player.components.get(DominationOutcomeComponent)?.remainingDefenders).toBe(3);

        // Defeat all 3 defenders (disable one, destroy one, remove one)
        defenders[0][1].components.set(DisabledComponent, true);
        defenders[1][1].components.set(ArmorComponent, new Stat({ max: 100, current: 0, recharge: 0 }));
        world.entities.delete(defenders[2][0]);

        world.step();

        const victoryOutcome = player.components.get(DominationOutcomeComponent);
        const endState = player.components.get(PlayerStateComponent)!;
        expect(victoryOutcome?.status).toBe('dominated');
        expect(victoryOutcome?.initialTribute).toBe(7_500);
        expect(victoryOutcome?.dailyTribute).toBe(7_500);
        expect(endState.dominatedStellars).toContain('nova:128');
        expect(endState.missionBits[6101]).toBeTrue();
        expect(endState.credits).toBe(17_500);
        expect(world.resources.get(PlanetarySiegeResource)?.size).toBe(0);
    });

    it('handles Beg for Mercy and Offer Bribe cleanly on the server', async () => {
        const { world } = await createServerWorld();
        const provocation = world.resources.get(ProvocationResource)!;

        expect(computeMercyChance({ relation: 'neutral', record: 0 })).toBeGreaterThan(0.5);
        expect(computeMercyChance({
            relation: 'enemy',
            record: -100,
            govtFlags: GovernmentFlags.alwaysAttacksPlayer,
        })).toBeLessThan(0.3);

        const attacker = new Entity('Hostile Raider')
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(NpcAIComponent, undefined)
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(TargetComponent, { target: 'player-1' });
        world.entities.set('npc-1', attacker);
        recordPersonalProvocation(provocation, 'npc-1', 'player-1', 100);

        const playerState = createInitialPlayerState();
        playerState.credits = 5_000;
        const player = new Entity('Player')
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(PlayerStateComponent, playerState);
        world.entities.set('player-1', player);

        // Force refusal first
        world.resources.set(DominationRandomResource, () => 0.99);
        player.components.set(MercyRequestComponent, {
            target: 'npc-1',
            sequence: 1,
            kind: 'mercy',
        });
        world.step();
        expect(player.components.get(MercyOutcomeComponent)).toEqual(
            jasmine.objectContaining({ accepted: false, kind: 'mercy', reason: 'refused' }),
        );
        expect(attacker.components.get(TargetComponent)?.target).toBe('player-1');

        // Force mercy acceptance
        world.resources.set(DominationRandomResource, () => 0.01);
        player.components.set(MercyRequestComponent, {
            target: 'npc-1',
            sequence: 2,
            kind: 'mercy',
        });
        world.step();
        expect(player.components.get(MercyOutcomeComponent)).toEqual(
            jasmine.objectContaining({ accepted: true, kind: 'mercy', reason: 'spared' }),
        );
        expect(attacker.components.has(TargetComponent)).toBeTrue();
        expect(attacker.components.get(TargetComponent)?.target).toBeUndefined();
        expect(isPersonallyProvoked(provocation, 'npc-1', 'player-1')).toBeFalse();

        // Offer bribe deducts credits and clears hostility
        attacker.components.set(TargetComponent, { target: 'player-1' });
        recordPersonalProvocation(provocation, 'npc-1', 'player-1', 200);
        player.components.set(MercyRequestComponent, {
            target: 'npc-1',
            sequence: 3,
            kind: 'bribe',
        });
        world.step();
        expect(player.components.get(MercyOutcomeComponent)).toEqual(
            jasmine.objectContaining({
                accepted: true,
                kind: 'bribe',
                reason: 'bribed',
                cost: HOSTILE_BRIBE_COST,
            }),
        );
        expect(player.components.get(PlayerStateComponent)?.credits).toBe(5_000 - HOSTILE_BRIBE_COST);
        expect(attacker.components.has(TargetComponent)).toBeTrue();
        expect(attacker.components.get(TargetComponent)?.target).toBeUndefined();
    });
});

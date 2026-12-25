import 'jasmine';
import { Entity } from 'nova_ecs/entity';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import {
    createInitialPlayerState,
    createMissionGoalProgress,
    PlayerStateComponent,
} from './player_state';
import {
    areWingmates,
    calculateWingCombatShare,
    computeWingBountySplit,
    deriveWingId,
    findCoopMissionGoalRecipients,
    isCombatSharedMissionGoal,
    resolveWingJumpTarget,
    resolveWingRallyDestination,
} from './wing';

describe('Co-op Wing & Shared Combat Goals', () => {
    it('identifies wingmates only when both share a non-empty wingId', () => {
        const a = createInitialPlayerState();
        const b = createInitialPlayerState();
        expect(areWingmates(a, b)).toBeFalse();

        const wingId = deriveWingId(undefined, 'peer-b', 'peer-a');
        expect(wingId).toBe('wing:peer-a:peer-b');
        a.wingId = wingId;
        expect(areWingmates(a, b)).toBeFalse();
        b.wingId = wingId;
        expect(areWingmates(a, b)).toBeTrue();
    });

    it('shares combat ship goals across wingmates in the same system while excluding non-wingmates and non-combat goals', () => {
        const leader = createInitialPlayerState();
        const wingmate = createInitialPlayerState();
        const stranger = createInitialPlayerState();
        leader.wingId = 'wing:alpha';
        wingmate.wingId = 'wing:alpha';

        leader.activeMissions = [{
            missionId: 'nova:200',
            missionUuid: 'leader-m200',
            state: 'active',
            shipSystem: 'nova:128',
            shipGoalProgress: createMissionGoalProgress(0 /* Destroy */, 2),
        }];
        wingmate.activeMissions = [{
            missionId: 'nova:200',
            missionUuid: 'wingmate-m200',
            state: 'active',
            shipSystem: 'nova:128',
            shipGoalProgress: createMissionGoalProgress(0 /* Destroy */, 2),
        }, {
            missionId: 'nova:205',
            missionUuid: 'wingmate-observe',
            state: 'active',
            shipSystem: 'nova:128',
            shipGoalProgress: createMissionGoalProgress(4 /* Observe */, 1),
        }];
        stranger.activeMissions = [{
            missionId: 'nova:200',
            missionUuid: 'stranger-m200',
            state: 'active',
            shipSystem: 'nova:128',
            shipGoalProgress: createMissionGoalProgress(0 /* Destroy */, 2),
        }];

        const players = [
            ['uuid-leader', { owner: 'token-leader' }, leader],
            ['uuid-wingmate', { owner: 'token-wingmate' }, wingmate],
            ['uuid-stranger', { owner: 'token-stranger' }, stranger],
        ] as const;

        const recipients = findCoopMissionGoalRecipients(
            players,
            'token-leader',
            'leader-m200',
            undefined,
            'nova:128',
        );

        expect(recipients).toEqual([
            { playerUuid: 'uuid-leader', missionUuid: 'leader-m200' },
            { playerUuid: 'uuid-wingmate', missionUuid: 'wingmate-m200' },
        ]);
        expect(isCombatSharedMissionGoal(0)).toBeTrue();
        expect(isCombatSharedMissionGoal(1)).toBeTrue();
        expect(isCombatSharedMissionGoal(6)).toBeTrue();
        expect(isCombatSharedMissionGoal(4)).toBeFalse();
        expect(calculateWingCombatShare(40_000)).toBe(10_000);
        expect(calculateWingCombatShare(0)).toBe(2_500);
    });

    it('routes a jumping pilot into their wingmate’s system variant when jumping to the same system while allowing independent jumps elsewhere', () => {
        const gameData = new MockGameData();
        gameData.data.System.map.set('nova:128', {
            ...getDefaultSystemData(),
            id: 'nova:128',
            name: 'Sol',
            position: [0, 0],
            links: ['nova:129'],
            visibility: '!b10',
        });
        gameData.data.System.map.set('nova:371', {
            ...getDefaultSystemData(),
            id: 'nova:371',
            name: 'Sol',
            position: [0, 0],
            links: ['nova:129'],
            visibility: 'b10',
        });
        gameData.data.System.map.set('nova:129', {
            ...getDefaultSystemData(),
            id: 'nova:129',
            name: 'Alpha Centauri',
            position: [40, 0],
            links: ['nova:128', 'nova:130'],
        });
        gameData.data.System.map.set('nova:130', {
            ...getDefaultSystemData(),
            id: 'nova:130',
            name: 'Wolf 359',
            position: [-40, 0],
            links: ['nova:129'],
        });

        const pilotA = createInitialPlayerState();
        const pilotB = createInitialPlayerState();
        pilotA.wingId = 'wing:coop';
        pilotB.wingId = 'wing:coop';
        // Pilot B has bit 10 set and an active combat mission in Sol (nova:371)
        pilotB.missionBits[10] = true;
        pilotB.activeMissions = [{
            missionId: 'nova:500',
            missionUuid: 'm500',
            state: 'active',
            shipSystem: 'nova:371',
            shipGoalProgress: createMissionGoalProgress(0, 1),
        }];

        const entities = new Map<string, Entity>([
            ['ship-a', new Entity()
                .addComponent(MultiplayerData, { owner: 'peer-a' })
                .addComponent(PlayerStateComponent, pilotA)],
            ['ship-b', new Entity()
                .addComponent(MultiplayerData, { owner: 'peer-b' })
                .addComponent(PlayerStateComponent, pilotB)],
        ]);

        // Pilot A does NOT have bit 10 set, but when jumping to Sol ('nova:128')
        // while in a Wing with Pilot B, Pilot A routes into 'nova:371' so they
        // land in the same fight room!
        const solTarget = resolveWingJumpTarget(
            'nova:128',
            ['nova:128', 'nova:130'],
            pilotA,
            entities,
            gameData.data.System,
        );
        expect(solTarget).toBe('nova:371');

        // Pilot A can still independently jump to Wolf 359 ('nova:130')
        const wolfTarget = resolveWingJumpTarget(
            'nova:130',
            ['nova:128', 'nova:130'],
            pilotA,
            entities,
            gameData.data.System,
        );
        expect(wolfTarget).toBe('nova:130');
    });

    describe('computeWingBountySplit', () => {
        it('returns empty for invalid bounties or empty rosters and 100% for a solo pilot', () => {
            expect(computeWingBountySplit(0, [{ playerUuid: 'p1', isKiller: true }])).toEqual([]);
            expect(computeWingBountySplit(-500, [{ playerUuid: 'p1', isKiller: true }])).toEqual([]);
            expect(computeWingBountySplit(Number.NaN, [{ playerUuid: 'p1' }])).toEqual([]);
            expect(computeWingBountySplit(10_000, [])).toEqual([]);

            expect(computeWingBountySplit(10_000.9, [{ playerUuid: 'p1', isKiller: true }])).toEqual([
                { playerUuid: 'p1', credits: 10_000 },
            ]);
        });

        it('splits evenly with a co-op assist bonus and assigns integer remainder to the killer', () => {
            // 2 pilots -> +15% bonus -> pool = floor(10_001 * 1.15) = 11_501
            const split = computeWingBountySplit(10_001, [
                { playerUuid: 'wingmate' },
                { playerUuid: 'killer', isKiller: true },
            ]);
            expect(split).toEqual([
                { playerUuid: 'wingmate', credits: 5_750 },
                { playerUuid: 'killer', credits: 5_751 },
            ]);
        });

        it('weights shares by damage above a 25% equal-participation floor and caps assist bonus at +45%', () => {
            // 5 pilots -> capped at +45% -> pool = 14_500
            const split = computeWingBountySplit(10_000, [
                { playerUuid: 'p1', isKiller: true, damageDealt: 600 },
                { playerUuid: 'p2', damageDealt: 300 },
                { playerUuid: 'p3', damageDealt: 100 },
                { playerUuid: 'p4', damageDealt: 0 },
                { playerUuid: 'p5', damageDealt: 0 },
            ]);
            const sum = split.reduce((acc, s) => acc + s.credits, 0);
            expect(sum).toBe(14_500);
            // Support wingmates with 0 damage still get the equal floor (floor(14500 * 0.25 / 5) = 725)
            expect(split[3].credits).toBe(725);
            expect(split[4].credits).toBe(725);
            expect(split[0].credits).toBeGreaterThan(split[1].credits);
            expect(split[1].credits).toBeGreaterThan(split[2].credits);
            expect(split[2].credits).toBeGreaterThan(split[3].credits);
        });

        it('deduplicates repeated participant entries instead of double-counting bonus or payout', () => {
            const split = computeWingBountySplit(10_000, [
                { playerUuid: 'p1', damageDealt: 100 },
                { playerUuid: 'p1', isKiller: true, damageDealt: 100 },
            ]);
            expect(split).toEqual([{ playerUuid: 'p1', credits: 10_000 }]);
        });
    });

    describe('resolveWingRallyDestination', () => {
        function buildRallyGalaxy() {
            const gameData = new MockGameData();
            gameData.data.System.map.set('nova:128', {
                ...getDefaultSystemData(),
                id: 'nova:128',
                name: 'Sol',
                position: [0, 0],
                links: ['nova:129'],
                visibility: '!b10',
            });
            gameData.data.System.map.set('nova:371', {
                ...getDefaultSystemData(),
                id: 'nova:371',
                name: 'Sol',
                position: [0, 0],
                links: ['nova:129'],
                visibility: 'b10',
            });
            gameData.data.System.map.set('nova:129', {
                ...getDefaultSystemData(),
                id: 'nova:129',
                name: 'Alpha Centauri',
                position: [40, 0],
                links: ['nova:128', 'nova:130'],
            });
            gameData.data.System.map.set('nova:130', {
                ...getDefaultSystemData(),
                id: 'nova:130',
                name: 'Wolf 359',
                position: [-40, 0],
                links: ['nova:129'],
            });
            gameData.data.System.map.set('nova:131', {
                ...getDefaultSystemData(),
                id: 'nova:131',
                name: 'Far Reach',
                position: [200, 200],
                links: ['nova:130'],
            });
            return gameData.data.System;
        }

        it('prioritizes an actively jumping wingmate over mission and remote wingmate systems', () => {
            const systems = buildRallyGalaxy();
            const pilotA = createInitialPlayerState();
            const pilotB = createInitialPlayerState();
            pilotA.wingId = 'wing:rally';
            pilotB.wingId = 'wing:rally';
            pilotB.missionBits[10] = true;
            pilotB.activeMissions = [{
                missionId: 'nova:500',
                missionUuid: 'm500',
                state: 'active',
                shipSystem: 'nova:130',
                shipGoalProgress: createMissionGoalProgress(0, 1),
            }];

            const entityB = new Entity()
                .addComponent(MultiplayerData, { owner: 'peer-b' })
                .addComponent(PlayerStateComponent, pilotB);
            const entities = new Map<string, Entity>([
                ['ship-a', new Entity()
                    .addComponent(MultiplayerData, { owner: 'peer-a' })
                    .addComponent(PlayerStateComponent, pilotA)],
                ['ship-b', entityB],
            ]);

            const jumping = resolveWingRallyDestination(
                ['nova:128', 'nova:130'],
                pilotA,
                entities,
                systems,
                {
                    jumpingToGetter: entity => entity === entityB ? 'nova:371' : undefined,
                    remoteWingmateSystems: new Map([['ship-c', 'nova:130']]),
                },
            );
            expect(jumping).toEqual({
                systemId: 'nova:371',
                source: 'wingmate-jumping',
                wingmateUuid: 'ship-b',
            });
        });

        it('falls back to a wingmate’s linked combat mission variant, then a remote linked wingmate, and ignores unlinked systems', () => {
            const systems = buildRallyGalaxy();
            const pilotA = createInitialPlayerState();
            const pilotB = createInitialPlayerState();
            pilotA.wingId = 'wing:rally';
            pilotB.wingId = 'wing:rally';
            pilotB.missionBits[10] = true;
            pilotB.activeMissions = [{
                missionId: 'nova:501',
                missionUuid: 'm501',
                state: 'active',
                shipSystem: 'nova:371',
                shipGoalProgress: createMissionGoalProgress(0, 2),
            }];

            const entities = new Map<string, Entity>([
                ['ship-a', new Entity()
                    .addComponent(MultiplayerData, { owner: 'peer-a' })
                    .addComponent(PlayerStateComponent, pilotA)],
                ['ship-b', new Entity()
                    .addComponent(MultiplayerData, { owner: 'peer-b' })
                    .addComponent(PlayerStateComponent, pilotB)],
            ]);

            const fromMission = resolveWingRallyDestination(
                ['nova:128', 'nova:130'],
                pilotA,
                entities,
                systems,
            );
            expect(fromMission).toEqual({
                systemId: 'nova:371',
                source: 'wingmate-mission',
                wingmateUuid: 'ship-b',
            });

            // Without an active combat mission in entities, fall back to linked remote wingmate
            pilotB.activeMissions = [];
            const fromRemote = resolveWingRallyDestination(
                ['nova:128', 'nova:130'],
                pilotA,
                entities,
                systems,
                {
                    remoteWingmateSystems: new Map([
                        ['ship-far', 'nova:131'], // not directly linked
                        ['ship-near', 'nova:130'], // directly linked
                    ]),
                },
            );
            expect(fromRemote).toEqual({
                systemId: 'nova:130',
                source: 'wingmate-system',
                wingmateUuid: 'ship-near',
            });

            // Non-wing pilots never rally
            pilotA.wingId = undefined;
            expect(resolveWingRallyDestination(
                ['nova:128', 'nova:130'],
                pilotA,
                entities,
                systems,
                { remoteWingmateSystems: ['nova:130'] },
            )).toBeUndefined();
        });
    });
});

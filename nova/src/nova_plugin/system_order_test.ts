import 'jasmine';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { findOrderCycles, predecessors } from 'nova_ecs/ambiguities';
import { makeBrowserSystem } from './make_browser_system';
import { makeSystem } from './make_system';
import { PlatformResource } from './platform_plugin';
import { createInitialPlayerState, PlayerStorePort } from './player_state';

function makeTestGameData(): MockGameData {
    const gameData = new MockGameData();
    gameData.data.System.map.set('nova:130', {
        ...getDefaultSystemData(),
        id: 'nova:130',
        planets: [],
        links: [],
    });
    return gameData;
}

function makeStubPlayerStore(): PlayerStorePort {
    return {
        ready: Promise.resolve(),
        getTokenForPeer: () => 'test-token',
        get: async () => undefined,
        getOrCreate: async () => createInitialPlayerState(),
        save: async () => undefined,
        bindPeer: () => {},
        flush: async () => undefined,
        getSnapshots: async () => [],
        snapshot: async () => {
            throw new Error('not used in ordering test');
        },
        archiveSnapshot: async () => {
            throw new Error('not used in ordering test');
        },
        restoreSnapshot: async () => undefined,
    };
}

function buildWorld(platform: 'node' | 'browser') {
    const gameData = makeTestGameData();
    const world = platform === 'node'
        ? makeSystem('nova:130', gameData, makeStubPlayerStore())
        : makeBrowserSystem('nova:130', gameData);
    world.resources.set(PlatformResource, platform);
    return world;
}

/**
 * Load-bearing system orderings must be enforced by declared constraint-graph
 * edges (`before` / `after` / `during` / `Phase`), not `addSystem` insertion
 * order. Every pair below is checked twice: in the sorted live execution order
 * and as transitive reachability in the declared constraint graph.
 */
const SHARED_REQUIRED_ORDERINGS: ReadonlyArray<readonly [before: string, after: string, why: string]> = [
    ['time', 'movement', 'movement integrates using the current tick delta'],
    ['CaptureCollisionMovementSystem', 'movement', 'swept collision snapshots pre-step movement'],
    ['JumpBrakeControlSystem', 'movement', 'jump braking adjusts controls before integration'],
    ['DisabledPreMovementSystem', 'movement', 'disabled ships zero controls before integration'],
    ['movement', 'BeamSystem', 'beams originate from post-movement ship positions'],
    ['RemoteMovementPresentationSystem', 'BeamSystem', 'remote beams follow presented positions'],
    ['movement', 'UpdateHitboxHullSystem', 'hitboxes follow post-movement positions'],
    ['movement', 'UpdateHurtboxHullSystem', 'hurtboxes follow post-movement positions'],
    ['RemoteMovementPresentationSystem', 'UpdateHitboxHullSystem', 'remote hitboxes follow presented positions'],
    ['RemoteMovementPresentationSystem', 'UpdateHurtboxHullSystem', 'remote hurtboxes follow presented positions'],
    ['BeamSystem', 'UpdateHitboxHullSystem', 'beam hitboxes follow BeamSystem writes this tick'],
    ['BeamSystem', 'UpdateHurtboxHullSystem', 'beam hurtboxes follow BeamSystem writes this tick'],
    ['UpdateHitboxHullSystem', 'BeamClippingSystem', 'beam clipping uses fresh hitboxes'],
    ['UpdateHurtboxHullSystem', 'BeamClippingSystem', 'beam clipping uses fresh hurtboxes'],
    ['UpdateHitboxHullSystem', 'CollisionSystem', 'collisions must not use stale hitboxes'],
    ['UpdateHurtboxHullSystem', 'CollisionSystem', 'collisions must not use stale hurtboxes'],
    ['BeamClippingSystem', 'CollisionSystem', 'collisions use clipped beam lengths'],
    ['BeamSystem', 'BeamContactReportSystem', 'contact report reads beams updated this tick'],
    ['BeamClippingSystem', 'BeamContactFeedbackSystem', 'feedback reads clipped beam contacts'],
    ['movement', 'CollisionSystem', 'collisions run after movement integration'],
    ['WeaponsSystem', 'FireLogSpawnSystem', 'fire log consumes shots fired this tick'],
    ['WeaponsSystem', 'BeamSystem', 'beams reflect weapons fired this tick'],
    ['DisabledOutfitRepairSystem', 'DisabledRecoverySystem', 'recovery observes outfit repair'],
    ['BoardingSetupSystem', 'SurrenderSystem', 'surrender runs after boarding setup'],
];

const SERVER_REQUIRED_ORDERINGS: ReadonlyArray<readonly [before: string, after: string, why: string]> = [
    ['ChooseRandomTarget', 'NpcPurposeAI', 'NPC purpose reads the chosen target'],
    ['NpcPurposeAI', 'FollowAndShootAI', 'steering follows NPC purpose decisions'],
    ['FollowAndShootAI', 'ShootAllWeaponsAI', 'broadside firing runs after follow steering'],
    ['ConquestBotLifecycle', 'FollowAndShootAI', 'bot lifecycle initializes before follow AI'],
    ['ConquestBotLifecycle', 'ShootAllWeaponsAI', 'bot lifecycle initializes before firing AI'],
    ['ShipDataProvider', 'ConfigurePersShip', 'pers configuration needs ShipData'],
    ['NpcPurposeAI', 'FleetDefense', 'fleet defense coordinates after NPC purpose'],
    ['FollowAndShootAI', 'FleetCohesion', 'fleet cohesion overrides idle formation after FollowAI'],
    ['NpcPurposeAI', 'ParkInterceptorAI', 'interceptor parking reads NPC purpose'],
    ['FollowAndShootAI', 'PirateBoardingSystem', 'pirate boarding runs after FollowAI'],
    ['ShootAllWeaponsAI', 'PirateBoardingSystem', 'pirate boarding runs after ShootAllWeaponsAI'],
    ['FollowAndShootAI', 'AssistanceApproachSystem', 'assistance steering runs after FollowAI'],
    ['ShootAllWeaponsAI', 'AssistanceApproachSystem', 'assistance steering runs after ShootAllWeaponsAI'],
    ['FollowAndShootAI', 'MissionShipBehavior', 'mission ship behavior runs after FollowAI'],
    ['ShootAllWeaponsAI', 'MissionShipBehavior', 'mission ship behavior runs after ShootAllWeaponsAI'],
];

describe('gameplay plugin system ordering', () => {
    for (const platform of ['node', 'browser'] as const) {
        it(`is acyclic on the ${platform} platform`, () => {
            const world = buildWorld(platform);
            const cycles = findOrderCycles(world.registeredSortables);
            expect(cycles.map(c => c.map(s => s.name).join(' -> ')))
                .withContext(`${platform} ordering graph contains cycle(s)`)
                .toEqual([]);
            expect(() => world.systemNames).not.toThrow();
        });

        it(`registers only named sortables on the ${platform} platform`, () => {
            const world = buildWorld(platform);
            const registered = world.registeredSortables;
            expect(registered.length).toBeGreaterThan(100);
            expect(registered.filter(s => s.name === undefined)).toEqual([]);
        });

        it(`enforces load-bearing orderings by declared edges on the ${platform} platform`, () => {
            const world = buildWorld(platform);
            const registered = world.registeredSortables;
            const names = world.systemNames;
            const byName = new Map(registered.map(s => [s.name, s]));
            const preds = predecessors(registered);
            const required = platform === 'node'
                ? [...SHARED_REQUIRED_ORDERINGS, ...SERVER_REQUIRED_ORDERINGS]
                : SHARED_REQUIRED_ORDERINGS;

            for (const [before, after, why] of required) {
                const context = `${before} -> ${after} (${why})`;
                const beforeNode = byName.get(before);
                const afterNode = byName.get(after);
                expect(beforeNode).withContext(`${before} registered`).toBeDefined();
                expect(afterNode).withContext(`${after} registered`).toBeDefined();
                expect(names.indexOf(before))
                    .withContext(`${context}: live order`)
                    .toBeLessThan(names.indexOf(after));
                expect(preds.get(afterNode!)?.has(beforeNode!) ?? false)
                    .withContext(`${context}: declared graph edge`)
                    .toBeTrue();
            }
        });
    }
});

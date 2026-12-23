import 'jasmine';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { formatAmbiguities, reportAmbiguities } from 'nova_ecs/ambiguities';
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
            throw new Error('not used in ambiguity test');
        },
        archiveSnapshot: async () => {
            throw new Error('not used in ambiguity test');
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
 * Ratchet caps for unordered conflicting system pairs detected by
 * `nova_ecs/ambiguities` on the live server and browser plugin graphs.
 *
 * Unlike upstream `mattsoulanille/NovaJS` (which added `ReadOnly(x)` and
 * `SetComponent(x)` annotations and pinned all ~4,465 legacy pairs), this
 * repository's `nova_ecs` currently reports conservative read/write conflicts:
 * - Wildcard (`*`): systems requesting `Entities`, `RunQuery`, `GetWorld`, or
 *   raw `GetArg` (9,238 server / 5,106 browser pairs).
 * - Entity-wide (`entity`): `Provide(...)` providers and systems requesting
 *   `GetEntity` (1,137 entity-only server / 974 entity-only browser pairs).
 * - Named read-heavy components/resources (`PlatformComponent`, `time`,
 *   `MovementState`, etc.) without per-arg read-only wrappers.
 *
 * These ceilings are a strict regression ratchet: they may only go down as
 * systems gain explicit `before` / `after` / `Phase` constraints or read-only
 * access metadata.
 */
const AMBIGUITY_RATCHET = {
    node: {
        total: 11_698,
        nonWildcard: 2_460,
        nonStep: 194,
    },
    browser: {
        total: 7_042,
        nonWildcard: 1_936,
        nonStep: 136,
    },
} as const;

describe('gameplay plugin system order ambiguities', () => {
    for (const platform of ['node', 'browser'] as const) {
        it(`does not regress above baseline on the ${platform} platform`, () => {
            const world = buildWorld(platform);
            const report = reportAmbiguities(world);
            const nonWildcard = report.filter(a => !a.shared.includes('*'));
            const nonStep = report.filter(a => a.events.some(e => e !== 'step'));
            const cap = AMBIGUITY_RATCHET[platform];

            expect(report.length)
                .withContext(`${platform} total ambiguities regressed (sample:\n${formatAmbiguities(report.slice(0, 15))})`)
                .toBeLessThanOrEqual(cap.total);
            expect(nonWildcard.length)
                .withContext(`${platform} non-wildcard ambiguities regressed (sample:\n${formatAmbiguities(nonWildcard.slice(0, 15))})`)
                .toBeLessThanOrEqual(cap.nonWildcard);
            expect(nonStep.length)
                .withContext(`${platform} non-step ambiguities regressed (sample:\n${formatAmbiguities(nonStep.slice(0, 15))})`)
                .toBeLessThanOrEqual(cap.nonStep);
        });
    }
});

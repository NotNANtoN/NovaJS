import 'jasmine';
import { formatAmbiguities, reportAmbiguities } from 'nova_ecs/ambiguities';
import { buildTestSystemWorld } from './system_test_utils';

/**
 * Separate regression ratchets for unordered conflicting system pairs detected
 * by `nova_ecs/ambiguities` on the live server and browser plugin graphs.
 *
 * Unlike upstream `mattsoulanille/NovaJS` (which added `ReadOnly(x)` and
 * `SetComponent(x)` annotations and pinned all ~4,465 legacy pairs), this
 * repository's `nova_ecs` currently reports conservative read/write conflicts:
 * - `wildcard` (`*`): systems requesting `Entities`, `RunQuery`, `GetWorld`,
 *   `EmitNow` (synchronous `runEvent`), or raw `GetArg`.
 * - `entityOnly`: `Provide(...)` providers and systems requesting `GetEntity`
 *   with no other named overlap.
 * - `namedOnly`: pairs sharing only named components/resources without `*` or
 *   `entity` (the sharpest signal for real read/write conflicts on shared state).
 * - `nonStep`: pairs overlapping on non-`StepEvent` events (`DeathEvent`,
 *   `CollisionEvent`, `ControlState`, `delete`, etc.).
 *
 * Every bucket is capped independently so a spike in named or entity-only
 * conflicts cannot hide inside wildcard headroom. Ceilings may only go down.
 */
const AMBIGUITY_RATCHET = {
    node: {
        total: 11_698,
        wildcard: 9_241,
        nonWildcard: 2_457,
        entityOnly: 1_136,
        namedOnly: 1_157,
        nonStep: 194,
    },
    browser: {
        total: 7_042,
        wildcard: 5_109,
        nonWildcard: 1_933,
        entityOnly: 973,
        namedOnly: 826,
        nonStep: 136,
    },
} as const;

describe('gameplay plugin system order ambiguities', () => {
    for (const platform of ['node', 'browser'] as const) {
        it(`does not regress above baseline on the ${platform} platform`, () => {
            const world = buildTestSystemWorld(platform);
            const report = reportAmbiguities(world);
            const wildcard = report.filter(a => a.shared.includes('*'));
            const nonWildcard = report.filter(a => !a.shared.includes('*'));
            const entityOnly = report.filter(
                a => a.shared.length === 1 && a.shared[0] === 'entity',
            );
            const namedOnly = report.filter(
                a => !a.shared.includes('*') && !a.shared.includes('entity'),
            );
            const nonStep = report.filter(a => a.events.some(e => e !== 'step'));
            const cap = AMBIGUITY_RATCHET[platform];

            expect(report.length)
                .withContext(`${platform} total ambiguities regressed (sample:\n${formatAmbiguities(report.slice(0, 15))})`)
                .toBeLessThanOrEqual(cap.total);
            expect(wildcard.length)
                .withContext(`${platform} wildcard ambiguities regressed (sample:\n${formatAmbiguities(wildcard.slice(0, 15))})`)
                .toBeLessThanOrEqual(cap.wildcard);
            expect(nonWildcard.length)
                .withContext(`${platform} non-wildcard ambiguities regressed (sample:\n${formatAmbiguities(nonWildcard.slice(0, 15))})`)
                .toBeLessThanOrEqual(cap.nonWildcard);
            expect(entityOnly.length)
                .withContext(`${platform} entity-only ambiguities regressed (sample:\n${formatAmbiguities(entityOnly.slice(0, 15))})`)
                .toBeLessThanOrEqual(cap.entityOnly);
            expect(namedOnly.length)
                .withContext(`${platform} named-only ambiguities regressed (sample:\n${formatAmbiguities(namedOnly.slice(0, 15))})`)
                .toBeLessThanOrEqual(cap.namedOnly);
            expect(nonStep.length)
                .withContext(`${platform} non-step ambiguities regressed (sample:\n${formatAmbiguities(nonStep.slice(0, 15))})`)
                .toBeLessThanOrEqual(cap.nonStep);
        });
    }
});

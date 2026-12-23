import 'jasmine';
import {
    accessSetOf,
    findAmbiguities,
    findOrderCycles,
    formatAmbiguities,
    predecessors,
    reportAmbiguities,
    sharedAccess,
    successors,
} from './ambiguities';
import {
    Emit,
    EmitNow,
    Entities,
    GetArg,
    GetEntity,
    GetWorld,
    RunQuery,
    UUID,
} from './arg_types';
import { Component } from './component';
import { EcsEvent, StepEvent } from './events';
import { FirstAvailable } from './first_available';
import { Optional } from './optional';
import { ProvideArg } from './provide_arg';
import { Query } from './query';
import { Resource } from './resource';
import { Marker, Phase, Sortable, System } from './system';
import { SingletonComponent, World } from './world';

const A = new Component<number>('A');
const B = new Component<number>('B');
const C = new Component<number>('C');
const R = new Resource<number>('R');
const S = new Resource<number>('S');
const OtherEvent = new EcsEvent<undefined>('OtherEvent');

function system(
    name: string,
    args: readonly any[],
    extra: {
        before?: Sortable[];
        after?: Sortable[];
        during?: Phase[];
        events?: EcsEvent<any>[];
    } = {},
) {
    return new System({ name, args, step() {}, ...extra });
}

function pairNames(sortables: Sortable[], readOnly?: Parameters<typeof findAmbiguities>[1]) {
    return findAmbiguities(sortables, readOnly).map(({ a, b }) => `${a.name}<->${b.name}`);
}

describe('accessSetOf', () => {
    it('collects components and resources through queries and modifiers', () => {
        const access = accessSetOf([
            A,
            R,
            new Query([B, S] as const),
            Optional(C),
            UUID,
        ]);
        expect([...access.components].map(c => c.name).sort()).toEqual(['A', 'B', 'C']);
        expect([...access.resources].map(r => r.name).sort()).toEqual(['R', 'S']);
        expect(access.allComponents).toBeFalse();
        expect(access.everything).toBeFalse();
    });

    it('excludes SingletonComponent because it is a pure filter tag', () => {
        const access = accessSetOf([SingletonComponent, Optional(SingletonComponent)]);
        expect(access.components.size).toBe(0);
        expect(access.resources.size).toBe(0);
        expect(access.allComponents).toBeFalse();
        expect(access.everything).toBeFalse();
    });

    it('reads GetEntity as allComponents and world-reaching args as everything', () => {
        expect(accessSetOf([GetEntity]).allComponents).toBeTrue();
        expect(accessSetOf([GetEntity]).everything).toBeFalse();

        for (const arg of [Entities, RunQuery, GetWorld, GetArg] as const) {
            expect(accessSetOf([arg]).everything).withContext(String(arg)).toBeTrue();
        }
    });

    it('uses declared modifier reach for Optional and FirstAvailable', () => {
        const optA = accessSetOf([Optional(A)]);
        expect(optA.everything).toBeFalse();
        expect(optA.components.has(A)).toBeTrue();

        const optR = accessSetOf([Optional(R)]);
        expect(optR.everything).toBeFalse();
        expect(optR.resources.has(R)).toBeTrue();

        const optEntity = accessSetOf([Optional(GetEntity)]);
        expect(optEntity.allComponents).toBeTrue();

        const optEntities = accessSetOf([Optional(Entities)]);
        expect(optEntities.everything).toBeTrue();

        const first = accessSetOf([FirstAvailable([A, B])]);
        expect(first.everything).toBeFalse();
        expect([...first.components].map(c => c.name).sort()).toEqual(['A', 'B']);
    });

    it('preserves GetEntity and world-reaching reach inside FirstAvailable', () => {
        const direct = accessSetOf([FirstAvailable([GetEntity, A])]);
        expect(direct.allComponents).toBeTrue();
        expect(direct.components.has(A)).toBeTrue();
        expect(direct.everything).toBeFalse();

        const nested = accessSetOf([FirstAvailable([Optional(GetEntity), A])]);
        expect(nested.allComponents).toBeTrue();
        expect(nested.components.has(A)).toBeTrue();
        expect(nested.everything).toBeFalse();

        const worldReach = accessSetOf([FirstAvailable([Entities, A])]);
        expect(worldReach.everything).toBeTrue();
        expect(worldReach.components.has(A)).toBeTrue();
    });

    it('treats EmitNow as world-reaching and never marks Emit or EmitNow read-only', () => {
        const emitOnly = accessSetOf([Emit], {
            readOnlyResources: new Set([Emit]),
        });
        expect(emitOnly.everything).toBeFalse();
        expect(emitOnly.resources.has(Emit)).toBeTrue();
        expect(emitOnly.readResources.size).toBe(0);

        const emitNow = accessSetOf([EmitNow], {
            readOnlyResources: new Set([EmitNow]),
        });
        expect(emitNow.everything).toBeTrue();
        expect(emitNow.resources.has(EmitNow)).toBeTrue();
        expect(emitNow.readResources.size).toBe(0);

        expect(sharedAccess(accessSetOf([EmitNow]), accessSetOf([A]))).toEqual(['*']);
    });

    it('treats ProvideArg conservatively because it holds GetEntity', () => {
        const provided = ProvideArg({
            provided: A,
            args: [B] as const,
            factory: b => b + 1,
        });
        const access = accessSetOf([provided]);
        expect(access.allComponents).toBeTrue();
        expect([...access.components].map(c => c.name).sort()).toEqual(['A', 'B']);
    });

    it('handles read-only declarations and never marks Emit, EmitNow, or world-reaching args read-only', () => {
        const access = accessSetOf([A, R, Emit, EmitNow, Entities], {
            readOnlyComponents: new Set([A]),
            readOnlyResources: new Set([R, Emit, EmitNow, Entities]),
        });
        expect(access.readComponents).toEqual(new Set([A]));
        expect(access.readResources).toEqual(new Set([R]));
        expect(access.everything).toBeTrue();
    });
});

describe('sharedAccess', () => {
    it('reports shared named components and resources, sorted', () => {
        expect(sharedAccess(accessSetOf([A, B, R]), accessSetOf([B, R, C])))
            .toEqual(['component:B', 'resource:R']);
        expect(sharedAccess(accessSetOf([A]), accessSetOf([B]))).toEqual([]);
    });

    it('ignores read/read sharing while preserving read/write conflicts', () => {
        const ro = {
            readOnlyComponents: new Set([A]),
            readOnlyResources: new Set([R]),
        };
        expect(sharedAccess(accessSetOf([A, R], ro), accessSetOf([A, R], ro)))
            .toEqual([]);
        expect(sharedAccess(accessSetOf([A], ro), accessSetOf([A])))
            .toEqual(['component:A']);
        expect(sharedAccess(accessSetOf([R]), accessSetOf([R], ro)))
            .toEqual(['resource:R']);
    });

    it('pairs GetEntity with any component and with another GetEntity', () => {
        expect(sharedAccess(accessSetOf([GetEntity]), accessSetOf([A, R])))
            .toEqual(['component:A']);
        expect(sharedAccess(accessSetOf([GetEntity]), accessSetOf([GetEntity])))
            .toEqual(['entity']);
        expect(sharedAccess(accessSetOf([GetEntity]), accessSetOf([R]))).toEqual([]);
    });

    it('reports * when one side reaches everything and the other touches anything', () => {
        expect(sharedAccess(accessSetOf([Entities]), accessSetOf([A]))).toEqual(['*']);
        expect(sharedAccess(accessSetOf([A]), accessSetOf([GetArg]))).toEqual(['*']);
        expect(sharedAccess(accessSetOf([Entities]), accessSetOf([UUID]))).toEqual([]);
        expect(sharedAccess(accessSetOf([Entities]), accessSetOf([SingletonComponent])))
            .toEqual([]);
    });
});

describe('order graph helpers', () => {
    it('computes transitive successors and predecessors through markers and phases', () => {
        const a = system('a', [A]);
        const phase = new Phase({ name: 'p' });
        const b = system('b', [A], { during: [phase], after: [a] });
        const c = system('c', [A], { after: [phase.endMarker] });
        const sortables: Sortable[] = [a, phase.startMarker, phase.endMarker, b, c];

        expect(successors(sortables).get(a)?.has(c)).toBeTrue();
        expect(predecessors(sortables).get(c)?.has(a)).toBeTrue();
        expect(predecessors(sortables).get(c)?.has(b)).toBeTrue();
        expect(findOrderCycles(sortables)).toEqual([]);
    });

    it('detects direct and transitive cycles', () => {
        const m1 = new Marker({ name: 'm1' });
        const m2 = new Marker({ name: 'm2', after: [m1] });
        const m3 = new Marker({ name: 'm3', after: [m2], before: [m1] });
        const cycles = findOrderCycles([m1, m2, m3]);
        expect(cycles.length).toBe(1);
        expect(cycles[0]!.map(s => s.name)).toEqual(['m1', 'm2', 'm3', 'm1']);
    });

    it('keeps distinct unnamed and same-named marker cycles separate', () => {
        const u1 = new Marker();
        const u2 = new Marker({ after: [u1] });
        const u3 = new Marker({ after: [u2], before: [u1] });
        const u4 = new Marker();
        const u5 = new Marker({ after: [u4] });
        const u6 = new Marker({ after: [u5], before: [u4] });
        const unnamedCycles = findOrderCycles([u1, u2, u3, u4, u5, u6]);
        expect(unnamedCycles.length).toBe(2);

        const s1 = new Marker({ name: 'dup' });
        const s2 = new Marker({ name: 'dup', after: [s1] });
        const s3 = new Marker({ name: 'dup', after: [s2], before: [s1] });
        const s4 = new Marker({ name: 'dup' });
        const s5 = new Marker({ name: 'dup', after: [s4] });
        const s6 = new Marker({ name: 'dup', after: [s5], before: [s4] });
        const sameNameCycles = findOrderCycles([s1, s2, s3, s4, s5, s6]);
        expect(sameNameCycles.length).toBe(2);
    });

    it('detects a self-contained cycle in systems registered on a World', () => {
        const a = system('a', [A]);
        const b = system('b', [A], { after: [a] });
        const bridge = new Marker({ name: 'bridge', after: [b], before: [a] });
        const world = new World('cyclic');
        world.addSystem(a).addSystem(b).addMarker(bridge);

        expect(() => world.systemNames).toThrowError(/Graph contains cycle/);
        const cycles = findOrderCycles(world.registeredSortables);
        expect(cycles.length).toBe(1);
        expect(cycles[0]!.map(s => s.name)).toEqual(['a', 'b', 'bridge', 'a']);
    });
});

describe('findAmbiguities', () => {
    it('reports unordered conflicting pairs and ignores disjoint ones', () => {
        const a = system('a', [A]);
        const b = system('b', [A, B]);
        const c = system('c', [C]);
        expect(pairNames([c, b, a])).toEqual(['a<->b']);
        // Duplicate sortable entries must not produce duplicate or self pairs.
        expect(pairNames([a, a, b, b, c])).toEqual(['a<->b']);
    });

    it('does not report SingletonComponent-only overlap', () => {
        const a = system('a', [SingletonComponent]);
        const b = system('b', [SingletonComponent]);
        expect(findAmbiguities([a, b])).toEqual([]);
    });

    it('respects explicit before, after, during, and Phase edges', () => {
        const a = system('a', [A]);
        const b = system('b', [A], { after: [a] });
        expect(pairNames([a, b])).toEqual([]);

        const c = system('c', [A], { before: [a] });
        expect(pairNames([a, c])).toEqual([]);

        const early = new Phase({ name: 'early' });
        const late = new Phase({ name: 'late', after: [early] });
        const inEarly = system('inEarly', [A], { during: [early] });
        const inLate = system('inLate', [A], { during: [late] });
        expect(pairNames([
            early.startMarker,
            early.endMarker,
            late.startMarker,
            late.endMarker,
            inEarly,
            inLate,
        ])).toEqual([]);
    });

    it('ignores pairs on disjoint events and includes shared event names', () => {
        const a = system('a', [A]);
        const b = system('b', [A], { events: [OtherEvent] });
        expect(findAmbiguities([a, b])).toEqual([]);

        const c = system('c', [A], { events: [StepEvent, OtherEvent] });
        const report = findAmbiguities([a, b, c]);
        expect(report.map(r => [r.a.name, r.b.name, r.events])).toEqual([
            ['a', 'c', ['step']],
            ['b', 'c', ['OtherEvent']],
        ]);
    });

    it('distinguishes read-only vs mutable conflicts when declared', () => {
        const r1 = system('r1', [R]);
        const r2 = system('r2', [R]);
        const w = system('w', [R]);
        const readOnly = new Map([
            [r1, { readOnlyResources: new Set([R]) }],
            [r2, { readOnlyResources: new Set([R]) }],
        ]);
        expect(pairNames([r1, r2, w], { readOnly })).toEqual(['r1<->w', 'r2<->w']);
    });

    it('sorts and formats reports deterministically', () => {
        const z = system('z', [A, R]);
        const y = system('y', [R]);
        const x = system('x', [A]);
        const report = findAmbiguities([z, y, x]);
        expect(formatAmbiguities(report)).toBe(
            'x <-> z [step]: component:A\ny <-> z [step]: resource:R\n2 ambiguous pair(s)',
        );
        expect(formatAmbiguities([])).toBe('0 ambiguous pair(s)');
    });
});

describe('reportAmbiguities', () => {
    it('inspects the world registered systems and markers', () => {
        const world = new World('ambiguous');
        world.resources.set(R, 0);
        const a = system('a', [R]);
        const b = system('b', [R]);
        world.addSystem(a).addSystem(b);

        expect(reportAmbiguities(world).map(({ a, b }) => [a.name, b.name]))
            .toEqual([['a', 'b']]);

        world.addMarker(new Marker({ name: 'between', after: [a], before: [b] }));
        expect(reportAmbiguities(world)).toEqual([]);
    });

    it('exposes systemNames in execution order', () => {
        const world = new World('ordered');
        const first = system('first', [SingletonComponent]);
        const second = system('second', [SingletonComponent], { after: [first] });
        world.addSystem(second).addSystem(first);
        expect(world.systemNames.indexOf('first'))
            .toBeLessThan(world.systemNames.indexOf('second'));
    });
});

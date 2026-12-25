import * as t from 'io-ts';
import 'jasmine';
import { Patch } from '../patch';
import { GetEntity } from '../arg_types';
import { Component } from '../component';
import { set } from '../datatypes/set';
import { Entity } from '../entity';
import { System } from '../system';
import { World } from '../world';
import { DeltaMaker, DeltaPlugin, DeltaResource, OptionalComponentDelta } from './delta_plugin';

const FooComponent = new Component<{ x: number }>('Foo');
const FooType = t.type({ x: t.number });
const BarComponent = new Component<{ y: string }>('Bar');
const BarType = t.type({ y: t.string });

const SetComponent = new Component<{ s: Set<string> }>('Set');
const SetType = t.type({ s: set(t.string) });
const BooleanComponent = new Component<boolean>('Boolean');
const NumberComponent = new Component<number>('Number');
const StringComponent = new Component<string>('String');
const NullComponent = new Component<null>('Null');
const UndefinedMarkerComponent =
    new Component<undefined>('UndefinedMarker');

const FooDelta: OptionalComponentDelta<{ x: number }, number> = {
    componentType: FooType,
    deltaType: t.number,
    getDelta(a, b) {
        if (a.x !== b.x) {
            return b.x;
        }
        return;
    },
    applyDelta(foo, delta) {
        foo.x = delta
    },
}

const BarDelta: OptionalComponentDelta<{ y: string }, Patch[]> = { componentType: BarType };
const SetDelta: OptionalComponentDelta<{ s: Set<string> }, Patch[]> = { componentType: SetType };


describe('Delta Plugin', () => {
    let world1: World;
    let world2: World;
    let deltaMaker1: DeltaMaker;
    let deltaMaker2: DeltaMaker;

    beforeEach(() => {
        world1 = new World();
        world1.addPlugin(DeltaPlugin);
        world2 = new World();
        world2.addPlugin(DeltaPlugin);

        const maybeDelta1 = world1.resources.get(DeltaResource);
        if (!maybeDelta1) {
            throw new Error('Expected world 1 to have delta resource');
        }
        deltaMaker1 = maybeDelta1;

        const maybeDelta2 = world2.resources.get(DeltaResource);
        if (!maybeDelta2) {
            throw new Error('Expected world 2 to have delta resource');
        }
        deltaMaker2 = maybeDelta2;

        deltaMaker1.addComponent(FooComponent, FooDelta);
        deltaMaker1.addComponent(BarComponent, BarDelta);
        deltaMaker1.addComponent(SetComponent, SetDelta);
        deltaMaker1.addComponent(BooleanComponent, {
            componentType: t.boolean,
        });
        deltaMaker1.addComponent(NumberComponent, {
            componentType: t.number,
            deltaType: t.number,
            applyDelta: (_value, delta) => delta,
        });
        deltaMaker1.addComponent(StringComponent, {
            componentType: t.string,
            deltaType: t.string,
            applyDelta: (_value, delta) => delta,
        });
        deltaMaker1.addComponent(NullComponent, {
            componentType: t.null,
        });
        deltaMaker1.addComponent(UndefinedMarkerComponent, {
            componentType: t.undefined,
        });

        deltaMaker2.addComponent(FooComponent, FooDelta);
        deltaMaker2.addComponent(BarComponent, BarDelta);
        deltaMaker2.addComponent(SetComponent, SetDelta);
        deltaMaker2.addComponent(BooleanComponent, {
            componentType: t.boolean,
        });
        deltaMaker2.addComponent(NumberComponent, {
            componentType: t.number,
            deltaType: t.number,
            applyDelta: (_value, delta) => delta,
        });
        deltaMaker2.addComponent(StringComponent, {
            componentType: t.string,
            deltaType: t.string,
            applyDelta: (_value, delta) => delta,
        });
        deltaMaker2.addComponent(NullComponent, {
            componentType: t.null,
        });
        deltaMaker2.addComponent(UndefinedMarkerComponent, {
            componentType: t.undefined,
        });
    });

    it('sends the state of new components', () => {
        const entity = new Entity()
            .setName('Test Entity')
            .addComponent(FooComponent, { x: 123 })
            .addComponent(BarComponent, { y: 'Hello' });

        const firstDelta = deltaMaker1.getDelta(entity);
        if (!firstDelta?.componentStates) {
            fail('Expected firstDelta to have component states');
            return;
        }

        expect([...firstDelta.componentStates.keys()])
            .toEqual(['Foo', 'Bar']);

        expect(firstDelta.componentDeltas).toBeUndefined();
        expect(firstDelta.removeComponents).toBeUndefined();

        const secondDelta = deltaMaker1.getDelta(entity);
        expect(secondDelta).toBeUndefined();
    });

    it('sends the state of replaced components', () => {
        const entity = new Entity()
            .setName('Test Entity')
            .addComponent(FooComponent, { x: 123 })
            .addComponent(BarComponent, { y: 'Hello' });

        const firstDelta = deltaMaker1.getDelta(entity);
        if (!firstDelta?.componentStates) {
            fail('Expected firstDelta to have component states');
            return;
        }

        expect([...firstDelta.componentStates.keys()])
            .toEqual(['Foo', 'Bar']);

        expect(firstDelta.componentDeltas).toBeUndefined();
        expect(firstDelta.removeComponents).toBeUndefined();

        entity.components.set(FooComponent, { x: 456 });

        const secondDelta = deltaMaker1.getDelta(entity);
        if (!secondDelta?.componentStates) {
            fail('Expected secondDelta to have component states');
            return;
        }
        expect([...secondDelta.componentStates.keys()])
            .toEqual(['Foo']);

        expect(secondDelta.componentDeltas).toBeUndefined();
        expect(secondDelta.removeComponents).toBeUndefined();
    });

    it('creates new components that were sent', () => {
        const entity = new Entity()
            .setName('Test Entity')
            .addComponent(FooComponent, { x: 123 })
            .addComponent(BarComponent, { y: 'Hello' });

        const delta = deltaMaker1.getDelta(entity);
        if (!delta) {
            fail('Expected delta to be defined');
            return;
        }

        const entity2 = new Entity();
        deltaMaker2.applyDelta(entity2, delta);

        expect(entity2.components.get(FooComponent))
            .toEqual(entity.components.get(FooComponent));

        expect(entity2.components.get(BarComponent))
            .toEqual(entity.components.get(BarComponent));
    });

    it('updates components with deltas', () => {
        const entity = new Entity()
            .setName('Test Entity')
            .addComponent(FooComponent, { x: 123 })
            .addComponent(BarComponent, { y: 'Hello' })
            .addComponent(SetComponent, { s: new Set(['asdf']) });

        const entity2 = new Entity(entity.name, entity.components);

        const fooBarSystem = new System({
            name: 'FooBarSystem',
            args: [FooComponent, BarComponent] as const,
            step: (foo, bar) => {
                foo.x += 1;
                bar.y = String(foo.x);
            }
        });

        world1.addSystem(fooBarSystem);
        world1.entities.set('test entity uuid', entity);

        // Skip the first delta since it will send the state
        // of each new component.
        deltaMaker1.getDelta(entity);
        world1.step();
        const delta2 = deltaMaker1.getDelta(entity);
        if (!delta2) {
            fail('Expected delta2 to be defined');
            return;
        }

        deltaMaker2.applyDelta(entity2, delta2);

        expect(delta2.componentDeltas).toBeDefined();
        expect(delta2.componentStates).toBeUndefined();
        expect(delta2.removeComponents).toBeUndefined();
        expect([...delta2.componentDeltas!.keys()]).toEqual(['Foo', 'Bar']);

        expect(entity.components.get(FooComponent)).toEqual({ x: 124 });
        expect(entity2.components.get(FooComponent)).toEqual({ x: 124 });

        expect(entity.components.get(BarComponent)).toEqual({ y: '124' });
        expect(entity2.components.get(BarComponent)).toEqual({ y: '124' });
    });

    it('removes deleted components', () => {
        const entity = new Entity()
            .setName('Test Entity')
            .addComponent(FooComponent, { x: 123 })
            .addComponent(BarComponent, { y: 'Hello' });

        const entity2 = new Entity(entity.name, entity.components);

        const removeFooSystem = new System({
            name: 'FooBarSystem',
            args: [GetEntity, FooComponent] as const,
            step: (entity) => {
                entity.components.delete(FooComponent);
            }
        });

        world1.addSystem(removeFooSystem);
        world1.entities.set('test entity uuid', entity);

        // Skip the first delta since it will send the state
        // of each new component.
        deltaMaker1.getDelta(entity);
        world1.step();
        const delta2 = deltaMaker1.getDelta(entity);
        if (!delta2) {
            fail('Expected delta2 to be defined');
            return;
        }

        expect(entity2.components.get(FooComponent)).toEqual({ x: 123 });
        deltaMaker2.applyDelta(entity2, delta2);
        expect(entity2.components.get(FooComponent)).toBeUndefined();

        expect(delta2.componentDeltas).toBeUndefined();
        expect(delta2.componentStates).toBeUndefined();
        expect(delta2.removeComponents).toEqual(new Set(['Foo']));
    });

    it('does not report a component as changed when untracking', () => {
        // Untracking finishes Immer drafts. That is a representation change,
        // not a value change: reporting it re-runs every Provide watching one
        // of the entity's components, which rebuilds derived gameplay state
        // (weapon counts, reload accumulators, physics) and discards live
        // local input. Regression test for firing intent lost every step.
        const entity = new Entity()
            .setName('Test Entity')
            .addComponent(FooComponent, { x: 1 })
            .addComponent(BarComponent, { y: 'Hello' });
        world1.entities.set('test entity uuid', entity);

        // Draft the components so untrack has drafts to finish.
        deltaMaker1.getDelta(entity);
        world1.step();

        const changed: string[] = [];
        world1.entities.events.changeComponent.subscribe(
            ([, , component]) => changed.push(component.name));

        deltaMaker1.untrack(entity);

        expect(changed).toEqual([]);
        expect(entity.components.get(FooComponent)).toEqual({ x: 1 });
        expect(entity.components.get(BarComponent)).toEqual({ y: 'Hello' });
    });

    it('keeps a local edit outbound across a remote update', () => {
        const entity = new Entity()
            .setName('Test Entity')
            .addComponent(FooComponent, { x: 1 })
            .addComponent(BarComponent, { y: 'local' });
        world1.entities.set('test entity uuid', entity);
        deltaMaker1.getDelta(entity);
        deltaMaker1.clearDirty(entity);

        entity.components.set(BarComponent, { y: 'local edit' });
        deltaMaker1.applyRemoteUpdate(entity, () => {
            entity.components.set(FooComponent, { x: 42 });
        });

        expect(entity.components.get(FooComponent)).toEqual({ x: 42 });
        expect(entity.components.get(BarComponent)).toEqual({ y: 'local edit' });
        const delta = deltaMaker1.getDelta(entity);
        expect(delta?.componentStates?.has('Bar')
            || delta?.componentDeltas?.has('Bar')).toBeTrue();
    });

    it('does not duplicate a local array push when a remote patch arrives on the same component', () => {
        const ListComponent = new Component<{ count: number; items: string[] }>('List');
        deltaMaker1.addComponent(ListComponent, {
            componentType: t.type({ count: t.number, items: t.array(t.string) }),
        });
        deltaMaker2.addComponent(ListComponent, {
            componentType: t.type({ count: t.number, items: t.array(t.string) }),
        });

        const serverEntity = new Entity().addComponent(ListComponent, { count: 0, items: [] });
        const clientEntity = new Entity().addComponent(ListComponent, { count: 0, items: [] });
        deltaMaker1.getDelta(serverEntity);
        deltaMaker1.clearDirty(serverEntity);
        deltaMaker2.getDelta(clientEntity);
        deltaMaker2.clearDirty(clientEntity);

        // Local server edit pushes to `items` (non-idempotent Immer `add` patch).
        serverEntity.components.get(ListComponent)!.items.push('Food');
        // Concurrent remote client edit updates `count`.
        clientEntity.components.get(ListComponent)!.count = 5;
        const remoteDelta = deltaMaker2.getDelta(clientEntity)!;

        deltaMaker1.applyRemoteDelta(serverEntity, remoteDelta);

        expect(serverEntity.components.get(ListComponent)).toEqual({
            count: 5,
            items: ['Food'],
        });
        const outbound = deltaMaker1.getDelta(serverEntity);
        expect(outbound?.componentDeltas?.has('List')).toBeTrue();
    });

    it('tracks an initial boolean without drafting it', () => {
        const entity = new Entity()
            .addComponent(BooleanComponent, true);

        let delta: ReturnType<DeltaMaker['getDelta']> = undefined;
        expect(() => {
            delta = deltaMaker1.getDelta(entity);
        }).not.toThrow();

        expect(delta!.componentStates?.get(BooleanComponent.name)).toBeTrue();
        expect(entity.components.get(BooleanComponent)).toBeTrue();
        expect(deltaMaker1.getDelta(entity)).toBeUndefined();
    });

    it('sends primitive replacements as full states', () => {
        const entity = new Entity()
            .addComponent(BooleanComponent, true)
            .addComponent(NumberComponent, 0)
            .addComponent(StringComponent, '')
            .addComponent(NullComponent, null);

        const initial = deltaMaker1.getDelta(entity);
        expect(initial?.componentStates).toEqual(new Map<string, unknown>([
            [BooleanComponent.name, true],
            [NumberComponent.name, 0],
            [StringComponent.name, ''],
            [NullComponent.name, null],
        ]));

        entity.components.set(BooleanComponent, true);
        entity.components.set(NumberComponent, 0);
        entity.components.set(StringComponent, '');
        entity.components.set(NullComponent, null);
        expect(deltaMaker1.getDelta(entity)).toBeUndefined();

        entity.components.set(BooleanComponent, false);
        entity.components.set(NumberComponent, 1);
        entity.components.set(StringComponent, 'changed');
        const replacement = deltaMaker1.getDelta(entity);

        expect(replacement?.componentStates)
            .toEqual(new Map<string, unknown>([
                [BooleanComponent.name, false],
                [NumberComponent.name, 1],
                [StringComponent.name, 'changed'],
            ]));
        expect(replacement?.componentDeltas).toBeUndefined();
        expect(deltaMaker1.getDelta(entity)).toBeUndefined();
    });

    it('distinguishes an absent component from a present undefined marker', () => {
        const entity = new Entity().addComponent(FooComponent, { x: 1 });
        deltaMaker1.getDelta(entity);

        entity.components.set(UndefinedMarkerComponent, undefined);
        const added = deltaMaker1.getDelta(entity);
        expect(added?.componentStates?.has(UndefinedMarkerComponent.name))
            .toBeTrue();
        expect(added?.componentStates?.get(UndefinedMarkerComponent.name))
            .toBeUndefined();
    });

    it('tracks primitive removal and re-addition', () => {
        const entity = new Entity()
            .addComponent(BooleanComponent, false);
        deltaMaker1.getDelta(entity);

        entity.components.delete(BooleanComponent);
        const removed = deltaMaker1.getDelta(entity);
        expect(removed?.removeComponents)
            .toEqual(new Set([BooleanComponent.name]));

        entity.components.set(BooleanComponent, false);
        const readded = deltaMaker1.getDelta(entity);
        expect(readded?.componentStates?.has(BooleanComponent.name)).toBeTrue();
        expect(readded?.componentStates?.get(BooleanComponent.name)).toBeFalse();
    });

    it('does not advertise removal of components it does not replicate', () => {
        const LocalOnly = new Component<{ n: number }>('LocalOnly');
        const entity = new Entity()
            .addComponent(FooComponent, { x: 1 })
            .addComponent(LocalOnly, { n: 1 });
        world1.entities.set('local-only uuid', entity);
        deltaMaker1.getDelta(entity);
        entity.components.delete(LocalOnly);
        const delta = deltaMaker1.getDelta(entity);
        expect(delta).toBeUndefined();
    });

    it('applies states and deltas over falsy primitive values', () => {
        const entity = new Entity()
            .addComponent(BooleanComponent, false)
            .addComponent(NumberComponent, 0)
            .addComponent(StringComponent, '');

        const stateMissing = deltaMaker2.applyDelta(entity, {
            componentStates: new Map<string, unknown>([
                [BooleanComponent.name, true],
                [NumberComponent.name, 2],
                [StringComponent.name, 'state'],
            ]),
        });
        expect(stateMissing.size).toBe(0);
        expect(entity.components.get(BooleanComponent)).toBeTrue();
        expect(entity.components.get(NumberComponent)).toBe(2);
        expect(entity.components.get(StringComponent)).toBe('state');

        entity.components.set(NumberComponent, 0);
        entity.components.set(StringComponent, '');
        const deltaMissing = deltaMaker2.applyDelta(entity, {
            componentDeltas: new Map<string, unknown>([
                [NumberComponent.name, 3],
                [StringComponent.name, 'delta'],
            ]),
        });
        expect(deltaMissing.size).toBe(0);
        expect(entity.components.get(NumberComponent)).toBe(3);
        expect(entity.components.get(StringComponent)).toBe('delta');
    });

    it('retries after a component codec throws without consuming state', () => {
        const ThrowingComponent =
            new Component<{ value: number }>('ThrowingCodec');
        const ValueType = t.type({ value: t.number });
        let shouldThrow = true;
        const ThrowingType = new t.Type<
            { value: number },
            unknown,
            unknown
        >(
            'ThrowingType',
            ValueType.is,
            ValueType.validate,
            value => {
                if (shouldThrow) {
                    shouldThrow = false;
                    throw new Error('codec failed');
                }
                return ValueType.encode(value);
            },
        );
        deltaMaker1.addComponent(ThrowingComponent, {
            componentType: ThrowingType,
        });
        const entity = new Entity()
            .addComponent(ThrowingComponent, { value: 1 });

        expect(() => deltaMaker1.getDelta(entity))
            .toThrowError('codec failed');
        expect(entity.components.get(ThrowingComponent)).toEqual({ value: 1 });

        const retry = deltaMaker1.getDelta(entity);
        expect(retry?.componentStates?.get(ThrowingComponent.name))
            .toEqual({ value: 1 });
    });

    it('retries after a custom delta throws without corrupting baseline', () => {
        const ThrowingComponent =
            new Component<{ value: number }>('ThrowingDelta');
        const ValueType = t.type({ value: t.number });
        let shouldThrow = true;
        deltaMaker1.addComponent(ThrowingComponent, {
            componentType: ValueType,
            getDelta: (_a, _b, patches) => {
                if (shouldThrow) {
                    shouldThrow = false;
                    throw new Error('delta failed');
                }
                return patches.length > 0 ? patches : undefined;
            },
        });
        const entity = new Entity()
            .addComponent(ThrowingComponent, { value: 1 });
        deltaMaker1.getDelta(entity);

        entity.components.get(ThrowingComponent)!.value = 2;
        expect(() => deltaMaker1.getDelta(entity))
            .toThrowError('delta failed');
        expect(entity.components.get(ThrowingComponent)!.value).toBe(2);

        const retry = deltaMaker1.getDelta(entity);
        expect(retry?.componentDeltas?.get(ThrowingComponent.name))
            .toEqual([{ op: 'replace', path: ['value'], value: 2 }]);

        entity.components.get(ThrowingComponent)!.value = 3;
        const subsequent = deltaMaker1.getDelta(entity);
        expect(subsequent?.componentDeltas?.has(ThrowingComponent.name))
            .toBeTrue();
    });

    it('preserves untouched Stat throttled recharge and sharp damage across applyRemoteUpdate and applyRemoteDelta', () => {
        // Minimal self-tracking Stat analogue matching HealthPlugin's snapshotValue/isSnapshotDirty contract
        class TrackedStat {
            changed = false;
            markSentCalls = 0;
            lastSentValue: number;
            throttled = true;
            constructor(public current: number) {
                this.lastSentValue = current;
            }
            set(next: number) {
                if (next !== this.current) {
                    this.current = next;
                    this.changed = true;
                }
            }
            hasPendingDelta(): boolean {
                if (!this.changed) return false;
                // Sharp loss goes out immediately; small recharge waits until unthrottled.
                return this.current < this.lastSentValue || !this.throttled;
            }
            markSent() {
                this.markSentCalls++;
                this.lastSentValue = this.current;
                this.changed = false;
            }
        }

        const StatCodec = new t.Type<TrackedStat, { current: number }, unknown>(
            'TrackedStat',
            (u): u is TrackedStat => u instanceof TrackedStat,
            (u, c) => t.type({ current: t.number }).validate(u, c)._tag === 'Right'
                ? t.success(new TrackedStat((u as { current: number }).current))
                : t.failure(u, c),
            s => ({ current: s.current }),
        );
        const StatDeltaCodec = t.partial({ current: t.number });
        const StatComponent = new Component<TrackedStat>('TrackedStat');

        deltaMaker1.addComponent(StatComponent, {
            componentType: StatCodec,
            deltaType: StatDeltaCodec,
            snapshotValue: s => {
                s.markSent();
                return s;
            },
            isSnapshotDirty: (_a, b) => b.hasPendingDelta(),
            getDelta: (_a, b) => {
                if (!b.hasPendingDelta()) return undefined;
                const val = b.current;
                b.changed = false;
                b.lastSentValue = val;
                return { current: val };
            },
            applyDelta: (s, d) => {
                if (d.current !== undefined) s.current = d.current;
            },
        });

        const stat = new TrackedStat(50);
        const entity = new Entity()
            .addComponent(FooComponent, { x: 1 })
            .addComponent(StatComponent, stat);
        deltaMaker1.getDelta(entity);
        deltaMaker1.clearDirty(entity);
        expect(stat.markSentCalls).toBe(1);

        // 1. Throttled recharge on Stat + remote delta on Foo must NOT call markSent() or clear changed!
        stat.set(50.5);
        expect(stat.changed).toBeTrue();
        expect(stat.hasPendingDelta()).toBeFalse();

        deltaMaker1.applyRemoteUpdate(entity, () => {
            entity.components.set(FooComponent, { x: 2 });
        });
        deltaMaker1.applyRemoteDelta(entity, {
            componentDeltas: new Map([
                [FooComponent.name, [{ op: 'replace', path: ['x'], value: 3 }]],
            ]),
        });
        expect(stat.markSentCalls).toBe(1);
        expect(stat.changed).toBeTrue();

        // Once throttle window opens, recharge is still emitted!
        stat.throttled = false;
        const rechargeDelta = deltaMaker1.getDelta(entity);
        expect(rechargeDelta?.componentDeltas?.get(StatComponent.name)).toEqual({ current: 50.5 });

        // 2. Sharp damage on Stat + remote update on Foo must NOT drop damage!
        stat.throttled = true;
        stat.set(20);
        expect(stat.hasPendingDelta()).toBeTrue();

        deltaMaker1.applyRemoteUpdate(entity, () => {
            entity.components.set(FooComponent, { x: 4 });
        });
        expect(stat.hasPendingDelta()).toBeTrue();
        const damageDelta = deltaMaker1.getDelta(entity);
        expect(damageDelta?.componentDeltas?.get(StatComponent.name)).toEqual({ current: 20 });
        expect(damageDelta?.componentStates?.has(FooComponent.name)).toBeFalsy();
        expect(damageDelta?.componentDeltas?.has(FooComponent.name)).toBeFalsy();
    });

    it('preserves pending in-place snapshotValue component mutations (FireIntent analogue) across remote updates', () => {
        const IntentCodec = t.type({ shots: t.array(t.number) });
        const IntentComponent = new Component<{ shots: number[] }>('FireIntentTest');
        deltaMaker1.addComponent(IntentComponent, {
            componentType: IntentCodec,
            deltaType: IntentCodec,
            snapshotValue: intent => ({ shots: [...intent.shots] }),
            isSnapshotDirty: (prev, curr) => curr.shots.length > prev.shots.length,
            getDelta: (prev, curr) => curr.shots.length > prev.shots.length
                ? { shots: curr.shots.slice(prev.shots.length) }
                : undefined,
            applyDelta: (intent, delta) => {
                intent.shots.push(...delta.shots);
            },
        });

        const entity = new Entity()
            .addComponent(FooComponent, { x: 1 })
            .addComponent(IntentComponent, { shots: [] });
        deltaMaker1.getDelta(entity);
        deltaMaker1.clearDirty(entity);

        // In-place local mutation on snapshotValue component
        entity.components.get(IntentComponent)!.shots.push(101);

        deltaMaker1.applyRemoteUpdate(entity, () => {
            entity.components.set(FooComponent, { x: 7 });
        });
        deltaMaker1.applyRemoteDelta(entity, {
            componentDeltas: new Map([
                [FooComponent.name, [{ op: 'replace', path: ['x'], value: 8 }]],
            ]),
        });

        const outbound = deltaMaker1.getDelta(entity);
        expect(outbound?.componentDeltas?.get(IntentComponent.name)).toEqual({ shots: [101] });
        expect(outbound?.componentStates?.has(FooComponent.name)).toBeFalsy();
        expect(outbound?.componentDeltas?.has(FooComponent.name)).toBeFalsy();
    });

    it('applyRemoteDelta with mergeComponent preserves local array push without duplication and diffs only merged vs remote', () => {
        const ListComponent = new Component<{ count: number; items: string[] }>('MergedList');
        const ListCodec = t.type({ count: t.number, items: t.array(t.string) });
        deltaMaker1.addComponent(ListComponent, { componentType: ListCodec });
        deltaMaker2.addComponent(ListComponent, { componentType: ListCodec });

        const localEntity = new Entity().addComponent(ListComponent, { count: 0, items: ['A'] });
        const remoteEntity = new Entity().addComponent(ListComponent, { count: 0, items: ['A'] });
        deltaMaker1.getDelta(localEntity);
        deltaMaker1.clearDirty(localEntity);
        deltaMaker2.getDelta(remoteEntity);
        deltaMaker2.clearDirty(remoteEntity);

        // Local pushes 'B' while remote updates count to 5
        localEntity.components.get(ListComponent)!.items.push('B');
        remoteEntity.components.get(ListComponent)!.count = 5;
        const remoteDelta = deltaMaker2.getDelta(remoteEntity)!;

        deltaMaker1.applyRemoteDelta(localEntity, remoteDelta, (_comp, local, remote) => {
            const l = local as { count: number; items: string[] };
            const r = remote as { count: number; items: string[] };
            return { count: r.count, items: [...l.items] };
        });

        // Must NOT replay pending push a second time!
        expect(localEntity.components.get(ListComponent)).toEqual({
            count: 5,
            items: ['A', 'B'],
        });

        const outbound = deltaMaker1.getDelta(localEntity);
        expect(outbound?.componentDeltas?.get(ListComponent.name)).toEqual([
            { op: 'add', path: ['items', 1], value: 'B' },
        ]);
    });

    it('applyRemoteDelta with remote-wins mergeComponent discards rejected local edits without re-applying them', () => {
        const AuthComponent = new Component<{ credits: number; fuel: number }>('ServerAuth');
        const AuthCodec = t.type({ credits: t.number, fuel: t.number });
        deltaMaker1.addComponent(AuthComponent, { componentType: AuthCodec });
        deltaMaker2.addComponent(AuthComponent, { componentType: AuthCodec });

        const clientEntity = new Entity().addComponent(AuthComponent, { credits: 100, fuel: 50 });
        const serverEntity = new Entity().addComponent(AuthComponent, { credits: 100, fuel: 50 });
        deltaMaker1.getDelta(clientEntity);
        deltaMaker1.clearDirty(clientEntity);
        deltaMaker2.getDelta(serverEntity);
        deltaMaker2.clearDirty(serverEntity);

        // Unauthoritative local edit on credits; authoritative server delta updates fuel.
        clientEntity.components.get(AuthComponent)!.credits = 999999;
        serverEntity.components.get(AuthComponent)!.fuel = 40;
        const serverDelta = deltaMaker2.getDelta(serverEntity)!;

        deltaMaker1.applyRemoteDelta(
            clientEntity,
            serverDelta,
            (_comp, _local, remote) => remote,
        );

        expect(clientEntity.components.get(AuthComponent)).toEqual({
            credits: 100,
            fuel: 40,
        });
        expect(deltaMaker1.getDelta(clientEntity)).toBeUndefined();
    });

    it('mutates Stat in-place with zero encode/decode calls on applyRemoteDelta when no merge policy applies', () => {
        class InPlaceStat {
            changed = false;
            constructor(public current: number) { }
            hasPendingDelta() { return this.changed; }
            markSent() { this.changed = false; }
        }
        let encodeCalls = 0;
        let decodeCalls = 0;
        const InPlaceStatCodec = new t.Type<InPlaceStat, { current: number }, unknown>(
            'InPlaceStat',
            (u): u is InPlaceStat => u instanceof InPlaceStat,
            (u, c) => {
                decodeCalls++;
                return t.type({ current: t.number }).validate(u, c)._tag === 'Right'
                    ? t.success(new InPlaceStat((u as { current: number }).current))
                    : t.failure(u, c);
            },
            s => {
                encodeCalls++;
                return { current: s.current };
            },
        );
        const StatComp = new Component<InPlaceStat>('InPlaceStatComp');
        deltaMaker1.addComponent(StatComp, {
            componentType: InPlaceStatCodec,
            deltaType: t.partial({ current: t.number }),
            snapshotValue: s => {
                s.markSent();
                return s;
            },
            isSnapshotDirty: (_a, b) => b.hasPendingDelta(),
            getDelta: (_a, b) => (b.hasPendingDelta() ? { current: b.current } : undefined),
            applyDelta: (s, d) => {
                if (d.current !== undefined) s.current = d.current;
            },
        });

        const stat = new InPlaceStat(100);
        const entity = new Entity().addComponent(StatComp, stat);
        deltaMaker1.getDelta(entity);
        deltaMaker1.clearDirty(entity);
        encodeCalls = 0;
        decodeCalls = 0;

        let mergeCalled = false;
        deltaMaker1.applyRemoteDelta(
            entity,
            {
                componentDeltas: new Map<string, unknown>([
                    [StatComp.name, { current: 75 }],
                ]),
            },
            (_comp, _local, remote) => {
                mergeCalled = true;
                return remote;
            },
            () => false,
        );

        expect(mergeCalled).toBeFalse();
        expect(encodeCalls).toBe(0);
        expect(decodeCalls).toBe(0);
        expect(entity.components.get(StatComp)).toBe(stat);
        expect(stat.current).toBe(75);
    });

    it('preserves pending local edits on non-merge components and falls back when componentStates merge returns undefined', () => {
        const PairComponent = new Component<{ a: number; b: number }>('NonMergePair');
        const PairCodec = t.type({ a: t.number, b: t.number });
        deltaMaker1.addComponent(PairComponent, { componentType: PairCodec });
        deltaMaker2.addComponent(PairComponent, { componentType: PairCodec });

        const localEntity = new Entity().addComponent(PairComponent, { a: 1, b: 1 });
        const remoteEntity = new Entity().addComponent(PairComponent, { a: 1, b: 1 });
        deltaMaker1.getDelta(localEntity);
        deltaMaker1.clearDirty(localEntity);
        deltaMaker2.getDelta(remoteEntity);
        deltaMaker2.clearDirty(remoteEntity);

        // Local edits `a`, remote edits `b`. With hasMergePolicy returning false,
        // local edits on non-merge components must be preserved across applyRemoteDelta.
        localEntity.components.get(PairComponent)!.a = 10;
        remoteEntity.components.get(PairComponent)!.b = 20;
        const remoteDelta = deltaMaker2.getDelta(remoteEntity)!;

        deltaMaker1.applyRemoteDelta(
            localEntity,
            remoteDelta,
            (_comp, _local, remote) => remote,
            () => false,
        );

        expect(localEntity.components.get(PairComponent)).toEqual({ a: 10, b: 20 });
        const outbound = deltaMaker1.getDelta(localEntity);
        expect(outbound?.componentDeltas?.get(PairComponent.name)).toEqual([
            { op: 'replace', path: ['a'], value: 10 },
        ]);

        // Returning undefined from mergeComponent on componentStates falls back to default remote apply.
        deltaMaker1.applyRemoteDelta(
            localEntity,
            {
                componentStates: new Map<string, unknown>([
                    [PairComponent.name, { a: 55, b: 66 }],
                ]),
            },
            () => undefined,
            () => true,
        );
        expect(localEntity.components.get(PairComponent)).toEqual({ a: 55, b: 66 });
    });

    it('reports deleted undefined-valued marker components as dirty in isDirty and isComponentDirty', () => {
        const entity = new Entity().addComponent(UndefinedMarkerComponent, undefined);
        deltaMaker1.getDelta(entity);
        deltaMaker1.clearDirty(entity);

        expect(deltaMaker1.isDirty(entity)).toBeFalse();
        expect(deltaMaker1.isComponentDirty(entity, UndefinedMarkerComponent)).toBeFalse();

        // Populate checkList via isDirty while clean, then delete the marker and clear the flag
        // to exercise the checkList loop in isDirty as well as isComponentDirty.
        entity.components.delete(UndefinedMarkerComponent);
        deltaMaker1.clearDirty(entity);

        expect(deltaMaker1.isComponentDirty(entity, UndefinedMarkerComponent)).toBeTrue();
        expect(deltaMaker1.isDirty(entity)).toBeTrue();
        const removed = deltaMaker1.getDelta(entity);
        expect(removed?.removeComponents).toEqual(new Set([UndefinedMarkerComponent.name]));
        expect(deltaMaker1.isComponentDirty(entity, UndefinedMarkerComponent)).toBeFalse();
    });

    it('does not mutate opaque non-self-tracking class baselines in-place during applyRemoteUpdate', () => {
        class OpaqueBox {
            constructor(public value: number) { }
        }
        const OpaqueCodec = new t.Type<OpaqueBox, { value: number }, unknown>(
            'OpaqueBox',
            (u): u is OpaqueBox => u instanceof OpaqueBox,
            (u, c) => t.type({ value: t.number }).validate(u, c)._tag === 'Right'
                ? t.success(new OpaqueBox((u as { value: number }).value))
                : t.failure(u, c),
            box => ({ value: box.value }),
        );
        const OpaqueComp = new Component<OpaqueBox>('OpaqueBoxComp');
        const baselines: OpaqueBox[] = [];
        deltaMaker1.addComponent(OpaqueComp, {
            componentType: OpaqueCodec,
            snapshotValue: box => {
                const snap = new OpaqueBox(box.value);
                baselines.push(snap);
                return snap;
            },
            isSnapshotDirty: (a, b) => a.value !== b.value,
            getDelta: (a, b) => (a.value !== b.value ? [{ op: 'replace', path: ['value'], value: b.value }] : undefined),
        });

        const entity = new Entity().addComponent(OpaqueComp, new OpaqueBox(1));
        deltaMaker1.getDelta(entity);
        deltaMaker1.clearDirty(entity);
        const firstBaseline = baselines[0];

        // Dirty locally, then apply a remote update that changes the value.
        entity.components.get(OpaqueComp)!.value = 2;
        deltaMaker1.applyRemoteUpdate(entity, () => {
            entity.components.get(OpaqueComp)!.value = 3;
        });

        // Original opaque baseline object must never be mutated in place.
        expect(firstBaseline.value).toBe(1);
        expect(entity.components.get(OpaqueComp)!.value).toBe(3);
        expect(deltaMaker1.getDelta(entity)).toBeUndefined();
    });

    it('incrementally patches owned baselines without aliasing mutated nested values', () => {
        const NestedComp = new Component<{ fuel: number; nested: { count: number } }>('NestedIncrementalComp');
        const NestedType = t.type({ fuel: t.number, nested: t.type({ count: t.number }) });
        deltaMaker1.addComponent(NestedComp, { componentType: NestedType });
        deltaMaker2.addComponent(NestedComp, { componentType: NestedType });

        const entity = new Entity().addComponent(NestedComp, { fuel: 100, nested: { count: 1 } });
        const initial = deltaMaker1.getDelta(entity);
        expect(initial).toBeDefined();

        const receiver = new Entity();
        deltaMaker2.applyDelta(receiver, initial!);

        // Single-field scalar update (like 60 Hz fuel regen)
        const state = entity.components.get(NestedComp)!;
        state.fuel = 101;
        const d1 = deltaMaker1.getDelta(entity);
        expect(d1?.componentDeltas?.has(NestedComp.name)).toBeTrue();
        deltaMaker2.applyDelta(receiver, d1!);
        expect(receiver.components.get(NestedComp)).toEqual({ fuel: 101, nested: { count: 1 } });
        expect(deltaMaker1.isDirty(entity)).toBeFalse();

        // Mutating a newly assigned nested object after getDelta must still be detected as dirty
        const replacement = { count: 2 };
        state.nested = replacement;
        const d2 = deltaMaker1.getDelta(entity);
        expect(d2?.componentDeltas?.has(NestedComp.name)).toBeTrue();
        deltaMaker2.applyDelta(receiver, d2!);
        expect(receiver.components.get(NestedComp)).toEqual({ fuel: 101, nested: { count: 2 } });

        replacement.count = 3;
        expect(deltaMaker1.isDirty(entity)).toBeTrue();
        const d3 = deltaMaker1.getDelta(entity);
        deltaMaker2.applyDelta(receiver, d3!);
        expect(receiver.components.get(NestedComp)).toEqual({ fuel: 101, nested: { count: 3 } });
    });

    it('returns missing components from applyRemoteDelta so callers can request full state', () => {
        const HealthComp = new Component<{ hp: number }>('RemoteMissingHealth');
        const HealthCodec = t.type({ hp: t.number });
        deltaMaker1.addComponent(HealthComp, { componentType: HealthCodec });
        deltaMaker2.addComponent(HealthComp, { componentType: HealthCodec });

        const source = new Entity().addComponent(HealthComp, { hp: 100 });
        deltaMaker1.getDelta(source); // establish baseline
        source.components.get(HealthComp)!.hp = 80;
        const patchDelta = deltaMaker1.getDelta(source)!;
        expect(patchDelta.componentDeltas?.has(HealthComp.name)).toBeTrue();

        // Target entity is missing HealthComp — applyRemoteDelta must report it!
        const target = new Entity();
        const missing = deltaMaker2.applyRemoteDelta(target, patchDelta);
        expect(missing.size).toBe(1);
        expect([...missing].map(c => c.name)).toEqual([HealthComp.name]);
    });

    it('scans steady-state components once per getDelta without double-scanning via isDirty', () => {
        const CounterComp = new Component<{ n: number }>('SingleScanCounter');
        const CounterCodec = t.type({ n: t.number });
        let dirtyChecks = 0;
        deltaMaker1.addComponent(CounterComp, {
            componentType: CounterCodec,
            snapshotValue: v => ({ n: v.n }),
            isSnapshotDirty: (base, cur) => {
                dirtyChecks++;
                return base.n !== cur.n;
            },
            getDelta: (base, cur) => (
                base.n !== cur.n ? [{ op: 'replace', path: ['n'], value: cur.n }] : undefined
            ),
        });

        const entity = new Entity().addComponent(CounterComp, { n: 0 });
        // Initial full state establishes baseline and clears dirty flag.
        expect(deltaMaker1.getDelta(entity)).toBeDefined();

        // Steady-state clean tick: exactly 1 dirty check.
        dirtyChecks = 0;
        expect(deltaMaker1.getDelta(entity)).toBeUndefined();
        expect(dirtyChecks).toBe(1);

        // Steady-state dirty tick: still exactly 1 dirty check (no isDirty + getDelta double scan).
        dirtyChecks = 0;
        entity.components.get(CounterComp)!.n = 1;
        const d1 = deltaMaker1.getDelta(entity);
        expect(d1?.componentDeltas?.has(CounterComp.name)).toBeTrue();
        expect(dirtyChecks).toBe(1);

        // Next dirty tick reuses the same checkList with updated in-place baseline.
        dirtyChecks = 0;
        entity.components.get(CounterComp)!.n = 2;
        const d2 = deltaMaker1.getDelta(entity);
        expect(d2?.componentDeltas?.has(CounterComp.name)).toBeTrue();
        expect(dirtyChecks).toBe(1);
    });
});

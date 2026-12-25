import { right } from 'nova_ecs/either';
import 'jasmine';
import { Component } from './component';
import { Entity } from './entity';
import { EntityMapWithEvents } from './entity_map';
import { Query } from './query';
import { QueryCache } from './query_cache';
import { Resource } from './resource';
import { ResourceMapWrapped } from './resource_map';
import { World } from './world';

const FooComponent = new Component<{ x: number }>('FooComponent');
const BarComponent = new Component<{ y: string }>('BarComponent');
const BazResource = new Resource<{ z: string[] }>('baz');

describe('query cache', () => {
    let entities: EntityMapWithEvents;
    let resources: ResourceMapWrapped;
    let getArg: jasmine.Spy<World['getArg']>;
    let queryCache: QueryCache;
    beforeEach(() => {
        entities = new EntityMapWithEvents();
        resources = new ResourceMapWrapped(() => { }, () => true);
        getArg = jasmine.createSpy<World['getArg']>('getArg');
        queryCache = new QueryCache(entities, resources, getArg);
    });

    it('creates an entry for a requested query', () => {
        const query = new Query([FooComponent]);
        const cached = queryCache.get(query);
        expect(cached).toBeDefined();
    });

    it('gets query args for each supported entity', () => {
        const query = new Query([FooComponent]);
        const e1 = new Entity()
            .addComponent(FooComponent, { x: 123 });

        entities.set('e1', e1);
        const e2 = new Entity()
            .addComponent(FooComponent, { x: 456 });

        entities.set('e2', e2);
        const e3 = new Entity()
            .addComponent(BarComponent, { y: 'hello' });

        entities.set('e3', e3);

        const cached = queryCache.get(query);
        getArg.and.returnValue(right({ x: 0 }));
        cached.getResult();
        expect(getArg).toHaveBeenCalledWith(FooComponent, e1, undefined);
        expect(getArg).toHaveBeenCalledWith(FooComponent, e2, undefined);
    });

    it('caches results', () => {
        const query = new Query([FooComponent]);
        const e1 = new Entity()
            .addComponent(FooComponent, { x: 123 });

        entities.set('e1', e1);

        const cached = queryCache.get(query);
        getArg.and.returnValue(right({ x: 0 }));

        cached.getResult();
        cached.getResult();
        expect(getArg).toHaveBeenCalledTimes(1);
    });

    it('uses cache when an entity is set to the same value', () => {
        const query = new Query([FooComponent]);
        const e1 = new Entity()
            .addComponent(FooComponent, { x: 123 });

        entities.set('e1', e1);

        const cached = queryCache.get(query);
        getArg.and.returnValue(right({ x: 0 }));

        cached.getResult();
        expect(getArg).toHaveBeenCalledTimes(1);

        entities.set('e1', e1);
        cached.getResult();

        expect(getArg).toHaveBeenCalledTimes(1);
    });

    it('invalidates cache when an entity is set to a different value', () => {
        const query = new Query([FooComponent]);
        const e1 = new Entity()
            .addComponent(FooComponent, { x: 123 });

        entities.set('e1', e1);

        const cached = queryCache.get(query);
        getArg.and.returnValue(right({ x: 0 }));

        cached.getResult();
        expect(getArg).toHaveBeenCalledTimes(1);

        entities.set('e1', new Entity()
            .addComponent(FooComponent, { x: 123 }));

        cached.getResult();

        expect(getArg).toHaveBeenCalledTimes(2);
    });

    it('uses cache when a resource is set to the same value', () => {
        const query = new Query([BazResource]);
        const e1 = new Entity();
        entities.set('e1', e1);
        const resourceVal = { z: ['foo', 'bar'] };
        resources.set(BazResource, resourceVal);

        const cached = queryCache.get(query);
        getArg.and.returnValue(right({ x: 0 }));

        cached.getResult();
        expect(getArg).toHaveBeenCalledTimes(1);

        resources.set(BazResource, resourceVal);
        cached.getResult();
        expect(getArg).toHaveBeenCalledTimes(1);
    });

    it('unsubscribes entity and resource listeners on delete and clear', () => {
        const q1 = new Query([FooComponent]);
        const q2 = new Query([BazResource]);

        expect(entities.events.setAlways.subscriberCount).toBe(0);
        expect(resources.events.setAlways.subscriberCount).toBe(0);
        expect(queryCache.size).toBe(0);

        queryCache.get(q1);
        queryCache.get(q2);
        // Inverted-index QueryCache keeps O(1) root listeners regardless of query count.
        expect(entities.events.setAlways.subscriberCount).toBe(1);
        expect(resources.events.setAlways.subscriberCount).toBe(1);
        expect(queryCache.size).toBe(2);

        queryCache.delete(q1);
        expect(entities.events.setAlways.subscriberCount).toBe(1);
        expect(resources.events.setAlways.subscriberCount).toBe(1);
        expect(queryCache.size).toBe(1);

        // Deleting a query not in the cache must not create an entry or leak listeners.
        const neverCached = new Query([BarComponent]);
        expect(queryCache.delete(neverCached)).toBeFalse();
        expect(entities.events.setAlways.subscriberCount).toBe(1);
        expect(resources.events.setAlways.subscriberCount).toBe(1);
        expect(queryCache.size).toBe(1);

        queryCache.clear();
        expect(entities.events.setAlways.subscriberCount).toBe(0);
        expect(resources.events.setAlways.subscriberCount).toBe(0);
        expect(queryCache.size).toBe(0);
    });

    it('invalidates the cache when a resource changes', () => {
        const query = new Query([BazResource]);
        const e1 = new Entity();
        entities.set('e1', e1);
        resources.set(BazResource, { z: ['foo', 'bar'] });

        const cached = queryCache.get(query);
        getArg.and.returnValue(right({ x: 0 }));

        cached.getResult();
        expect(getArg).toHaveBeenCalledTimes(1);

        resources.set(BazResource, { z: ['foo', 'bar'] });
        cached.getResult();

        expect(getArg).toHaveBeenCalledTimes(2);
    });

    it('invalidates surviving parent entries when a cached child query is deleted', () => {
        const subQuery = new Query([FooComponent] as const, 'ChildQuery');
        const parentQuery = new Query([BarComponent, subQuery] as const, 'ParentQuery');

        let cache: QueryCache;
        const resolveArg: World['getArg'] = (arg, entity) => {
            if (arg === FooComponent) {
                return right(entity.components.get(FooComponent) as never);
            }
            if (arg === BarComponent) {
                return right(entity.components.get(BarComponent) as never);
            }
            if (arg instanceof Query) {
                return right(cache.get(arg).getResult() as never);
            }
            throw new Error(`Unexpected arg ${String(arg)}`);
        };
        cache = new QueryCache(entities, resources, resolveArg);

        entities.set('parent', new Entity().addComponent(BarComponent, { y: 'p' }));
        entities.set('f1', new Entity().addComponent(FooComponent, { x: 1 }));

        const parentEntry = cache.get(parentQuery);
        const readParent = () => parentEntry.getResult().map(
            ([bar, foos]) => [bar.y, foos.map(([foo]) => foo.x)]
        );

        // Warm up parentEntry and its cached childEntries reference to subQuery.
        expect(readParent()).toEqual([['p', [1]]]);
        expect(parentEntry.valid).toBeTrue();
        expect(readParent()).toEqual([['p', [1]]]);

        // Deleting subQuery must invalidate parentEntry so it drops the dead child reference.
        expect(cache.delete(subQuery)).toBeTrue();
        expect(parentEntry.valid).toBeFalse();

        // Adding a new entity matching subQuery must be reflected and stay live afterwards.
        entities.set('f2', new Entity().addComponent(FooComponent, { x: 2 }));
        expect(readParent()).toEqual([['p', [1, 2]]]);
        expect(parentEntry.valid).toBeTrue();

        entities.set('f3', new Entity().addComponent(FooComponent, { x: 3 }));
        expect(parentEntry.valid).toBeFalse();
        expect(readParent()).toEqual([['p', [1, 2, 3]]]);

        entities.delete('f1');
        expect(parentEntry.valid).toBeFalse();
        expect(readParent()).toEqual([['p', [2, 3]]]);

        cache.clear();
        expect(entities.events.setAlways.subscriberCount).toBe(0);
    });

    it('stays in sync when a new component is added silently via entity.components.set(..., true)', () => {
        const query = new Query([FooComponent, BarComponent] as const, 'SilentAddQuery');
        const e1 = new Entity().addComponent(FooComponent, { x: 10 });
        entities.set('e1', e1);

        const cached = queryCache.get(query);
        getArg.and.callFake((arg, entity) => right(entity.components.get(arg as never) as never));

        // Initially e1 lacks BarComponent, so it must not match.
        expect(cached.getResult()).toEqual([]);

        // Silently add BarComponent (set(comp, val, true)) — QueryCache must still pick up e1.
        (e1.components as unknown as { set(k: unknown, v: unknown, silent?: boolean): void })
            .set(BarComponent, { y: 'silent' }, true);

        expect(cached.getResult()).toEqual([[{ x: 10 }, { y: 'silent' }]]);
    });
});

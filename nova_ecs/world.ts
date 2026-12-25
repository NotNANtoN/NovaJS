import { Either, isLeft, left, Right, right } from 'nova_ecs/either';
import { ArgModifier, UnknownArgModifier } from "./arg_modifier";
import { ArgData, ArgTypes, Components, Emit, EmitFunction, EmitNow, Entities, GetArg, GetEntity, GetWorld, RunQuery, RunQueryFunction, UUID } from "./arg_types";
import { ProvideAsyncPlugin } from "./provide_async";
import { AsyncSystemPlugin } from "./async_system";
import { Component, UnknownComponent } from "./component";
import { Entity } from "./entity";
import { EntityMapWithEvents } from "./entity_map";
import { AddEvent, DeleteEvent, EcsEvent, StepEvent, UnknownEvent } from "./events";
import { SyncSubject } from "./event_map";
import { Plugin } from './plugin';
import { ProvidePlugin } from "./provide";
import { Query } from "./query";
import { MISSING_ARG, QueryCache, QueryCacheEntry } from "./query_cache";
import { Resource, UnknownResource } from "./resource";
import { ResourceMapWrapped } from "./resource_map";
import { Marker, Phase, Sortable, System, SystemSet } from "./system";
import { DefaultMap, isPromise, topologicalSortList } from './utils';

// Idea: Run other nova systems in webworkers and pass the state to the main
// thread when you jump between systems.

// Idea: Load async stuff by adding components to the entity as the data becomes
// available?

export const SingletonComponent = new Component<undefined>('SingletonComponent');
const STEP_EVENT_TUPLE = [StepEvent, true] as const;
const STEP_EVENT_ITEM: EcsEventWithEntities<unknown> = {
    event: StepEvent as UnknownEvent,
    data: true,
};

interface EcsEventWithEntities<Data> {
    event: EcsEvent<Data, any>;
    data: Data;
    entities?: Array<string | Entity>;
}

interface WorldEventsMap extends ReadonlyMap<UnknownEvent, SyncSubject<unknown>> {
    get<Data>(event: EcsEvent<Data>): SyncSubject<Data>
    has<Data>(event: EcsEvent<Data>): true;
}

interface BoundSystem {
    system: System;
    queryEntry: QueryCacheEntry;
    arity: number;
}

function filterSystems(sortables: Sortable[]): System[] {
    return sortables.filter((s): s is System => s instanceof System);
}

/**
 * The root container of an ECS that holds the entities and systems. Every time
 * it is stepped, it calls each system on its supported entities.
 */
export class World {
    private readonly state = {
        entities: new EntityMapWithEvents(),
        resources: new ResourceMapWrapped(this.addResource.bind(this),
            this.removeResource.bind(this)),
    };

    readonly entities = this.state.entities;
    readonly resources = this.state.resources;

    // These maps exist in part to make sure there are no name collisions
    private nameComponentMap = new Map<string, UnknownComponent>();
    private nameSystemMap = new Map<string, System>();
    private nameResourceMap = new Map<string, UnknownResource>();

    private sortables: Array<Sortable> = []; // This includes systems and markers
    private systems: Array<System> = []; // Not a map because order matters.
    private sortDirty = false;
    private systemsByEvent = new Map<UnknownEvent, BoundSystem[]>();
    private systemsVersion = 0;
    singletonEntity: Entity;

    private eventQueue: EcsEventWithEntities<unknown>[] = [];

    private queries = new QueryCache(
        this.entities,
        this.resources,
        (arg, entity, event) => this.getArg(arg, entity, event),
        (arg, entity, event) => this.resolveArg(arg, entity, event),
    );
    readonly events = new DefaultMap<UnknownEvent, SyncSubject<unknown>>(
        () => new SyncSubject()) as WorldEventsMap;
    private pluginPromises = new Map<Plugin, Promise<void>>();
    readonly plugins = new Set<Plugin>();

    constructor(readonly name?: string, readonly basePlugins =
        new Set([AsyncSystemPlugin, ProvidePlugin, ProvideAsyncPlugin])) {
        for (const plugin of basePlugins) {
            this.addPlugin(plugin);
        }
        this.resources.set(Entities, this.entities);
        this.resources.set(RunQuery, this.runQuery);
        this.resources.set(GetWorld, this);
        this.resources.set(Emit, this.emit.bind(this));
        this.resources.set(EmitNow, this.emitNow.bind(this));
        this.entities.set('singleton', new Entity()
            .addComponent(SingletonComponent, undefined)
            .setName('singleton'));

        // Get the handle for the singleton entity.
        this.singletonEntity = this.entities.get('singleton')!;

        this.state.entities.events.delete.subscribe(deleted => {
            // Emit delete when an entity is deleted.
            this.emit(DeleteEvent, deleted, [...deleted].map(([, b]) => b));
        });

        this.state.entities.events.set.subscribe(addEntity => {
            this.emit(AddEvent, addEntity, [addEntity[1]]);
        });
    }

    /**
     * Emit an event to systems that listen for it. This event resolves
     * immediately, interrupting the current event, and does not sit in the
     * event queue.
     */
    emitNow<Data>(event: EcsEvent<Data, any>, data: Data,
        entities?: (string | Entity)[]) {
        this.runEvent({
            event: event as UnknownEvent,
            data,
            entities,
        });
        const subj = this.events.has(event) ? this.events.get(event) : undefined;
        if (subj?.hasSubscribers) {
            subj.next(data);
        }
    }
    /**
     * Emit an event to systems that listen for it. This event enters the event
     * queue and is resolved after all prior events in the queue.
     */
    emit<Data>(event: EcsEvent<Data, any>, data: Data,
        entities?: (string | Entity)[]) {
        this.eventQueue.push({
            event: event as UnknownEvent,
            data,
            entities,
        });
        // TODO: Should this emit now, or once the event runs?
        const subj = this.events.has(event) ? this.events.get(event) : undefined;
        if (subj?.hasSubscribers) {
            subj.next(data);
        }
    }

    
    /**
     * Remove all plugins in reverse order as they were added to the `World` by
     * calling their corresponding `removePlugin` functions (if present). This
     * does not remove plugins passed to World as `basePlugins` when it was
     * constructed. Continues tearing down remaining plugins if one fails and
     * rethrows any collected error(s) afterwards.
     */
    async removeAllPlugins() {
        const plugins = [...this.plugins].reverse().filter(p => !this.basePlugins.has(p));
        const errors: unknown[] = [];
        for (const plugin of plugins) {
            try {
                const res = this.removePluginInternal(plugin);
                if (isPromise(res)) {
                    await res;
                }
            } catch (err) {
                errors.push(err);
            }
        }
        if (errors.length === 1) {
            throw errors[0];
        }
        if (errors.length > 1) {
            throw new AggregateError(
                errors,
                `Failed to remove ${errors.length} plugins from ${this.toString()}`,
            );
        }
    }

    /**
     * Add a plugin to the `World` if it is not already added by calling its
     * `build` function with `this` instance of the `World`. Rolls back
     * registration if `build` throws or rejects.
     */
    async addPlugin(plugin: Plugin) {
        // TODO: Namespace component and system names? Perhaps use ':' or '/' to
        // denote namespace vs name. Use a proxy like NovaData uses.
        if (this.plugins.has(plugin)) {
            // TODO: Should this warning be re-enabled?
            // console.warn(`Not adding plugin ${plugin.name} since it is already added`);
            return;
        }

        this.plugins.add(plugin);
        let pluginPromise: void | Promise<void>;
        try {
            pluginPromise = plugin.build(this);
        } catch (err) {
            this.plugins.delete(plugin);
            this.pluginPromises.delete(plugin);
            throw err;
        }
        if (isPromise(pluginPromise)) {
            this.pluginPromises.set(plugin, pluginPromise);
            try {
                await pluginPromise;
            } catch (err) {
                this.plugins.delete(plugin);
                this.pluginPromises.delete(plugin);
                throw err;
            }
        }
    }

    private removePluginInternal(plugin: Plugin): boolean | Promise<boolean> {
        const pending = this.pluginPromises.get(plugin);
        if (pending) {
            return (async () => {
                try {
                    await pending;
                } catch {
                    this.plugins.delete(plugin);
                    this.pluginPromises.delete(plugin);
                    return false;
                }
                return this.finishRemovePlugin(plugin);
            })();
        }
        return this.finishRemovePlugin(plugin);
    }

    private finishRemovePlugin(plugin: Plugin): boolean | Promise<boolean> {
        if (!this.plugins.has(plugin)) {
            this.pluginPromises.delete(plugin);
            return false;
        }
        if (plugin.remove == null) {
            this.plugins.delete(plugin);
            this.pluginPromises.delete(plugin);
            return false;
        }
        let removeResult: void | Promise<void>;
        try {
            removeResult = plugin.remove(this);
        } catch (err) {
            this.plugins.delete(plugin);
            this.pluginPromises.delete(plugin);
            throw err;
        }
        if (isPromise(removeResult)) {
            return removeResult.then(
                () => {
                    this.plugins.delete(plugin);
                    this.pluginPromises.delete(plugin);
                    return true;
                },
                (err) => {
                    this.plugins.delete(plugin);
                    this.pluginPromises.delete(plugin);
                    throw err;
                },
            );
        }
        this.plugins.delete(plugin);
        this.pluginPromises.delete(plugin);
        return true;
    }

    /**
     * Remove a plugin from the world by calling its `remove` function (if
     * present) and unregistering it from `this.plugins`.
     */
    async removePlugin(plugin: Plugin): Promise<boolean> {
        const result = this.removePluginInternal(plugin);
        return isPromise(result) ? await result : result;
    }

    /**
     * Add a resource to the set of known resources. If you want to set the
     * value of a new resource, you should use `this.resources.set` instead
     * (and you don't need to call this function).
     *
     * This function exists only so a resource type can be declared in the world
     * without assigning it a value (including `undefined`) in the resource map.
     */
    addResource(resource: Resource<any>): this {
        if (this.nameResourceMap.has(resource.name)
            && this.nameResourceMap.get(resource.name) !== resource) {
            throw new Error(`A resource with name ${resource.name} already exists`);
        }
        this.nameResourceMap.set(resource.name, resource as UnknownResource);
        return this;
    }

    /**
     * Remove a resource from the known resources map. This does not delete the
     * resource from `this.resources`. Use `this.resources.delete` instead.
     */
    private removeResource(resource: Resource<any>): boolean {
        // Removes the resource from the nameResourceMap if possible.
        // Called by ResourceMap when deleting a resource.
        if (this.nameResourceMap.get(resource.name) !== resource) {
            return false;
        }

        this.ensureSorted();
        for (const system of this.systems) {
            if (system.query.resources.has(resource)) {
                throw new Error(`Cannot remove resource ${resource.name} `
                    + `because ${system.name} uses it`);
            }
        }

        return this.nameResourceMap.delete(resource.name);
    }

    /**
     * Add a `Component` type to the map of known components. This does not add
     * an instance of the component to an entity. Call `entity.components.set` 
     * instead (and you don't need to call this function).
     *
     * This function exists only so a component type can be declared in the
     * world before any entities with it are added.
     */
    addComponent(component: Component<any>) {
        // Adds a component to the map of known components. Does not add to an entity.
        // Necessary for multiplayer to create entities with components that haven't
        // been used yet.
        if (this.nameComponentMap.has(component.name)
            && this.nameComponentMap.get(component.name) !== component) {
            throw new Error(`A component with name ${component.name} already exists`);
        }

        this.nameComponentMap.set(component.name, component);
    }

    private ensureSorted() {
        if (!this.sortDirty) {
            return;
        }
        this.sortables = topologicalSortList(this.sortables);
        this.systems = filterSystems(this.sortables);
        this.sortDirty = false;
    }

    /**
     * Add a `System` to the `World` to be called on supported entities whenever a
     * supported event fires. Unless configured differently, a system will run
     * whenever the `step` event is fired when `this.step` is called.
     */
    addSystem(system: System): this {
        for (const resource of system.query.resources) {
            if (!this.state.resources.has(resource)) {
                throw new Error(
                    `World is missing ${resource} needed for ${system}`);
            }
        }

        if (this.nameSystemMap.has(system.name)
            && this.nameSystemMap.get(system.name) !== system) {
            throw new Error(`A system with name ${system.name} already exists`)
        }

        if (!this.nameSystemMap.has(system.name)) {
            this.sortables.push(system);
            this.systems.push(system);
            this.sortDirty = true;
            this.systemsByEvent.clear();
            this.systemsVersion++;
            this.nameSystemMap.set(system.name, system);
        }

        for (const component of system.query.components) {
            this.addComponent(component);
        }
        return this;
    }

    private addAnyMarker(marker: Marker): this {
        if (this.sortables.includes(marker)) {
            return this;
        }
        this.sortables.push(marker);
        this.sortDirty = true;
        this.systemsByEvent.clear();
        this.systemsVersion++;
        return this;
    }

    /**
     * Add a `Marker` to the world.
     *
     * `Marker`s can be placed in the `before` and `after` fields of Systems
     * (and other markers) to provide a reference for determining order. They
     * are topologically sorted along with `System`s (which themselves inherit
     * from `Marker`).
     */
    addMarker(...args: Marker[]): this {
        for (const marker of args) {
            if (marker instanceof System) {
                this.addSystem(marker);
            } else {
                this.addAnyMarker(marker);
            }
        }
        return this;
    }
    
    /**
     * Add a `SystemSet` to the world, including all the systems it contains.
     *
     * A `SystemSet` provides a convenient way to organize systems. Any system
     * in a `SystemSet` will be added to the world when the `SystemSet` is added.
     */
    addSystemSet(systemSet: SystemSet): this {
        this.addPhase(systemSet.phase);

        for (const system of systemSet.systems) {
            this.addSystem(system);
        }

        return this;
    }

    addPhase(phase: Phase): this {
        this.addMarker(phase.startMarker, phase.endMarker);
        return this;
    }

    private collectQueries(query: Query, out: Set<Query>) {
        if (out.has(query)) {
            return;
        }
        out.add(query);
        for (const subQuery of query.queries) {
            this.collectQueries(subQuery, out);
        }
    }

    /**
     * Remove a `System` from the `World`.
     */
    removeSystem(system: System): this {
        if (this.nameSystemMap.get(system.name) !== system) {
            return this;
        }

        this.nameSystemMap.delete(system.name);
        const index = this.sortables.indexOf(system);
        if (index >= 0) {
            this.sortables.splice(index, 1);
        }
        const sysIndex = this.systems.indexOf(system);
        if (sysIndex >= 0) {
            this.systems.splice(sysIndex, 1);
        }
        this.sortDirty = true;
        this.systemsByEvent.clear();
        this.systemsVersion++;

        const removedQueries = new Set<Query>();
        this.collectQueries(system.query, removedQueries);
        const activeQueries = new Set<Query>();
        for (const active of this.systems) {
            this.collectQueries(active.query, activeQueries);
        }
        for (const query of removedQueries) {
            if (!activeQueries.has(query)) {
                this.queries.delete(query);
            }
        }

        return this;
    }

    /**
     * Flush the event queue.
     */
    private flush() {
        // Not a for loop because more events may be added as prior
        // ones are resolved.
        let cursor = 0;
        try {
            while (cursor < this.eventQueue.length) {
                this.runEvent(this.eventQueue[cursor++]);
            }
        } finally {
            // Remove processed events in one operation, preserving any events
            // left queued if event processing throws.
            if (cursor >= this.eventQueue.length) {
                this.eventQueue.length = 0;
            } else {
                this.eventQueue.splice(0, cursor);
            }
        }
    }

    private getSystemsForEvent(event: UnknownEvent): BoundSystem[] {
        this.ensureSorted();
        let bound = this.systemsByEvent.get(event);
        if (!bound) {
            bound = [];
            for (let i = 0; i < this.systems.length; i++) {
                const system = this.systems[i];
                if (system.events.has(event)) {
                    bound.push({
                        system,
                        queryEntry: this.queries.get(system.query),
                        arity: system.args.length,
                    });
                }
            }
            this.systemsByEvent.set(event, bound);
        }
        return bound;
    }

    private runEvent(eventWithEntities: EcsEventWithEntities<unknown>) {
        const boundSystems = this.getSystemsForEvent(eventWithEntities.event);
        const sysCount = boundSystems.length;
        if (sysCount === 0) {
            return;
        }

        // Default to all entities if none are specified. When defaulting to all,
        // this includes entities added in the same step.
        let entities: Entity[] | undefined;
        if (eventWithEntities.entities) {
            entities = [];
            const raw = eventWithEntities.entities;
            for (let i = 0; i < raw.length; i++) {
                const entry = raw[i];
                const resolved = typeof entry === 'string'
                    ? this.state.entities.get(entry)
                    : entry;
                if (resolved) {
                    entities.push(resolved);
                }
            }
        }

        const isStep = eventWithEntities.event === StepEvent && eventWithEntities.data === true;
        const event: readonly [UnknownEvent, unknown] = isStep
            ? (STEP_EVENT_TUPLE as unknown as readonly [UnknownEvent, unknown])
            : [eventWithEntities.event as UnknownEvent, eventWithEntities.data];
        const useFastStep = isStep && entities === undefined;
        const version = this.systemsVersion;
        for (let s = 0; s < sysCount; s++) {
            const bound = boundSystems[s];
            let queryEntry = bound.queryEntry;
            if (this.systemsVersion !== version) {
                if (this.nameSystemMap.get(bound.system.name) !== bound.system) {
                    continue;
                }
                queryEntry = this.queries.get(bound.system.query);
            }
            const argList = useFastStep
                ? queryEntry.getStepResult(event)
                : queryEntry.getResult({ entities, event });
            const len = argList.length;
            if (len === 0) continue;
            const stepFn = bound.system.step as (...a: unknown[]) => void;
            switch (bound.arity) {
                case 0:
                    for (let i = 0; i < len; i++) stepFn();
                    break;
                case 1:
                    for (let i = 0; i < len; i++) { const a = argList[i]; stepFn(a[0]); }
                    break;
                case 2:
                    for (let i = 0; i < len; i++) { const a = argList[i]; stepFn(a[0], a[1]); }
                    break;
                case 3:
                    for (let i = 0; i < len; i++) { const a = argList[i]; stepFn(a[0], a[1], a[2]); }
                    break;
                case 4:
                    for (let i = 0; i < len; i++) { const a = argList[i]; stepFn(a[0], a[1], a[2], a[3]); }
                    break;
                case 5:
                    for (let i = 0; i < len; i++) { const a = argList[i]; stepFn(a[0], a[1], a[2], a[3], a[4]); }
                    break;
                case 6:
                    for (let i = 0; i < len; i++) { const a = argList[i]; stepFn(a[0], a[1], a[2], a[3], a[4], a[5]); }
                    break;
                case 7:
                    for (let i = 0; i < len; i++) { const a = argList[i]; stepFn(a[0], a[1], a[2], a[3], a[4], a[5], a[6]); }
                    break;
                case 8:
                    for (let i = 0; i < len; i++) { const a = argList[i]; stepFn(a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7]); }
                    break;
                default:
                    for (let i = 0; i < len; i++) stepFn(...argList[i]);
                    break;
            }
        }
    }

    /**
     * Step the world forward. Add the `step` event to the event queue and then
     * flush the queue by calling Systems on the entities they support.
     */
    step() {
        this.eventQueue.push(STEP_EVENT_ITEM);

        this.flush();
    }

    /**
     * Fast zero-allocation argument resolver returning `MISSING_ARG` on miss.
     */
    private resolveArg(
        arg: ArgTypes,
        entity: Entity,
        event?: readonly [EcsEvent<unknown>, unknown],
    ): unknown {
        if (arg instanceof Resource) {
            if (this.state.resources.has(arg)) {
                return this.state.resources.get(arg);
            }
            throw new Error(`Missing resource ${String(arg)}`);
        } else if (arg instanceof Component) {
            const val = entity.components.get(arg);
            if (val !== undefined || entity.components.has(arg)) {
                return val;
            }
            return MISSING_ARG;
        } else if (arg instanceof Query) {
            return this.queries.get(arg).getResult();
        } else if (arg === Components) {
            return this.nameComponentMap;
        } else if (arg === UUID) {
            return entity.uuid;
        } else if (arg === GetEntity) {
            return entity;
        } else if (arg === GetArg) {
            return <T extends ArgTypes = ArgTypes>(a: T) =>
                this.getArg<T>(a, entity, event);
        } else if (arg instanceof EcsEvent) {
            if (!event || event[0] !== arg) {
                return MISSING_ARG;
            }
            return event[1];
        } else if (arg instanceof ArgModifier) {
            const modifier = arg as UnknownArgModifier;
            if (modifier.optionalValue !== undefined) {
                const inner = modifier.optionalValue;
                if (inner instanceof Component && !(inner instanceof Resource)) {
                    return entity.components.get(inner);
                }
                if (inner instanceof Resource) {
                    return this.state.resources.get(inner);
                }
                if (inner instanceof EcsEvent) {
                    return event && event[0] === inner ? event[1] : undefined;
                }
                try {
                    const result = this.resolveArg(inner, entity, event);
                    return result === MISSING_ARG ? undefined : result;
                } catch {
                    return undefined;
                }
            }
            const subArgs = modifier.query.args;
            const len = subArgs.length;
            const rightResults: unknown[] = new Array(len);
            for (let i = 0; i < len; i++) {
                const subResult = this.resolveArg(subArgs[i], entity, event);
                if (subResult === MISSING_ARG) {
                    return MISSING_ARG;
                }
                rightResults[i] = subResult;
            }
            const transformed = modifier.transform(...rightResults);
            return isLeft(transformed) ? MISSING_ARG : transformed.right;
        } else {
            throw new Error(`Internal error: unrecognized arg ${String(arg)}`);
        }
    }

    /**
     * Get the value for an `ArgType` from a given entity and event. This
     * function is usually mapped over a `Query`'s arg list, but it can also be
     * called separately.
     *
     * This can be accessed within a system via the `GetArg` arg type, but its
     * use is discouraged. Prefer using a `Query` in the systems arguments or,
     * if necessary, the `RunQuery` arg type.
     */
    private getArg<T extends ArgTypes = ArgTypes>(arg: T,
        entity: Entity,
        event?: readonly [EcsEvent<unknown>, unknown]):
        Either<undefined, ArgData<T>> {
        const val = this.resolveArg(arg, entity, event);
        if (val === MISSING_ARG) {
            return left(undefined);
        }
        return right(val as ArgData<T>);
    }

    /**
     * Run a query on all entities or a given entity.
     * 
     * This can be accessed in a system via the `RunQuery` arg type, but often,
     * a query can be added to a system's args list instead of calling this
     * function in the system.
     */
     private runQuery: RunQueryFunction =
        <T extends readonly ArgTypes[] = ArgTypes[]>(query: Query<T>, uuid?: string | undefined) => {
            const queryCached = this.queries.get(query);
            if (uuid !== undefined) {
                const entity = this.entities.get(uuid);
                if (!entity) {
                    return [];
                }
                const result = queryCached.getResultForEntity(entity);
                if (isLeft(result)) {
                    return [];
                }
                return [result.right];
            }
            return queryCached.getResult();
        }

    get cachedQueryCount(): number {
        return this.queries.size;
    }

    /**
     * All registered systems and markers in this world (without sorting, so
     * ordering inspectors and cycle checks can examine even invalid graphs).
     */
    get registeredSortables(): readonly Sortable[] {
        return [...this.sortables];
    }

    /** Names of all registered systems in topologically sorted execution order. */
    get systemNames(): string[] {
        this.ensureSorted();
        return this.systems.map(s => s.name);
    }

    toString() {
        return `World(${this.name ?? 'unnamed'})`;
    }
}

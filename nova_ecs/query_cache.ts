import { Either, isLeft, isRight, left, Right, right } from 'nova_ecs/either';
import { ArgsToData, ArgTypes, QueryResults } from "./arg_types";
import { Entity } from "./entity";
import { EntityMapWithEvents } from "./entity_map";
import { DeleteEvent, EcsEvent, StepEvent } from "./events";
import { Query } from "./query";
import { UnknownResource } from "./resource";
import { ResourceMapWrapped } from "./resource_map";
import { DefaultMap } from "./utils";
import { World } from "./world";


export const MISSING_ARG = Symbol('MISSING_ARG');

export type FastResolveArg = (
    arg: ArgTypes,
    entity: Entity,
    event?: readonly [EcsEvent<unknown>, unknown],
) => unknown;

export interface QueryCacheEntry<Args extends readonly ArgTypes[] = readonly ArgTypes[]> {
    readonly valid: boolean;
    unsubscribe: () => void;
    clearStepCache?: () => void;
    getResultForEntity(entity: Entity,
        event?: readonly [EcsEvent<unknown>, unknown]): Either<undefined, ArgsToData<Args>>;
    getResult(args?: {
        entities?: Iterable<Entity>,
        event?: readonly [EcsEvent<unknown>, unknown],
    }): QueryResults<Query<Args>>;
    getStepResult(stepEventTuple: readonly [EcsEvent<unknown>, unknown]): QueryResults<Query<Args>>;
}

class CachedQueryCacheEntry<Args extends readonly ArgTypes[] = readonly ArgTypes[]> {
    private entities: Map<string, Entity>;
    private entityResults = new Map<Entity, ArgsToData<Args>>();
    private resources: Map<UnknownResource, unknown>;
    private wrappedResult: ArgsToData<Args>[] = [];
    private resultValid = false;
    private childEntries: QueryCacheEntry[] | undefined;
    unsubscribe: () => void;

    private entitySupportedCacheHit = 0;
    private entitySupportedCacheMiss = 0;

    constructor(private queryCache: QueryCache,
        private query: Query,
        private getArg: World['getArg'],
        entities: EntityMapWithEvents,
        resources: ResourceMapWrapped,
        private resolveArg?: FastResolveArg) {
        this.entities = new Map();
        for (const [uuid, entity] of entities) {
            if (query.supportsEntity(entity)) {
                this.entities.set(uuid, entity);
            }
        }
        this.resources = new Map();
        const trackedResources = query.allResources;
        for (const [resource, val] of resources) {
            if (trackedResources === null || trackedResources.has(resource)) {
                this.resources.set(resource, val);
            }
        }

        const supported = (query: Query, entity: Entity) => {
            const savedVal = entity.supportedQueries.get(query);
            if (savedVal !== undefined) {
                this.entitySupportedCacheHit++;
                return savedVal;
            }
            const newVal = query.supportsEntity(entity);
            entity.supportedQueries.set(query, newVal);
            this.entitySupportedCacheMiss++;
            return newVal;
        };

        const subscriptions = [
            entities.events.setAlways.subscribe(([uuid, entity]) => {
                if (this.entities.get(uuid) === entity) {
                    return;
                }
                const wasPresent = this.entities.has(uuid);
                if (supported(query, entity)) {
                    this.entities.set(uuid, entity);
                    this.entityResults.delete(entity);
                    this.resultValid = false;
                } else if (wasPresent) {
                    const prev = this.entities.get(uuid);
                    this.entities.delete(uuid);
                    if (prev) {
                        this.entityResults.delete(prev);
                    }
                    this.entityResults.delete(entity);
                    this.resultValid = false;
                }
            }),
            entities.events.delete.subscribe((vals) => {
                for (const [uuid, entity] of vals) {
                    if (this.entities.has(uuid) || supported(query, entity)) {
                        this.resultValid = false;
                    }
                    this.entities.delete(uuid);
                    this.entityResults.delete(entity);
                }
            }),
            entities.events.addComponent.subscribe(([uuid, entity, component]) => {
                const wasPresent = this.entities.has(uuid);
                if (wasPresent && this.query.allComponents !== null && !this.query.allComponents.has(component)) {
                    return;
                }
                const isSupported = supported(query, entity);
                if (!wasPresent && !isSupported) {
                    return;
                }
                if (isSupported) {
                    this.entities.set(uuid, entity);
                }
                this.entityResults.delete(entity); // for `Optional` etc.
                this.resultValid = false;
            }),
            entities.events.changeComponentAlways.subscribe(([uuid, entity, component]) => {
                if (!this.entities.has(uuid)) {
                    return;
                }
                if (this.query.allComponents !== null && !this.query.allComponents.has(component)) {
                    return;
                }
                this.entityResults.delete(entity);
                this.resultValid = false;
            }),
            entities.events.deleteComponent.subscribe(([uuid, entity, component]) => {
                if (this.query.allComponents !== null && !this.query.allComponents.has(component)) {
                    return;
                }
                const wasPresent = this.entities.has(uuid);
                if (!wasPresent && !supported(query, entity)) {
                    return;
                }
                if (query.components.has(component) && !supported(query, entity)) {
                    this.entities.delete(uuid);
                }
                this.entityResults.delete(entity);
                this.resultValid = false;
            }),
            resources.events.setAlways.subscribe(([resource, val]) => {
                if (query.allResources !== null && !query.allResources.has(resource)) {
                    // Don't need to care about or track resources
                    // that the query doesn't use.
                    return;
                }
                if (this.resources.has(resource) && this.resources.get(resource) === val) {
                    return;
                }
                this.resources.set(resource, val);
                // Resources are global, so delete all cached results for entities.
                this.entityResults.clear();
                this.resultValid = false;
            }),
            resources.events.delete.subscribe((vals) => {
                let affected = false;
                for (const [resource] of vals) {
                    if (query.allResources === null || query.allResources.has(resource)) {
                        this.resources.delete(resource);
                        affected = true;
                    }
                }
                if (affected) {
                    this.entityResults.clear();
                    this.resultValid = false;
                }
            }),
        ];

        this.unsubscribe = () => {
            for (const subscription of subscriptions) {
                subscription.unsubscribe();
            }
        };
    }

    private getChildEntries(): QueryCacheEntry[] {
        let entries = this.childEntries;
        if (!entries) {
            const subQueries = this.query.queries;
            entries = new Array(subQueries.length);
            for (let i = 0; i < subQueries.length; i++) {
                entries[i] = this.queryCache.get(subQueries[i]);
            }
            this.childEntries = entries;
        }
        return entries;
    }

    private canCacheStep(event?: readonly [EcsEvent<unknown>, unknown]): boolean {
        if (!event) {
            return !this.query.hasEventArg;
        }
        return event[0] === StepEvent;
    }

    private buildArgsForEntity(
        entity: Entity,
        event?: readonly [EcsEvent<unknown>, unknown],
        cacheStep = false,
    ): ArgsToData<Args> | typeof MISSING_ARG {
        if (cacheStep) {
            const cached = this.entityResults.get(entity);
            if (cached !== undefined) {
                if (this.query.queries.length > 0) {
                    const children = this.getChildEntries();
                    for (let i = 0; i < children.length; i++) {
                        children[i].getResult();
                    }
                }
                return cached;
            }
        }

        try {
            const args = this.query.args;
            const len = args.length;
            const rightResults: unknown[] = new Array(len);
            const resolve = this.resolveArg;
            if (resolve) {
                for (let i = 0; i < len; i++) {
                    const val = resolve(args[i], entity, event);
                    if (val === MISSING_ARG) {
                        return MISSING_ARG;
                    }
                    rightResults[i] = val;
                }
            } else {
                for (let i = 0; i < len; i++) {
                    const result = this.getArg(args[i], entity, event);
                    if (isLeft(result)) {
                        return MISSING_ARG;
                    }
                    rightResults[i] = result.right;
                }
            }

            const result = rightResults as unknown as ArgsToData<Args>;
            if (cacheStep) {
                this.entityResults.set(entity, result);
            }
            return result;
        } catch (e) {
            if (!(e instanceof Error)) {
                throw e;
            } else {
                e.message = `${e.message} at query ${this.query.name}`;
                throw e;
            }
        }
    }

    getResultForEntity(entity: Entity,
        event?: readonly [EcsEvent<unknown>, unknown]): Either<undefined, ArgsToData<Args>> {
        const res = this.buildArgsForEntity(entity, event, this.canCacheStep(event));
        if (res === MISSING_ARG) {
            return left(undefined);
        }
        return right(res);
    }

    getResult({ entities, event }: {
        entities?: Iterable<Entity>,
        event?: readonly [EcsEvent<unknown>, unknown],
    } = {}): QueryResults<Query<Args>> {
        const cacheStep = !entities && this.canCacheStep(event);

        if (cacheStep && this.valid) {
            return this.wrappedResult;
        }

        if (cacheStep && event?.[0] !== DeleteEvent) {
            // Fast path: rebuild wrappedResult in place without allocating intermediate arrays
            const out = this.wrappedResult;
            const hasPending = this.query.stepHasPendingWork?.() === true;
            const excludeComp = (event?.[0] === StepEvent && !hasPending)
                ? this.query.stepExcludeComponent
                : undefined;
            let outIdx = 0;
            for (const entity of this.entities.values()) {
                if (excludeComp !== undefined
                    && entity.components.get(excludeComp) !== undefined) {
                    continue;
                }
                const row = this.buildArgsForEntity(entity, event, true);
                if (row !== MISSING_ARG) {
                    out[outIdx++] = row;
                }
            }
            out.length = outIdx;
            this.resultValid = !hasPending;
            return out;
        }

        const queryResults: QueryResults<Query<Args>> = [];
        if (entities || event?.[0] === DeleteEvent) {
            const source = entities ?? this.entities.values();
            for (const entity of source) {
                if (!this.entities.has(entity.uuid) && !this.query.supportsEntity(entity)) {
                    continue;
                }
                const row = this.buildArgsForEntity(entity, event, false);
                if (row !== MISSING_ARG) {
                    queryResults.push(row);
                }
            }
        } else {
            for (const entity of this.entities.values()) {
                const row = this.buildArgsForEntity(entity, event, false);
                if (row !== MISSING_ARG) {
                    queryResults.push(row);
                }
            }
        }

        return queryResults;
    }

    getStepResult(stepEventTuple: readonly [EcsEvent<unknown>, unknown]): QueryResults<Query<Args>> {
        if (this.resultValid
            && this.query.stepHasPendingWork?.() !== true
            && this.query.queries.length === 0) {
            return this.wrappedResult;
        }
        if (this.valid) {
            return this.wrappedResult;
        }
        const out = this.wrappedResult;
        const hasPending = this.query.stepHasPendingWork?.() === true;
        const excludeComp = !hasPending ? this.query.stepExcludeComponent : undefined;
        let outIdx = 0;
        for (const entity of this.entities.values()) {
            if (excludeComp !== undefined
                && entity.components.get(excludeComp) !== undefined) {
                continue;
            }
            const row = this.buildArgsForEntity(entity, stepEventTuple, true);
            if (row !== MISSING_ARG) {
                out[outIdx++] = row;
            }
        }
        out.length = outIdx;
        this.resultValid = !hasPending;
        return out;
    }

    clearStepCache() {
        this.entityResults.clear();
        this.resultValid = false;
        this.wrappedResult.length = 0;
    }

    get valid() {
        if (!this.resultValid || this.query.stepHasPendingWork?.() === true) {
            return false;
        }
        if (this.query.queries.length > 0) {
            const children = this.getChildEntries();
            for (let i = 0; i < children.length; i++) {
                if (!children[i].valid) {
                    return false;
                }
            }
        }
        return true;
    }
}

class CachelessQueryCacheEntry<Args extends readonly ArgTypes[] = readonly ArgTypes[]> implements QueryCacheEntry<Args> {

    readonly valid = true;

    constructor(private queryCache: QueryCache,
        private query: Query,
        private getArg: World['getArg'],
        private entities: EntityMapWithEvents,
        private resources: ResourceMapWrapped) {
    }

    unsubscribe = () => { };

    getStepResult(stepEventTuple: readonly [EcsEvent<unknown>, unknown]): QueryResults<Query<Args>> {
        return this.getResult({ event: stepEventTuple });
    }

    getResultForEntity(entity: Entity,
        event?: readonly [EcsEvent<unknown>, unknown]): Either<undefined, ArgsToData<Args>> {
        try {
            const results = this.query.args.map(arg => this.getArg(arg, entity, event));
            const rightResults: unknown[] = [];
            for (const result of results) {
                if (isLeft(result)) {
                    return left(undefined);
                }
                rightResults.push(result.right);
            }

            const result = rightResults as unknown as ArgsToData<Args>;
            return right(result);
        } catch (e) {
            if (!(e instanceof Error)) {
                throw e;
            } else {
                e.message = `${e.message} at query ${this.query.name}`;
                throw e;
            }
        }
    }
    getResult({ entities, event }: {
        entities?: Iterable<Entity>,
        event?: readonly [EcsEvent<unknown>, unknown],
    } = {}): ArgsToData<Args>[] {
        const supportedEntities = [...entities ?? this.entities.values()].filter(
            entity => this.query.supportsEntity(entity));

        const queryResults = supportedEntities.map(entity =>
            [entity, this.getResultForEntity(entity, event)] as const)
            .filter((results): results is [Entity, Right<ArgsToData<Args>>] => isRight(results[1]))
            .map(rightResults => rightResults[1].right);

        return queryResults;
    }
}

type QueryArgsList = readonly ArgTypes[];
export class QueryCache extends DefaultMap<Query, QueryCacheEntry> {
    constructor(
        entities: EntityMapWithEvents,
        resources: ResourceMapWrapped,
        getArg: World['getArg'],
        resolveArg?: FastResolveArg,
    ) {
        super((query: Query) => new CachedQueryCacheEntry(this, query, getArg, entities, resources, resolveArg));
    }

    override get<Args extends QueryArgsList>(query: Query<Args>): QueryCacheEntry<Args> {
        return super.get(query) as QueryCacheEntry<Args>;
    };

    override set<Args extends QueryArgsList>(query: Query<Args>, entry: QueryCacheEntry<Args>): this {
        super.set(query, entry);
        return this;
    };

    override has<Args extends QueryArgsList>(query: Query<Args>): boolean {
        return super.has(query);
    };

    override delete<Args extends QueryArgsList>(query: Query<Args>): boolean {
        return super.delete(query);
    };

    clearStepCache() {
        for (const entry of this.values()) {
            entry.clearStepCache?.();
        }
    }
}

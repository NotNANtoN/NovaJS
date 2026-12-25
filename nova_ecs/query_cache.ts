import { Either, isLeft, left, right } from 'nova_ecs/either';
import { ArgModifier, UnknownArgModifier } from "./arg_modifier";
import { ArgsToData, ArgTypes, GetEntity, QueryResults, UUID } from "./arg_types";
import { Component, UnknownComponent } from "./component";
import { Entity } from "./entity";
import { EntityMapWithEvents } from "./entity_map";
import { DeleteEvent, EcsEvent, StepEvent } from "./events";
import { Query } from "./query";
import { Resource, UnknownResource } from "./resource";
import { ResourceMapWrapped } from "./resource_map";
import { DefaultMap } from "./utils";
import { World } from "./world";

const ARG_RESOURCE = 0;
const ARG_COMPONENT = 1;
const ARG_QUERY = 2;
const ARG_UUID = 3;
const ARG_ENTITY = 4;
const ARG_EVENT = 5;
const ARG_OPT_COMP = 6;
const ARG_OPT_RES = 7;
const ARG_FALLBACK = 8;


export const MISSING_ARG = Symbol('MISSING_ARG');

export type FastResolveArg = (
    arg: ArgTypes,
    entity: Entity,
    event?: readonly [EcsEvent<unknown>, unknown],
) => unknown;

export interface QueryCacheEntry<Args extends readonly ArgTypes[] = readonly ArgTypes[]> {
    readonly valid: boolean;
    unsubscribe: () => void;
    invalidateChildEntries?(): void;
    getResultForEntity(entity: Entity,
        event?: readonly [EcsEvent<unknown>, unknown]): Either<undefined, ArgsToData<Args>>;
    getResult(args?: {
        entities?: Iterable<Entity>,
        event?: readonly [EcsEvent<unknown>, unknown],
    }): QueryResults<Query<Args>>;
    getStepResult(stepEventTuple: readonly [EcsEvent<unknown>, unknown]): QueryResults<Query<Args>>;
}

function removeFromArray<T>(arr: T[], item: T): void {
    const idx = arr.indexOf(item);
    if (idx >= 0) {
        const last = arr.length - 1;
        if (idx !== last) {
            arr[idx] = arr[last];
        }
        arr.length = last;
    }
}

class CachedQueryCacheEntry<Args extends readonly ArgTypes[] = readonly ArgTypes[]> implements QueryCacheEntry<Args> {
    private entities: Map<string, Entity>;
    private entityResults = new Map<Entity, ArgsToData<Args>>();
    private resources: Map<UnknownResource, unknown>;
    private wrappedResult: ArgsToData<Args>[] = [];
    private resultValid = false;
    private childEntries: QueryCacheEntry[] | undefined;
    private unsubscribed = false;
    private readonly argKinds: Uint8Array;
    private readonly argTargets: unknown[];
    private argQueryEntries: (QueryCacheEntry | undefined)[] | undefined;
    private readonly isSimpleStepQuery: boolean;
    private readonly useEntityCacheForStep: boolean;
    anchorComp: UnknownComponent | null = null;
    indexedComps: UnknownComponent[] | null = null;
    indexedResources: UnknownResource[] | null = null;
    unsubscribe: () => void;

    constructor(private queryCache: QueryCache,
        readonly query: Query,
        private getArg: World['getArg'],
        entities: EntityMapWithEvents,
        private worldResources: ResourceMapWrapped,
        private resolveArg?: FastResolveArg) {
        const qArgs = query.args;
        const argLen = qArgs.length;
        const kinds = new Uint8Array(argLen);
        const targets = new Array<unknown>(argLen);
        for (let i = 0; i < argLen; i++) {
            const a = qArgs[i];
            if (a instanceof Resource) {
                kinds[i] = ARG_RESOURCE;
                targets[i] = a;
            } else if (a instanceof Component) {
                kinds[i] = ARG_COMPONENT;
                targets[i] = a;
            } else if (a instanceof Query) {
                kinds[i] = ARG_QUERY;
                targets[i] = a;
            } else if (a === UUID) {
                kinds[i] = ARG_UUID;
            } else if (a === GetEntity) {
                kinds[i] = ARG_ENTITY;
            } else if (a instanceof EcsEvent) {
                kinds[i] = ARG_EVENT;
                targets[i] = a;
            } else if (a instanceof ArgModifier && (a as UnknownArgModifier).optionalValue !== undefined) {
                const inner = (a as UnknownArgModifier).optionalValue;
                if (inner instanceof Resource) {
                    kinds[i] = ARG_OPT_RES;
                    targets[i] = inner;
                } else if (inner instanceof Component) {
                    kinds[i] = ARG_OPT_COMP;
                    targets[i] = inner;
                } else {
                    kinds[i] = ARG_FALLBACK;
                    targets[i] = a;
                }
            } else {
                kinds[i] = ARG_FALLBACK;
                targets[i] = a;
            }
        }
        this.argKinds = kinds;
        this.argTargets = targets;
        this.isSimpleStepQuery = query.queries.length === 0
            && query.stepExcludeComponent === undefined
            && query.stepHasPendingWork === undefined;
        this.useEntityCacheForStep = !query.hasModifierQueries && query.queries.length === 0;
        this.entities = new Map();
        for (const [uuid, entity] of entities) {
            if (query.supportsEntity(entity)) {
                this.entities.set(uuid, entity);
            }
        }
        this.resources = new Map();
        const trackedResources = query.allResources;
        for (const [resource, val] of worldResources) {
            if (trackedResources === null || trackedResources.has(resource)) {
                this.resources.set(resource, val);
            }
        }

        this.unsubscribe = () => {
            if (this.unsubscribed) {
                return;
            }
            this.unsubscribed = true;
            this.queryCache.unregisterEntry(this);
            this.entities.clear();
            this.entityResults.clear();
            this.resources.clear();
            this.wrappedResult = [];
            this.childEntries = undefined;
            this.resultValid = false;
        };
    }

    onEntitySet(uuid: string, entity: Entity): void {
        if (this.entities.get(uuid) === entity) {
            return;
        }
        if (this.query.supportsEntity(entity)) {
            this.entities.set(uuid, entity);
            this.entityResults.delete(entity);
            this.resultValid = false;
        } else if (this.entities.has(uuid)) {
            const prev = this.entities.get(uuid);
            this.entities.delete(uuid);
            if (prev) {
                this.entityResults.delete(prev);
            }
            this.entityResults.delete(entity);
            this.resultValid = false;
        }
    }

    onEntityDelete(uuid: string, entity: Entity): void {
        if (this.entities.delete(uuid)) {
            this.entityResults.delete(entity);
            this.resultValid = false;
        }
    }

    onAddComponent(uuid: string, entity: Entity): void {
        const wasPresent = this.entities.has(uuid);
        const isSupported = this.query.supportsEntity(entity);
        if (!wasPresent && !isSupported) {
            return;
        }
        if (isSupported) {
            this.entities.set(uuid, entity);
        }
        this.entityResults.delete(entity); // for `Optional` etc.
        this.resultValid = false;
    }

    onChangeComponentAlways(uuid: string, entity: Entity): void {
        if (!this.entities.has(uuid)) {
            if (this.query.supportsEntity(entity)) {
                this.entities.set(uuid, entity);
                this.entityResults.delete(entity);
                this.resultValid = false;
            }
            return;
        }
        this.entityResults.delete(entity);
        this.resultValid = false;
    }

    onDeleteComponent(uuid: string, entity: Entity, component: UnknownComponent): void {
        if (!this.entities.has(uuid)) {
            return;
        }
        if (this.query.components.has(component) && !this.query.supportsEntity(entity)) {
            this.entities.delete(uuid);
        }
        this.entityResults.delete(entity);
        this.resultValid = false;
    }

    onResourceSetAlways(resource: UnknownResource, val: unknown): void {
        if (this.resources.has(resource) && this.resources.get(resource) === val) {
            return;
        }
        this.resources.set(resource, val);
        // Resources are global, so delete all cached results for entities.
        this.entityResults.clear();
        this.resultValid = false;
    }

    onResourceDelete(resource: UnknownResource): void {
        this.resources.delete(resource);
        this.entityResults.clear();
        this.resultValid = false;
    }

    invalidateChildEntries(): void {
        this.childEntries = undefined;
        this.argQueryEntries = undefined;
        this.entityResults.clear();
        this.resultValid = false;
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
        const useEntityCache = cacheStep && !this.query.hasModifierQueries;
        if (useEntityCache) {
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
            const resolve = this.resolveArg;
            if (!resolve) {
                const args = this.query.args;
                const len = args.length;
                const rightResults: unknown[] = new Array(len);
                for (let i = 0; i < len; i++) {
                    const result = this.getArg(args[i], entity, event);
                    if (isLeft(result)) {
                        return MISSING_ARG;
                    }
                    rightResults[i] = result.right;
                }
                const result = rightResults as unknown as ArgsToData<Args>;
                if (useEntityCache) {
                    this.entityResults.set(entity, result);
                }
                return result;
            }

            const kinds = this.argKinds;
            const targets = this.argTargets;
            const len = kinds.length;
            const rightResults: unknown[] = new Array(len);
            const comps = entity.components;
            const ress = this.worldResources;
            for (let i = 0; i < len; i++) {
                switch (kinds[i]) {
                    case ARG_COMPONENT: {
                        const c = targets[i] as UnknownComponent;
                        const val = comps.get(c);
                        if (val === undefined && !comps.has(c)) {
                            return MISSING_ARG;
                        }
                        rightResults[i] = val;
                        break;
                    }
                    case ARG_RESOURCE: {
                        const r = targets[i] as UnknownResource;
                        const val = ress.get(r);
                        if (val === undefined && !ress.has(r)) {
                            throw new Error(`Missing resource ${String(r)}`);
                        }
                        rightResults[i] = val;
                        break;
                    }
                    case ARG_OPT_COMP:
                        rightResults[i] = comps.get(targets[i] as UnknownComponent);
                        break;
                    case ARG_OPT_RES:
                        rightResults[i] = ress.get(targets[i] as UnknownResource);
                        break;
                    case ARG_UUID:
                        rightResults[i] = entity.uuid;
                        break;
                    case ARG_ENTITY:
                        rightResults[i] = entity;
                        break;
                    case ARG_QUERY: {
                        let qEntries = this.argQueryEntries;
                        if (!qEntries) {
                            qEntries = new Array(len);
                            this.argQueryEntries = qEntries;
                        }
                        let qe = qEntries[i];
                        if (!qe) {
                            qe = this.queryCache.get(targets[i] as Query);
                            qEntries[i] = qe;
                        }
                        rightResults[i] = qe.getResult();
                        break;
                    }
                    case ARG_EVENT:
                        if (!event || event[0] !== targets[i]) {
                            return MISSING_ARG;
                        }
                        rightResults[i] = event[1];
                        break;
                    default: {
                        const val = resolve(targets[i] as ArgTypes, entity, event);
                        if (val === MISSING_ARG) {
                            return MISSING_ARG;
                        }
                        rightResults[i] = val;
                        break;
                    }
                }
            }

            const result = rightResults as unknown as ArgsToData<Args>;
            if (useEntityCache) {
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
            const hasPending = this.query.stepHasPendingWork?.(this.worldResources) === true;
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
        if (this.resultValid && this.isSimpleStepQuery) {
            return this.wrappedResult;
        }
        if (this.resultValid
            && this.query.stepHasPendingWork?.(this.worldResources) !== true
            && this.query.queries.length === 0) {
            return this.wrappedResult;
        }
        if (this.valid) {
            return this.wrappedResult;
        }
        const out = this.wrappedResult;
        const hasPending = this.query.stepHasPendingWork?.(this.worldResources) === true;
        const excludeComp = !hasPending ? this.query.stepExcludeComponent : undefined;
        const fastRowCache = this.useEntityCacheForStep;
        const entityResults = this.entityResults;
        let outIdx = 0;
        for (const entity of this.entities.values()) {
            if (excludeComp !== undefined
                && entity.components.get(excludeComp) !== undefined) {
                continue;
            }
            if (fastRowCache) {
                const cached = entityResults.get(entity);
                if (cached !== undefined) {
                    out[outIdx++] = cached;
                    continue;
                }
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

    get valid() {
        if (!this.resultValid || this.query.stepHasPendingWork?.(this.worldResources) === true) {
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

type QueryArgsList = readonly ArgTypes[];
export class QueryCache extends DefaultMap<Query, QueryCacheEntry> {
    // Inverted indexes: dispatch entity/component/resource mutations only to matching queries
    private entriesByAnchorComp = new Map<UnknownComponent, CachedQueryCacheEntry[]>();
    private zeroReqCompEntries: CachedQueryCacheEntry[] = [];
    private entriesByAllComp = new Map<UnknownComponent, CachedQueryCacheEntry[]>();
    private wildcardCompEntries: CachedQueryCacheEntry[] = [];
    private entriesByResource = new Map<UnknownResource, CachedQueryCacheEntry[]>();
    private wildcardResEntries: CachedQueryCacheEntry[] = [];
    private prevEntityByUuid = new Map<string, Entity>();
    private rootSubs: Array<{ unsubscribe: () => void }> | undefined;
    private activeEntries = 0;
    private entitiesRef: EntityMapWithEvents;
    private resourcesRef: ResourceMapWrapped;

    constructor(
        entities: EntityMapWithEvents,
        resources: ResourceMapWrapped,
        getArg: World['getArg'],
        resolveArg?: FastResolveArg,
    ) {
        super((query: Query) => {
            const entry = new CachedQueryCacheEntry(this, query, getArg, entities, resources, resolveArg);
            this.registerEntry(entry);
            return entry;
        });
        this.entitiesRef = entities;
        this.resourcesRef = resources;
    }

    private ensureRootSubscribed(): void {
        if (this.rootSubs) return;
        const entities = this.entitiesRef;
        const resources = this.resourcesRef;
        this.prevEntityByUuid.clear();
        for (const [uuid, entity] of entities) {
            this.prevEntityByUuid.set(uuid, entity);
        }

        this.rootSubs = [
            entities.events.setAlways.subscribe(([uuid, entity]) => {
                const prev = this.prevEntityByUuid.get(uuid);
                if (prev === entity) {
                    return;
                }
                if (prev !== undefined) {
                    this.dispatchEntityDelete(uuid, prev);
                }
                this.prevEntityByUuid.set(uuid, entity);
                this.dispatchEntitySet(uuid, entity);
            }),
            entities.events.delete.subscribe((vals) => {
                for (const [uuid, entity] of vals) {
                    this.prevEntityByUuid.delete(uuid);
                    this.dispatchEntityDelete(uuid, entity);
                }
            }),
            entities.events.addComponent.subscribe(([uuid, entity, component]) => {
                const list = this.entriesByAllComp.get(component);
                if (list) {
                    for (let i = 0, len = list.length; i < len; i++) {
                        list[i].onAddComponent(uuid, entity);
                    }
                }
                const wild = this.wildcardCompEntries;
                for (let i = 0, len = wild.length; i < len; i++) {
                    wild[i].onAddComponent(uuid, entity);
                }
            }),
            entities.events.changeComponentAlways.subscribe(([uuid, entity, component]) => {
                const list = this.entriesByAllComp.get(component);
                if (list) {
                    for (let i = 0, len = list.length; i < len; i++) {
                        list[i].onChangeComponentAlways(uuid, entity);
                    }
                }
                const wild = this.wildcardCompEntries;
                for (let i = 0, len = wild.length; i < len; i++) {
                    wild[i].onChangeComponentAlways(uuid, entity);
                }
            }),
            entities.events.deleteComponent.subscribe(([uuid, entity, component]) => {
                const list = this.entriesByAllComp.get(component);
                if (list) {
                    for (let i = 0, len = list.length; i < len; i++) {
                        list[i].onDeleteComponent(uuid, entity, component);
                    }
                }
                const wild = this.wildcardCompEntries;
                for (let i = 0, len = wild.length; i < len; i++) {
                    wild[i].onDeleteComponent(uuid, entity, component);
                }
            }),
            resources.events.setAlways.subscribe(([resource, val]) => {
                const list = this.entriesByResource.get(resource);
                if (list) {
                    for (let i = 0, len = list.length; i < len; i++) {
                        list[i].onResourceSetAlways(resource, val);
                    }
                }
                const wild = this.wildcardResEntries;
                for (let i = 0, len = wild.length; i < len; i++) {
                    wild[i].onResourceSetAlways(resource, val);
                }
            }),
            resources.events.delete.subscribe((vals) => {
                for (const [resource] of vals) {
                    const list = this.entriesByResource.get(resource);
                    if (list) {
                        for (let i = 0, len = list.length; i < len; i++) {
                            list[i].onResourceDelete(resource);
                        }
                    }
                    const wild = this.wildcardResEntries;
                    for (let i = 0, len = wild.length; i < len; i++) {
                        wild[i].onResourceDelete(resource);
                    }
                }
            }),
        ];
    }

    private detachRootIfEmpty(): void {
        if (this.activeEntries <= 0 && this.rootSubs) {
            for (const sub of this.rootSubs) {
                sub.unsubscribe();
            }
            this.rootSubs = undefined;
            this.prevEntityByUuid.clear();
        }
    }

    private dispatchEntitySet(uuid: string, entity: Entity): void {
        const zero = this.zeroReqCompEntries;
        for (let i = 0, len = zero.length; i < len; i++) {
            zero[i].onEntitySet(uuid, entity);
        }
        const byAnchor = this.entriesByAnchorComp;
        for (const comp of entity.components.keys()) {
            const list = byAnchor.get(comp);
            if (list) {
                for (let i = 0, len = list.length; i < len; i++) {
                    list[i].onEntitySet(uuid, entity);
                }
            }
        }
    }

    private dispatchEntityDelete(uuid: string, entity: Entity): void {
        const zero = this.zeroReqCompEntries;
        for (let i = 0, len = zero.length; i < len; i++) {
            zero[i].onEntityDelete(uuid, entity);
        }
        const byAnchor = this.entriesByAnchorComp;
        for (const comp of entity.components.keys()) {
            const list = byAnchor.get(comp);
            if (list) {
                for (let i = 0, len = list.length; i < len; i++) {
                    list[i].onEntityDelete(uuid, entity);
                }
            }
        }
    }

    private registerEntry(entry: CachedQueryCacheEntry): void {
        this.ensureRootSubscribed();
        this.activeEntries++;
        const query = entry.query;
        // 1. Anchor component (pick least-crowded required component for entity add/delete dispatch)
        if (query.components.size === 0) {
            entry.anchorComp = null;
            this.zeroReqCompEntries.push(entry);
        } else {
            let bestComp: UnknownComponent | null = null;
            let bestCount = Infinity;
            for (const comp of query.components) {
                const cnt = this.entriesByAnchorComp.get(comp)?.length ?? 0;
                if (cnt < bestCount) {
                    bestCount = cnt;
                    bestComp = comp;
                }
            }
            entry.anchorComp = bestComp!;
            let list = this.entriesByAnchorComp.get(bestComp!);
            if (!list) {
                list = [];
                this.entriesByAnchorComp.set(bestComp!, list);
            }
            list.push(entry);
        }

        // 2. All referenced components (for add/change/deleteComponent dispatch)
        if (query.allComponents === null) {
            entry.indexedComps = null;
            this.wildcardCompEntries.push(entry);
        } else {
            const comps: UnknownComponent[] = [];
            for (const comp of query.allComponents) {
                comps.push(comp);
            }
            if (query.stepExcludeComponent && !query.allComponents.has(query.stepExcludeComponent)) {
                comps.push(query.stepExcludeComponent);
            }
            entry.indexedComps = comps;
            for (let i = 0; i < comps.length; i++) {
                const comp = comps[i];
                let list = this.entriesByAllComp.get(comp);
                if (!list) {
                    list = [];
                    this.entriesByAllComp.set(comp, list);
                }
                list.push(entry);
            }
        }

        // 3. All referenced resources (for resource set/delete dispatch)
        if (query.allResources === null) {
            entry.indexedResources = null;
            this.wildcardResEntries.push(entry);
        } else {
            const ress: UnknownResource[] = [];
            for (const res of query.allResources) {
                ress.push(res);
                let list = this.entriesByResource.get(res);
                if (!list) {
                    list = [];
                    this.entriesByResource.set(res, list);
                }
                list.push(entry);
            }
            entry.indexedResources = ress;
        }
    }

    unregisterEntry(entry: CachedQueryCacheEntry): void {
        if (entry.anchorComp === null) {
            removeFromArray(this.zeroReqCompEntries, entry);
        } else {
            const list = this.entriesByAnchorComp.get(entry.anchorComp);
            if (list) removeFromArray(list, entry);
        }
        if (entry.indexedComps === null) {
            removeFromArray(this.wildcardCompEntries, entry);
        } else {
            for (let i = 0; i < entry.indexedComps.length; i++) {
                const list = this.entriesByAllComp.get(entry.indexedComps[i]);
                if (list) removeFromArray(list, entry);
            }
        }
        if (entry.indexedResources === null) {
            removeFromArray(this.wildcardResEntries, entry);
        } else {
            for (let i = 0; i < entry.indexedResources.length; i++) {
                const list = this.entriesByResource.get(entry.indexedResources[i]);
                if (list) removeFromArray(list, entry);
            }
        }
        this.activeEntries = Math.max(0, this.activeEntries - 1);
        this.detachRootIfEmpty();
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
        if (super.has(query)) {
            super.get(query).unsubscribe();
        }
        const deleted = super.delete(query);
        if (deleted) {
            for (const [otherQuery, entry] of this) {
                if (otherQuery.queries.includes(query)) {
                    entry.invalidateChildEntries?.();
                }
            }
        }
        return deleted;
    };

    override clear(): void {
        for (const entry of this.values()) {
            entry.unsubscribe();
        }
        this.entriesByAnchorComp.clear();
        this.zeroReqCompEntries.length = 0;
        this.entriesByAllComp.clear();
        this.wildcardCompEntries.length = 0;
        this.entriesByResource.clear();
        this.wildcardResEntries.length = 0;
        this.activeEntries = 0;
        this.detachRootIfEmpty();
        super.clear();
    }
}

import * as t from 'io-ts';
import { set } from '../datatypes/set';
import { Component, UnknownComponent } from '../component';
import { map } from '../datatypes/map';
import { Entity } from '../entity';
import { Plugin } from '../plugin';
import { Resource } from '../resource';
import { isLeft } from 'nova_ecs/either';
import { Serializer, SerializerPlugin, SerializerResource } from './serializer_plugin';
import { EventMap } from '../event_map';
import { applyPatches, applyPatchesBestEffort, cloneValue, diffValues, isCloneableContainer, Patch, valuesEqual } from '../patch';


export interface OptionalComponentDelta<Data, Delta> {
    componentType: t.Type<Data, unknown, unknown>;
    deltaType?: t.Type<Delta, unknown, unknown>;
    getDelta?: (a: Data, b: Data, patches: Patch[]) => Delta | undefined;
    applyDelta?: (componentData: Data, delta: Delta) => Data | void;
    /**
     * Optional custom snapshot function for hot components (e.g. MovementState,
     * Health stats) that maintain a lightweight baseline and custom delta logic.
     */
    snapshotValue?: (data: Data) => Data;
    isSnapshotDirty?: (baseline: Data, current: Data) => boolean;
}

export type ComponentDelta<Data, Delta> = {
    componentType: t.Type<Data, unknown, unknown>;
    deltaType: t.Type<Delta, unknown, unknown>;
    getDelta: (a: Data, b: Data, patches: Patch[]) => Delta | undefined;
    applyDelta: (componentData: Data, delta: Delta) => Data | void;
    snapshotValue?: (data: Data) => Data;
    isSnapshotDirty?: (baseline: Data, current: Data) => boolean;
};

interface ComponentDeltaMap<K extends Component<any>>
    extends Map<K, ComponentDelta<unknown, unknown>> {
    get<Data>(key: Component<Data>): ComponentDelta<Data, unknown> | undefined;
    set<Data>(key: Component<Data>, val: ComponentDelta<Data, any>): this;
}

export const EntityDelta = t.partial({
    componentStates: map(t.string /* Component Name */, t.unknown /* State */),
    componentDeltas: map(t.string /* Component Name */, t.unknown /* Delta */),
    removeComponents: set(t.string /* Component Name */),
});

export type EntityDelta = t.TypeOf<typeof EntityDelta>;

interface DeltaCheckEntry {
    component: UnknownComponent;
    deltaFuncs: ComponentDelta<unknown, unknown>;
    trackedData: unknown;
    baseline: unknown;
    hasBaseline: boolean;
}

const DeltaComponent = new Component<{
    components: Map<UnknownComponent, unknown>,
    snapshots: Map<UnknownComponent, unknown>,
    checkList?: DeltaCheckEntry[],
}>('DeltaComponent');

export class DeltaMaker {
    readonly componentDeltas: ComponentDeltaMap<UnknownComponent> = new Map();
    private readonly trackedEntities = new Map<Entity, {
        dirty: boolean,
        subscriptions: Array<{ unsubscribe: () => void }>,
    }>();
    private readonly internalUpdates = new Set<Entity>();

    constructor(private serializer: Serializer) { }

    addComponent<Data, Delta>(component: Component<Data>,
        componentDelta: OptionalComponentDelta<Data, Delta>) {
        this.serializer.addComponent(component, componentDelta.componentType);
        this.componentDeltas.set(component, {
            componentType: componentDelta.componentType,
            deltaType: componentDelta.deltaType ?? patchDeltaType,
            getDelta: componentDelta.getDelta ?? patchGetDelta,
            applyDelta: componentDelta.applyDelta ?? patchApplyDelta,
            snapshotValue: componentDelta.snapshotValue,
            isSnapshotDirty: componentDelta.isSnapshotDirty,
        });
        for (const [entity, tracking] of this.trackedEntities) {
            tracking.dirty = true;
            const dc = entity.components.get(DeltaComponent);
            if (dc) dc.checkList = undefined;
        }
    }

    /**
     * Starts tracking an entity's component changes via plain baseline
     * snapshots and EventMap subscriptions (zero proxies).
     */
    track(entity: Entity) {
        if (this.trackedEntities.has(entity)) {
            return;
        }

        const tracking = {
            dirty: true,
            subscriptions: [] as Array<{ unsubscribe: () => void }>,
        };
        const markDirty = (component?: UnknownComponent) => {
            if (component && this.componentDeltas.has(component) && !this.internalUpdates.has(entity)) {
                tracking.dirty = true;
            }
        };

        tracking.subscriptions.push(
            entity.components.events.setAlways.subscribe(([component]) =>
                markDirty(component)),
            entity.components.events.delete.subscribe((components) => {
                for (const [component] of components) {
                    if (this.componentDeltas.has(component)) {
                        markDirty(component);
                        break;
                    }
                }
            }),
        );
        this.trackedEntities.set(entity, tracking);
    }

    isDirty(entity: Entity) {
        this.track(entity);
        const tracking = this.trackedEntities.get(entity)!;
        if (tracking.dirty) {
            return true;
        }

        // In-place property mutations on plain objects do not emit EventMap
        // events. When tracking.dirty is false, deltaComponent.components holds
        // the exact set of tracked replicated components (any set/delete sets
        // tracking.dirty = true via subscriptions).
        const deltaComponent = entity.components.get(DeltaComponent);
        if (!deltaComponent) {
            for (const component of entity.components.keys()) {
                if (this.componentDeltas.has(component)) {
                    tracking.dirty = true;
                    return true;
                }
            }
            return false;
        }

        let checkList = deltaComponent.checkList;
        if (checkList === undefined) {
            const snapshots = deltaComponent.snapshots;
            checkList = [];
            for (const [component, trackedData] of deltaComponent.components) {
                const deltaFuncs = this.componentDeltas.get(component);
                if (!deltaFuncs) {
                    continue;
                }
                checkList.push({
                    component,
                    deltaFuncs,
                    trackedData,
                    baseline: snapshots.get(component),
                    hasBaseline: snapshots.has(component),
                });
            }
            deltaComponent.checkList = checkList;
        }

        for (let i = 0; i < checkList.length; i++) {
            const entry = checkList[i];
            if (!entity.components.has(entry.component)) {
                tracking.dirty = true;
                return true;
            }
            const data = entity.components.get(entry.component);
            if (!Object.is(entry.trackedData, data)) {
                tracking.dirty = true;
                return true;
            }
            if (!entry.hasBaseline) {
                tracking.dirty = true;
                return true;
            }
            const deltaFuncs = entry.deltaFuncs;
            if (deltaFuncs.isSnapshotDirty) {
                if (deltaFuncs.isSnapshotDirty(entry.baseline, data)) {
                    tracking.dirty = true;
                    return true;
                }
            } else if (!valuesEqual(entry.baseline, data)) {
                tracking.dirty = true;
                return true;
            }
        }
        return false;
    }

    /**
     * Checks one registered component without consuming the entity's delta.
     * This lets systems that have side effects for a specific component share
     * the dirty tracking used by replication without stealing that component's
     * outbound delta.
     */
    isComponentDirty<Data>(entity: Entity, component: Component<Data>): boolean {
        const comp = component as unknown as UnknownComponent;
        const deltaFuncs = this.componentDeltas.get(comp);
        if (!deltaFuncs) {
            return false;
        }
        this.track(entity);
        const deltaComponent = entity.components.get(DeltaComponent);
        if (!entity.components.has(comp)) {
            return Boolean(deltaComponent?.components.has(comp));
        }
        const data = entity.components.get(comp);
        if (!deltaComponent
            || !deltaComponent.components.has(comp)
            || !Object.is(deltaComponent.components.get(comp), data)
            || !deltaComponent.snapshots.has(comp)) {
            return true;
        }
        const baseline = deltaComponent.snapshots.get(comp);
        if (deltaFuncs.isSnapshotDirty) {
            return deltaFuncs.isSnapshotDirty(baseline, data);
        }
        return !valuesEqual(baseline, data);
    }

    clearDirty(entity: Entity) {
        const tracking = this.trackedEntities.get(entity);
        if (tracking) {
            tracking.dirty = false;
        }
    }

    /**
     * Stops tracking an entity's component deltas and clears its baselines.
     */
    untrack(entity: Entity) {
        const tracking = this.trackedEntities.get(entity);
        if (!tracking && !entity.components.has(DeltaComponent)) {
            return;
        }
        for (const subscription of tracking?.subscriptions ?? []) {
            subscription.unsubscribe();
        }
        this.trackedEntities.delete(entity);
        entity.components.delete(DeltaComponent);
    }

    untrackExcept(entities: ReadonlySet<Entity>) {
        for (const entity of this.trackedEntities.keys()) {
            if (!entities.has(entity)) {
                this.untrack(entity);
            }
        }
    }

    /**
     * Gets the changes that have been made to an entity since the last
     * call to `getDelta`. Diffs plain mutable components against stored
     * baseline snapshots without proxies.
     */
    getDelta(entity: Entity): EntityDelta | undefined {
        this.track(entity);
        if (!this.isDirty(entity)) {
            return;
        }

        this.internalUpdates.add(entity);
        try {
            let componentStates: Map<string, unknown> | undefined;
            let componentDeltas: Map<string, unknown> | undefined;

            let deltaComponent = entity.components.get(DeltaComponent);
            if (!deltaComponent) {
                deltaComponent = { components: new Map(), snapshots: new Map() };
                entity.components.set(DeltaComponent, deltaComponent);
            }
            const trackedComponents = deltaComponent.components;
            const snapshots = deltaComponent.snapshots;

            for (const [component, data] of entity.components) {
                // Ignore unsupported components
                const componentDeltaFuncs = this.componentDeltas.get(component);
                if (!componentDeltaFuncs) {
                    continue;
                }

                const hasBaseline = trackedComponents.has(component);
                const matchesBaseline = hasBaseline
                    && Object.is(trackedComponents.get(component), data);
                if (matchesBaseline) {
                    // Use deltas for components we've already seen.
                    const { getDelta, deltaType, snapshotValue, isSnapshotDirty } = componentDeltaFuncs;
                    const baseline = snapshots.has(component)
                        ? snapshots.get(component)
                        : data;

                    if (snapshotValue) {
                        if (isSnapshotDirty && !isSnapshotDirty(baseline, data)) {
                            continue;
                        }
                        const delta = getDelta(baseline, data, []);
                        if (delta !== undefined) {
                            const encodedDelta = deltaType.encode(delta);
                            snapshots.set(component, snapshotValue(data));
                            (componentDeltas ??= new Map()).set(
                                component.name,
                                encodedDelta,
                            );
                        }
                    } else {
                        if (isSnapshotDirty ? !isSnapshotDirty(baseline, data) : valuesEqual(baseline, data)) {
                            continue;
                        }
                        const patches = diffValues(baseline, data);
                        const delta = getDelta(baseline, data, patches);
                        if (delta !== undefined) {
                            const encodedDelta = deltaType.encode(delta);
                            (componentDeltas ??= new Map()).set(
                                component.name,
                                encodedDelta,
                            );
                        }
                        if (!snapshots.has(component)) {
                            snapshots.set(component, cloneValue(data));
                        } else if (patches.length > 0) {
                            try {
                                snapshots.set(component, applyPatches(baseline, patches));
                            } catch {
                                snapshots.set(component, cloneValue(data));
                            }
                        }
                    }
                } else {
                    // Use the full state for components we haven't seen before or which
                    // have been replaced.
                    const componentType = this.serializer.componentTypes.get(component);
                    if (!componentType) {
                        throw new Error(`Expected to have component type for ${component.name}`);
                    }
                    const encodedState = componentType.encode(data);
                    (componentStates ??= new Map()).set(
                        component.name,
                        encodedState,
                    );
                    snapshots.set(
                        component,
                        componentDeltaFuncs.snapshotValue
                            ? componentDeltaFuncs.snapshotValue(data)
                            : cloneValue(data),
                    );
                    trackedComponents.set(component, data);
                }
            }

            // Only replicated components belong in the baseline. A server-only
            // marker such as NpcTrafficComponent would otherwise appear in
            // removeComponents, and clients warn "Missing component".
            let removedComponents: Set<string> | undefined;
            for (const component of trackedComponents.keys()) {
                if (!entity.components.has(component)) {
                    (removedComponents ??= new Set()).add(component.name);
                    trackedComponents.delete(component);
                    snapshots.delete(component);
                }
            }

            deltaComponent.checkList = undefined;
            this.clearDirty(entity);
            if (!componentStates && !componentDeltas && !removedComponents) {
                return;
            }
            const entityDelta: EntityDelta = {};
            if (componentStates) {
                entityDelta.componentStates = componentStates;
            }
            if (componentDeltas) {
                entityDelta.componentDeltas = componentDeltas;
            }
            if (removedComponents) {
                entityDelta.removeComponents = removedComponents;
            }
            return entityDelta;
        } finally {
            this.internalUpdates.delete(entity);
        }
    }

    /**
     * Apply a delta to an entity. Returns the set of components that
     * the delta had but the entity was missing.
     */
    applyDelta(entity: Entity, delta: EntityDelta): Set<UnknownComponent> {
        const missingComponents: Set<UnknownComponent> = new Set();

        // Create new components from states
        for (const [componentName, componentState] of delta.componentStates ?? []) {
            const component = this.serializer.componentsByName.get(componentName);
            if (!component) {
                console.warn(`Missing component ${componentName}`);
                continue;
            }
            const componentType = this.serializer.componentTypes.get(component);
            if (!componentType) {
                console.warn(`Missing component type for ${componentName}`);
                continue;
            }
            const decoded = componentType.decode(componentState);
            if (isLeft(decoded)) {
                console.warn(`Failed to decode component ${componentName}`, decoded.left);
                continue;
            }
            // Use set instead of setSilent because this is a new component.
            entity.components.set(component, decoded.right);
        }

        // Apply component deltas
        for (const [componentName, encodedDelta] of delta.componentDeltas ?? []) {
            const component = this.serializer.componentsByName.get(componentName);
            if (!component) {
                console.warn(`Missing component ${componentName}`);
                continue;
            }
            const componentDeltaFuncs = this.componentDeltas.get(component);
            if (!componentDeltaFuncs) {
                console.warn(`Missing component delta type for ${componentName}`);
                continue;
            }

            const { deltaType, applyDelta } = componentDeltaFuncs;

            if (!entity.components.has(component)) {
                // Cannot apply delta if the entity is missing the component.
                // Signal that the full state should be requested.
                missingComponents.add(component);
                continue;
            }
            const currentData = entity.components.get(component);

            const componentDelta = deltaType.decode(encodedDelta);
            if (isLeft(componentDelta)) {
                console.warn(`Failed to decode delta for component ${componentName}`);
                continue;
            }
            const newData = applyDelta(currentData, componentDelta.right);
            if (newData !== undefined && !Object.is(newData, currentData)) {
                // Use setSilent because this is an existing component.
                (entity.components as EventMap<UnknownComponent, unknown>)
                    .set(component, newData, true /* Silent */);
            }
        }

        // Remove components
        for (const componentName of delta.removeComponents ?? []) {
            const component = this.serializer.componentsByName.get(componentName);
            if (!component) {
                console.warn(`Missing component ${componentName}`);
                continue;
            }
            entity.components.delete(component);
        }

        return missingComponents;
    }

    private makeBaseline(
        deltaFuncs: ComponentDelta<unknown, unknown>,
        data: unknown,
    ): unknown {
        return deltaFuncs.snapshotValue
            ? deltaFuncs.snapshotValue(data)
            : cloneValue(data);
    }

    private isBaselineDirty(
        deltaFuncs: ComponentDelta<unknown, unknown>,
        baseline: unknown,
        current: unknown,
    ): boolean {
        return deltaFuncs.isSnapshotDirty
            ? deltaFuncs.isSnapshotDirty(baseline, current)
            : !valuesEqual(baseline, current);
    }

    private captureReadOnlySnapshot(
        deltaFuncs: ComponentDelta<unknown, unknown>,
        data: unknown,
    ): unknown {
        if (typeof data !== 'object' || data === null || isCloneableContainer(data)) {
            return cloneValue(data);
        }
        return deltaFuncs.componentType.encode(data);
    }

    private cloneForRemoteBase(
        deltaFuncs: ComponentDelta<unknown, unknown>,
        source: unknown,
    ): unknown {
        if (typeof source !== 'object' || source === null || isCloneableContainer(source)) {
            return cloneValue(source);
        }
        const decoded = deltaFuncs.componentType.decode(
            deltaFuncs.componentType.encode(source),
        );
        return isLeft(decoded) ? source : decoded.right;
    }

    private hasUnbaselinedRegisteredComponent(
        entity: Entity,
        deltaComponent: { components: Map<UnknownComponent, unknown> },
    ): boolean {
        for (const component of entity.components.keys()) {
            if (this.componentDeltas.has(component) && !deltaComponent.components.has(component)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Applies replicated state without treating it as a new local edit.
     *
     * Only components actually touched by `update()` have their tracking
     * baselines updated; untouched components keep their existing baselines
     * and dirty state (including `Stat` recharge/damage flags and in-place
     * `snapshotValue` mutations) without re-encoding or calling `untrack()`.
     */
    applyRemoteUpdate(entity: Entity, update: () => void): void {
        const tracking = this.trackedEntities.get(entity);
        if (!tracking) {
            update();
            return;
        }

        const existingDeltaComp = entity.components.get(DeltaComponent);
        const preRefs = new Map<UnknownComponent, unknown>();
        const preSnaps = new Map<UnknownComponent, unknown>();
        const wasDirtyBefore = new Set<UnknownComponent>();

        for (const [component, data] of entity.components) {
            const deltaFuncs = this.componentDeltas.get(component);
            if (!deltaFuncs) {
                continue;
            }
            preRefs.set(component, data);
            preSnaps.set(component, this.captureReadOnlySnapshot(deltaFuncs, data));
            if (existingDeltaComp && existingDeltaComp.snapshots.has(component)) {
                const trackedRef = existingDeltaComp.components.get(component);
                const baseline = existingDeltaComp.snapshots.get(component);
                if (!Object.is(trackedRef, data)
                    || this.isBaselineDirty(deltaFuncs, baseline, data)) {
                    wasDirtyBefore.add(component);
                }
            }
        }

        const setComponents = new Set<UnknownComponent>();
        const deletedComponents = new Set<UnknownComponent>();
        const subSet = entity.components.events.setAlways.subscribe(([component]) => {
            if (this.componentDeltas.has(component)) {
                setComponents.add(component);
            }
        });
        const subDel = entity.components.events.delete.subscribe(components => {
            for (const [component] of components) {
                if (this.componentDeltas.has(component)) {
                    deletedComponents.add(component);
                }
            }
        });

        this.internalUpdates.add(entity);
        try {
            update();
        } finally {
            subSet.unsubscribe();
            subDel.unsubscribe();
            this.internalUpdates.delete(entity);
        }

        const touched = new Set<UnknownComponent>();
        for (const component of setComponents) {
            touched.add(component);
        }
        for (const component of deletedComponents) {
            touched.add(component);
        }
        for (const [component, data] of entity.components) {
            const deltaFuncs = this.componentDeltas.get(component);
            if (!deltaFuncs || touched.has(component)) {
                continue;
            }
            if (!preRefs.has(component) || !Object.is(preRefs.get(component), data)) {
                touched.add(component);
                continue;
            }
            const postSnap = this.captureReadOnlySnapshot(deltaFuncs, data);
            if (!valuesEqual(preSnaps.get(component), postSnap)) {
                touched.add(component);
            }
        }
        for (const component of preRefs.keys()) {
            if (!entity.components.has(component)) {
                touched.add(component);
            }
        }

        if (touched.size === 0) {
            return;
        }

        this.internalUpdates.add(entity);
        try {
            let deltaComponent = entity.components.get(DeltaComponent);
            if (!deltaComponent) {
                deltaComponent = { components: new Map(), snapshots: new Map() };
                entity.components.set(DeltaComponent, deltaComponent);
            }

            let anyTouchedStillDirty = false;
            for (const component of touched) {
                const deltaFuncs = this.componentDeltas.get(component);
                if (!deltaFuncs) {
                    continue;
                }
                if (!entity.components.has(component)) {
                    deltaComponent.components.delete(component);
                    deltaComponent.snapshots.delete(component);
                    continue;
                }
                const postData = entity.components.get(component);
                const hadBaseline = deltaComponent.snapshots.has(component);
                if (!wasDirtyBefore.has(component) || !hadBaseline) {
                    deltaComponent.components.set(component, postData);
                    deltaComponent.snapshots.set(component, this.makeBaseline(deltaFuncs, postData));
                    continue;
                }

                const origBaseline = deltaComponent.snapshots.get(component);
                const isSelfTracking = Boolean(
                    deltaFuncs.snapshotValue && Object.is(origBaseline, preRefs.get(component)),
                );
                if (isSelfTracking) {
                    if (setComponents.has(component)) {
                        deltaComponent.components.set(component, postData);
                        deltaComponent.snapshots.set(
                            component,
                            this.makeBaseline(deltaFuncs, postData),
                        );
                    } else {
                        deltaComponent.components.set(component, postData);
                        deltaComponent.snapshots.set(component, postData);
                        anyTouchedStillDirty = true;
                    }
                    continue;
                }

                let nextBaseline: unknown;
                if (typeof origBaseline === 'object' && origBaseline !== null && !isCloneableContainer(origBaseline)) {
                    nextBaseline = this.makeBaseline(deltaFuncs, postData);
                } else {
                    const postSnap = this.captureReadOnlySnapshot(deltaFuncs, postData);
                    const remoteChanges = diffValues(preSnaps.get(component), postSnap);
                    try {
                        nextBaseline = applyPatches(cloneValue(origBaseline), remoteChanges);
                    } catch {
                        nextBaseline = this.makeBaseline(deltaFuncs, postData);
                    }
                }
                deltaComponent.components.set(component, postData);
                deltaComponent.snapshots.set(component, nextBaseline);
                if (this.isBaselineDirty(deltaFuncs, nextBaseline, postData)) {
                    anyTouchedStillDirty = true;
                }
            }

            deltaComponent.checkList = undefined;
            tracking.dirty = anyTouchedStillDirty
                || this.hasUnbaselinedRegisteredComponent(entity, deltaComponent);
        } finally {
            this.internalUpdates.delete(entity);
        }
    }

    /**
     * Applies a remote `EntityDelta` directly to the components named in `delta`
     * without disturbing untouched components' baselines or `Stat` dirty flags.
     *
     * When `mergeComponent` is supplied (and `hasMergePolicy` returns true for
     * the component, or is omitted), merged components record the pre-merge
     * remote value as their new baseline and install `merged` as the live value
     * without replaying `pending` on top of the merge result.
     */
    applyRemoteDelta(
        entity: Entity,
        delta: EntityDelta,
        mergeComponent?: (
            component: UnknownComponent,
            local: unknown,
            remote: unknown,
        ) => unknown,
        hasMergePolicy?: (component: UnknownComponent) => boolean,
    ): void {
        const tracking = this.trackedEntities.get(entity);
        const wasTracked = tracking !== undefined;
        const hasAnyWork = Boolean(
            delta.componentStates?.size
            || delta.componentDeltas?.size
            || delta.removeComponents?.size,
        );
        if (!hasAnyWork) {
            return;
        }

        this.internalUpdates.add(entity);
        try {
            let deltaComponent = wasTracked ? entity.components.get(DeltaComponent) : undefined;
            if (wasTracked && !deltaComponent) {
                deltaComponent = { components: new Map(), snapshots: new Map() };
                entity.components.set(DeltaComponent, deltaComponent);
            }

            let anyTouchedStillDirty = false;

            // 1. Apply full component states
            for (const [componentName, componentState] of delta.componentStates ?? []) {
                const component = this.serializer.componentsByName.get(componentName);
                if (!component) {
                    console.warn(`Missing component ${componentName}`);
                    continue;
                }
                const componentType = this.serializer.componentTypes.get(component);
                if (!componentType) {
                    console.warn(`Missing component type for ${componentName}`);
                    continue;
                }
                const decoded = componentType.decode(componentState);
                if (isLeft(decoded)) {
                    console.warn(`Failed to decode component ${componentName}`, decoded.left);
                    continue;
                }
                const remote = decoded.right;
                const deltaFuncs = this.componentDeltas.get(component);
                const hadLocal = entity.components.has(component);
                const useMerge = Boolean(
                    mergeComponent && hadLocal && (!hasMergePolicy || hasMergePolicy(component)),
                );

                if (useMerge && mergeComponent) {
                    const local = entity.components.get(component);
                    const merged = mergeComponent(component, local, remote);
                    if (merged !== undefined) {
                        if (!Object.is(local, merged)) {
                            entity.components.set(component, merged);
                        }
                        if (wasTracked && deltaComponent && deltaFuncs) {
                            const remoteBaseline = this.makeBaseline(deltaFuncs, remote);
                            deltaComponent.components.set(component, merged);
                            deltaComponent.snapshots.set(component, remoteBaseline);
                            if (this.isBaselineDirty(deltaFuncs, remoteBaseline, merged)) {
                                anyTouchedStillDirty = true;
                            }
                        }
                        continue;
                    }
                }

                entity.components.set(component, remote);
                if (wasTracked && deltaComponent && deltaFuncs) {
                    deltaComponent.components.set(component, remote);
                    deltaComponent.snapshots.set(
                        component,
                        this.makeBaseline(deltaFuncs, remote),
                    );
                }
            }

            // 2. Apply component deltas
            for (const [componentName, encodedDelta] of delta.componentDeltas ?? []) {
                const component = this.serializer.componentsByName.get(componentName);
                if (!component) {
                    console.warn(`Missing component ${componentName}`);
                    continue;
                }
                const deltaFuncs = this.componentDeltas.get(component);
                if (!deltaFuncs) {
                    console.warn(`Missing component delta type for ${componentName}`);
                    continue;
                }
                if (!entity.components.has(component)) {
                    continue;
                }
                const componentDelta = deltaFuncs.deltaType.decode(encodedDelta);
                if (isLeft(componentDelta)) {
                    console.warn(`Failed to decode delta for component ${componentName}`);
                    continue;
                }

                const local = entity.components.get(component);
                const hasBaseline = Boolean(
                    wasTracked && deltaComponent && deltaComponent.snapshots.has(component),
                );
                const baseline = hasBaseline ? deltaComponent!.snapshots.get(component) : undefined;
                const isSelfTracking = Boolean(
                    deltaFuncs.snapshotValue && hasBaseline && Object.is(baseline, local),
                );
                const useMerge = Boolean(
                    mergeComponent && (!hasMergePolicy || hasMergePolicy(component)),
                );

                if (useMerge && mergeComponent) {
                    const remoteSource = hasBaseline && !isSelfTracking ? baseline : local;
                    const remoteBase = this.cloneForRemoteBase(deltaFuncs, remoteSource);
                    const applied = deltaFuncs.applyDelta(remoteBase, componentDelta.right);
                    const remote = applied !== undefined ? applied : remoteBase;
                    const merged = mergeComponent(component, local, remote);
                    if (merged !== undefined) {
                        if (!Object.is(local, merged)) {
                            (entity.components as EventMap<UnknownComponent, unknown>)
                                .set(component, merged, true /* Silent */);
                        }
                        if (wasTracked && deltaComponent) {
                            if (isSelfTracking) {
                                if (Object.is(merged, remote)) {
                                    deltaComponent.components.set(component, merged);
                                    deltaComponent.snapshots.set(
                                        component,
                                        this.makeBaseline(deltaFuncs, remote),
                                    );
                                } else {
                                    deltaComponent.components.set(component, merged);
                                    deltaComponent.snapshots.set(component, merged);
                                    if (this.isBaselineDirty(deltaFuncs, merged, merged)) {
                                        anyTouchedStillDirty = true;
                                    }
                                }
                            } else {
                                const remoteBaseline = this.makeBaseline(deltaFuncs, remote);
                                deltaComponent.components.set(component, merged);
                                deltaComponent.snapshots.set(component, remoteBaseline);
                                if (this.isBaselineDirty(deltaFuncs, remoteBaseline, merged)) {
                                    anyTouchedStillDirty = true;
                                }
                            }
                        }
                        continue;
                    }
                }

                if (!wasTracked || !deltaComponent) {
                    const applied = deltaFuncs.applyDelta(local, componentDelta.right);
                    if (applied !== undefined && !Object.is(applied, local)) {
                        (entity.components as EventMap<UnknownComponent, unknown>)
                            .set(component, applied, true /* Silent */);
                    }
                    continue;
                }

                if (isSelfTracking) {
                    const hadPending = this.isBaselineDirty(deltaFuncs, baseline, local);
                    const applied = deltaFuncs.applyDelta(local, componentDelta.right);
                    const finalData = applied !== undefined ? applied : local;
                    if (!Object.is(finalData, local)) {
                        (entity.components as EventMap<UnknownComponent, unknown>)
                            .set(component, finalData, true /* Silent */);
                    }
                    deltaComponent.components.set(component, finalData);
                    deltaComponent.snapshots.set(component, finalData);
                    if (hadPending || this.isBaselineDirty(deltaFuncs, finalData, finalData)) {
                        anyTouchedStillDirty = true;
                    }
                    continue;
                }

                const replacedLocally = !hasBaseline
                    || !Object.is(deltaComponent.components.get(component), local);
                const dirtyLocally = hasBaseline
                    && (replacedLocally || this.isBaselineDirty(deltaFuncs, baseline, local));

                if (dirtyLocally && hasBaseline) {
                    const patches = deltaFuncs.snapshotValue ? [] : diffValues(baseline, local);
                    const pendingLocalDelta = deltaFuncs.getDelta(baseline, local, patches);

                    const remoteBase = this.cloneForRemoteBase(deltaFuncs, baseline);
                    const appliedRemote = deltaFuncs.applyDelta(remoteBase, componentDelta.right);
                    const remote = appliedRemote !== undefined ? appliedRemote : remoteBase;
                    const remoteBaseline = this.makeBaseline(deltaFuncs, remote);

                    let finalData = remote;
                    if (pendingLocalDelta !== undefined) {
                        const replayed = deltaFuncs.applyDelta(remote, pendingLocalDelta);
                        if (replayed !== undefined) {
                            finalData = replayed;
                        }
                    }
                    (entity.components as EventMap<UnknownComponent, unknown>)
                        .set(component, finalData, true /* Silent */);
                    deltaComponent.components.set(component, finalData);
                    deltaComponent.snapshots.set(component, remoteBaseline);
                    if (this.isBaselineDirty(deltaFuncs, remoteBaseline, finalData)) {
                        anyTouchedStillDirty = true;
                    }
                } else {
                    const applied = deltaFuncs.applyDelta(local, componentDelta.right);
                    const finalData = applied !== undefined ? applied : local;
                    if (!Object.is(finalData, local)) {
                        (entity.components as EventMap<UnknownComponent, unknown>)
                            .set(component, finalData, true /* Silent */);
                    }
                    deltaComponent.components.set(component, finalData);
                    deltaComponent.snapshots.set(
                        component,
                        this.makeBaseline(deltaFuncs, finalData),
                    );
                }
            }

            // 3. Remove components
            for (const componentName of delta.removeComponents ?? []) {
                const component = this.serializer.componentsByName.get(componentName);
                if (!component) {
                    console.warn(`Missing component ${componentName}`);
                    continue;
                }
                entity.components.delete(component);
                if (wasTracked && deltaComponent) {
                    deltaComponent.components.delete(component);
                    deltaComponent.snapshots.delete(component);
                }
            }

            if (wasTracked && tracking && deltaComponent) {
                deltaComponent.checkList = undefined;
                tracking.dirty = anyTouchedStillDirty
                    || this.hasUnbaselinedRegisteredComponent(entity, deltaComponent);
            }
        } finally {
            this.internalUpdates.delete(entity);
        }
    }
}

export const DeltaResource =
    new Resource<DeltaMaker>('DeltaResource');

export const DeltaPlugin: Plugin = {
    name: 'Delta',
    build(world) {
        world.addPlugin(SerializerPlugin);
        const serializer = world.resources.get(SerializerResource);
        if (!serializer) {
            throw new Error('Expected serializer resource to be present');
        }
        if (!world.resources.has(DeltaResource)) {
            world.resources.set(DeltaResource, new DeltaMaker(serializer));
        }
    }
};

const PatchCodec = t.intersection([t.type({
    op: t.union([t.literal('replace'), t.literal('remove'), t.literal('add')]),
    path: t.array(t.union([t.string, t.number]))
}), t.partial({
    value: t.unknown,
})]);

export const patchDeltaType = t.array(PatchCodec);

export function patchGetDelta<T>(_a: T, _b: T, patches: Patch[]) {
    if (patches.length > 0) {
        return patches;
    }
    return;
}

export function patchApplyDelta<T>(componentData: T, delta: Patch[]) {
    if (!delta || delta.length === 0) {
        return componentData;
    }
    // Apply each patch at most once so a stale path (e.g. from a concurrent
    // local merge or missing intermediate path) skips cleanly without aborting
    // the entity update or double-applying earlier non-idempotent patches.
    return applyPatchesBestEffort(componentData, delta);
}

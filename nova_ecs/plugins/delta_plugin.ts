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
import { applyPatches, cloneValue, diffValues, Patch, valuesEqual } from '../patch';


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
        const data = entity.components.get(comp);
        const deltaComponent = entity.components.get(DeltaComponent);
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
                        snapshots.set(component, cloneValue(data));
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

    /**
     * Applies replicated state without treating it as a new local edit.
     *
     * Tracked entities can have unsent local input when a remote update
     * arrives. Capture that input, establish the remote result as the new
     * tracking baseline, then reapply the local delta so it remains outbound.
     * This prevents client/server echo storms without dropping input.
     */
    applyRemoteUpdate(entity: Entity, update: () => void): void {
        const wasTracked = this.trackedEntities.has(entity);
        // Capture pre-edit baselines for patch-tracked components before
        // getDelta consumes them. Otherwise `update()` applies remote patches
        // on top of the local edit and replaying `pending` applies non-idempotent
        // patches (such as array `add` from `push()`) a second time.
        let originals: Map<UnknownComponent, unknown> | undefined;
        let pending: EntityDelta | undefined;
        if (wasTracked && this.isDirty(entity)) {
            const deltaComponent = entity.components.get(DeltaComponent);
            if (deltaComponent) {
                for (const [component, baseline] of deltaComponent.snapshots) {
                    const deltaFuncs = this.componentDeltas.get(component);
                    if (
                        deltaFuncs
                        && !deltaFuncs.snapshotValue
                        && Object.is(deltaComponent.components.get(component), entity.components.get(component))
                    ) {
                        (originals ??= new Map()).set(component, cloneValue(baseline));
                    }
                }
            }
            pending = this.getDelta(entity);
        }

        if (wasTracked) {
            this.untrack(entity);
        }
        if (pending?.componentDeltas?.size && originals) {
            for (const componentName of pending.componentDeltas.keys()) {
                const component = this.serializer.componentsByName.get(componentName);
                if (component && originals.has(component)) {
                    (entity.components as EventMap<UnknownComponent, unknown>)
                        .set(component, originals.get(component), true /* Silent */);
                }
            }
        }
        update();
        if (!wasTracked) {
            return;
        }

        this.track(entity);
        // A newly tracked entity initially reports its complete state. Consume
        // that snapshot so the remote update becomes the baseline.
        this.getDelta(entity);
        this.clearDirty(entity);
        if (pending) {
            if (pending.componentStates) {
                const deltaComponent = entity.components.get(DeltaComponent);
                if (deltaComponent) {
                    for (const componentName of pending.componentStates.keys()) {
                        const component = this.serializer.componentsByName.get(componentName);
                        if (component) {
                            deltaComponent.components.delete(component);
                            deltaComponent.snapshots.delete(component);
                        }
                    }
                    deltaComponent.checkList = undefined;
                }
            }
            this.applyDelta(entity, pending);
            // applyDelta writes silently. Mark the entity explicitly so the
            // preserved local edit is still sent on the next delta pass.
            this.trackedEntities.get(entity)!.dirty = true;
        }
    }

    applyRemoteDelta(
        entity: Entity,
        delta: EntityDelta,
        mergeComponent?: (
            component: UnknownComponent,
            local: unknown,
            remote: unknown,
        ) => unknown,
    ): void {
        let localComponents: Map<UnknownComponent, unknown> | undefined;
        if (mergeComponent) {
            const captureLocal = (componentName: string) => {
                const component = this.serializer.componentsByName.get(componentName);
                if (!component || localComponents?.has(component) || !entity.components.has(component)) {
                    return;
                }
                const data = entity.components.get(component);
                (localComponents ??= new Map()).set(component, cloneValue(data));
            };
            if (delta.componentStates) {
                for (const componentName of delta.componentStates.keys()) {
                    captureLocal(componentName);
                }
            }
            if (delta.componentDeltas) {
                for (const componentName of delta.componentDeltas.keys()) {
                    captureLocal(componentName);
                }
            }
        }

        this.applyRemoteUpdate(entity, () => {
            if (mergeComponent && delta.componentStates?.size && localComponents) {
                const filteredStates = new Map(delta.componentStates);
                const mergedStates = new Map<UnknownComponent, unknown>();
                for (const [componentName, componentState] of delta.componentStates) {
                    const component = this.serializer.componentsByName.get(componentName);
                    if (!component || !localComponents.has(component)) {
                        continue;
                    }
                    const componentType = this.serializer.componentTypes.get(component);
                    if (!componentType) {
                        continue;
                    }
                    const decoded = componentType.decode(componentState);
                    if (isLeft(decoded)) {
                        continue;
                    }
                    const local = localComponents.get(component);
                    const merged = mergeComponent(component, local, decoded.right);
                    filteredStates.delete(componentName);
                    localComponents.delete(component);
                    if (!Object.is(local, merged)) {
                        mergedStates.set(component, merged);
                    }
                }
                this.applyDelta(entity, {
                    ...delta,
                    componentStates: filteredStates.size > 0 ? filteredStates : undefined,
                });
                for (const [component, merged] of mergedStates) {
                    entity.components.set(component, merged);
                }
            } else {
                this.applyDelta(entity, delta);
            }
            if (localComponents) {
                for (const [component, local] of localComponents) {
                    if (!entity.components.has(component)) {
                        continue;
                    }
                    const remote = entity.components.get(component);
                    const merged = mergeComponent!(component, local, remote);
                    (entity.components as EventMap<UnknownComponent, unknown>)
                        .set(component, merged, true /* Silent */);
                }
            }
        });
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
    try {
        return applyPatches(componentData, delta);
    } catch {
        // If a batch patch fails (e.g. due to a concurrent local merge or a
        // missing intermediate path), apply each valid patch individually so
        // one stale path never aborts delta application for the whole entity.
        let currentVal = componentData;
        for (const patch of delta) {
            try {
                // JSON serialization strips `value: undefined` on replace patches
                const normalizedPatch: Patch =
                    patch.op === 'replace' && !('value' in patch)
                        ? { ...patch, value: undefined }
                        : patch;
                currentVal = applyPatches(currentVal, [normalizedPatch]);
            } catch {
                // Ignore individual unresolvable patch
            }
        }
        return currentVal;
    }
}

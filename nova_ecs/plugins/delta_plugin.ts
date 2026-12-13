import { applyPatches, createDraft, current, enablePatches, finishDraft, isDraft, isDraftable, original, setAutoFreeze, type Patch } from 'immer';
type Objectish = object;
import * as t from 'io-ts';
import { set } from '../datatypes/set';
import { Component, UnknownComponent } from '../component';
import { map } from '../datatypes/map';
import { Entity } from '../entity';
import { Plugin } from '../plugin';
import { Resource } from '../resource';
import { isLeft } from 'nova_ecs/either';
import { Serializer, SerializerPlugin, SerializerResource } from './serializer_plugin';
import { setDifference } from '../utils';
import { EventMap } from '../event_map';


export interface OptionalComponentDelta<Data, Delta> {
    componentType: t.Type<Data, unknown, unknown>;
    deltaType?: t.Type<Delta, unknown, unknown>;
    getDelta?: (a: Data, b: Data, patches: Patch[]) => Delta | undefined;
    applyDelta?: (componentData: Data, delta: Delta) => Data | void;
    /**
     * Optional plain-object snapshot function. When provided, `DeltaMaker`
     * keeps the component value as a plain un-proxied JS object (bypassing
     * Immer `Proxy` creation and traps on every read/write) and diffs against
     * the stored snapshot via `isSnapshotDirty` and `getDelta`.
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

enablePatches();
setAutoFreeze(false);

const IMMER_STATE = Symbol.for('immer-state');

/**
 * O(1) check for whether an Immer draft has been mutated, avoiding expensive
 * `current()` finalization on unmodified drafts every tick. Falls back to
 * `current(data) !== original(data)` whenever `modified_` is true or absent.
 */
export function isImmerDraftModified(data: unknown): boolean {
    if (!isDraft(data)) {
        return false;
    }
    const state = (data as Record<symbol, { modified_?: boolean }>)[IMMER_STATE];
    if (state !== undefined && state.modified_ === false) {
        return false;
    }
    return current(data) !== original(data);
}

interface DeltaCheckEntry {
    component: UnknownComponent;
    deltaFuncs: ComponentDelta<unknown, unknown>;
    trackedData: unknown;
    baseline: unknown;
    immerState: { modified_?: boolean } | undefined;
}

const DeltaComponent = new Component<{
    components: Map<UnknownComponent, unknown>,
    snapshots?: Map<UnknownComponent, unknown>,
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
            deltaType: componentDelta.deltaType ?? immerDeltaType,
            getDelta: componentDelta.getDelta ?? immerGetDelta,
            applyDelta: componentDelta.applyDelta ?? immerApplyDelta,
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
     * Starts tracking an entity's component changes. Draft mutations do not
     * reach EventMap, so isDirty also checks Immer's current draft snapshot.
     * This is still cheaper than finalizing every component every step.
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

        // Immer draft property mutations do not emit component-map events.
        // When tracking.dirty is false, deltaComponent.components already holds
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
                const immerState = !deltaFuncs.snapshotValue
                    && trackedData !== null
                    && typeof trackedData === 'object'
                    ? (trackedData as Record<symbol, { modified_?: boolean }>)[IMMER_STATE]
                    : undefined;
                checkList.push({
                    component,
                    deltaFuncs,
                    trackedData,
                    baseline: deltaFuncs.snapshotValue ? snapshots?.get(component) : undefined,
                    immerState,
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
            const deltaFuncs = entry.deltaFuncs;
            if (deltaFuncs.snapshotValue) {
                if (
                    entry.baseline === undefined
                    || (deltaFuncs.isSnapshotDirty
                        ? deltaFuncs.isSnapshotDirty(entry.baseline, data)
                        : !Object.is(entry.baseline, data))
                ) {
                    tracking.dirty = true;
                    return true;
                }
                continue;
            }
            const immerState = entry.immerState;
            if (immerState !== undefined) {
                if (immerState.modified_ === false) {
                    continue;
                }
                if (current(data) !== original(data)) {
                    tracking.dirty = true;
                    return true;
                }
            } else if (isImmerDraftModified(data)) {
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
    isComponentDirty(entity: Entity, component: UnknownComponent): boolean {
        const deltaFuncs = this.componentDeltas.get(component);
        if (!deltaFuncs) {
            return false;
        }
        this.track(entity);
        const data = entity.components.get(component);
        const deltaComponent = entity.components.get(DeltaComponent);
        if (!deltaComponent
            || !deltaComponent.components.has(component)
            || !Object.is(deltaComponent.components.get(component), data)) {
            return true;
        }
        if (deltaFuncs.snapshotValue) {
            const baseline = deltaComponent.snapshots?.get(component);
            if (baseline === undefined) {
                return true;
            }
            return deltaFuncs.isSnapshotDirty
                ? deltaFuncs.isSnapshotDirty(baseline, data)
                : !Object.is(baseline, data);
        }
        return isImmerDraftModified(data);
    }

    /**
     * Installs the representation used as the next tracking baseline.
     *
     * Immer can only draft objects and arrays. Primitive component values are
     * immutable, so their value itself is the baseline and replacement is
     * detected through EventMap.set plus Object.is. The finally block matters:
     * if createDraft throws for a custom immerable object, the entity still
     * receives the usable plain value instead of retaining a revoked draft.
     */
    private installTrackingValue(
        entity: Entity,
        component: UnknownComponent,
        value: unknown,
    ): unknown {
        let trackedValue = value;
        const deltaFuncs = this.componentDeltas.get(component);
        try {
            if (!deltaFuncs?.snapshotValue && isDraftable(value)) {
                trackedValue = createDraft(value as Objectish);
            }
        } finally {
            (entity.components as EventMap<UnknownComponent, unknown>)
                .set(component, trackedValue, true /* Silent */);
        }
        return trackedValue;
    }

    /**
     * Finishes a draft and immediately replaces its revoked proxy with a valid
     * tracking value. Callers may subsequently run codecs or custom delta
     * functions which throw without corrupting the entity.
     */
    private finishAndInstall(
        entity: Entity,
        component: UnknownComponent,
        data: Objectish,
        patchListener?: (patches: Patch[]) => void,
    ): unknown {
        let currentData: unknown;
        let finished = false;
        try {
            currentData = finishDraft(data, patchListener);
            finished = true;
            return currentData;
        } finally {
            if (finished) {
                this.installTrackingValue(entity, component, currentData);
            }
        }
    }

    clearDirty(entity: Entity) {
        const tracking = this.trackedEntities.get(entity);
        if (tracking) {
            tracking.dirty = false;
        }
    }

    /**
     * Removes the immer draftedness of an entity's components.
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

        for (const [component, data] of entity.components) {
            if (isDraft(data)) {
                // Finishing a draft replaces the value's representation, not
                // its meaning. A non-silent set here reports every registered
                // component as changed, which re-runs every Provide that
                // watches one of them. On the inbound replication path that
                // happens for each remote update and rebuilds derived state
                // (weapon counts, reload accumulators, physics) continuously,
                // discarding live local input.
                (entity.components as EventMap<UnknownComponent, unknown>)
                    .set(component, finishDraft(data), true /* Silent */);
            }
        }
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
     * call to `getDelta`. Uses Immer to track changes on components.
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
            deltaComponent = { components: new Map() };
            entity.components.set(DeltaComponent, deltaComponent);
        }
        const trackedComponents = deltaComponent.components;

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
                const { getDelta, deltaType, snapshotValue } = componentDeltaFuncs;

                if (snapshotValue) {
                    const plainData = isDraft(data) ? current(data) : data;
                    const snapshots = deltaComponent.snapshots ??= new Map();
                    const baseline = snapshots.has(component)
                        ? snapshots.get(component)
                        : plainData;
                    const delta = getDelta(baseline, plainData, []);
                    if (delta !== undefined) {
                        const encodedDelta = deltaType.encode(delta);
                        snapshots.set(component, snapshotValue(plainData));
                        (componentDeltas ??= new Map()).set(
                            component.name,
                            encodedDelta,
                        );
                    }
                } else if (isDraft(data)) {
                    if (!isImmerDraftModified(data)) {
                        continue;
                    }
                    const originalData = original(data);

                    let patches: Patch[] | undefined;
                    const currentData = this.finishAndInstall(
                        entity,
                        component,
                        data as Objectish,
                        forwardPatches => {
                            patches = forwardPatches;
                        },
                    );
                    if (!patches) {
                        throw new Error('Got no patches when calling delta');
                    }

                    const delta = getDelta(originalData, currentData, patches);
                    if (delta !== undefined) {
                        const encodedDelta = deltaType.encode(delta);
                        (componentDeltas ??= new Map()).set(
                            component.name,
                            encodedDelta,
                        );
                    }
                    trackedComponents.set(component, entity.components.get(component));
                } else if (isDraftable(data)) {
                    // A draftable value can be plain after an inbound state
                    // replacement. Re-establish its object tracking baseline.
                    const installed = this.installTrackingValue(entity, component, data);
                    trackedComponents.set(component, installed);
                }
            } else {
                // Use the full state for components we haven't seen before or which
                // have been replaced.
                const componentType = this.serializer.componentTypes.get(component);
                if (!componentType) {
                    throw new Error(`Expected to have component type for ${component.name}`);
                }
                const currentData = isDraft(data) ? current(data) : data;
                const encodedState = componentType.encode(currentData);
                (componentStates ??= new Map()).set(
                    component.name,
                    encodedState,
                );
                if (componentDeltaFuncs.snapshotValue) {
                    const snapshots = deltaComponent.snapshots ??= new Map();
                    snapshots.set(
                        component,
                        componentDeltaFuncs.snapshotValue(currentData),
                    );
                    const installed = this.installTrackingValue(entity, component, currentData);
                    trackedComponents.set(component, installed);
                } else if (isDraft(data)) {
                    this.finishAndInstall(
                        entity,
                        component,
                        data as Objectish,
                    );
                    trackedComponents.set(component, entity.components.get(component));
                } else {
                    const installed = this.installTrackingValue(entity, component, data);
                    trackedComponents.set(component, installed);
                }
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
                deltaComponent.snapshots?.delete(component);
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
            if (newData !== undefined) {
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
        // Capture pre-edit baselines for drafted components before getDelta
        // finishes those drafts. Otherwise `update()` applies remote patches on
        // top of the local edit and replaying `pending` applies non-idempotent
        // patches (such as array `add` from `push()`) a second time.
        let originals: Map<UnknownComponent, unknown> | undefined;
        let pending: EntityDelta | undefined;
        if (wasTracked && this.isDirty(entity)) {
            for (const [component, data] of entity.components) {
                if (isDraft(data)) {
                    (originals ??= new Map()).set(component, original(data));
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
            this.applyDelta(entity, pending);
            // applyDelta writes silently, and a component-state replay can
            // produce a plain value rather than an Immer draft. Mark the
            // entity explicitly so the preserved local edit is still sent.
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
                (localComponents ??= new Map()).set(
                    component,
                    isDraft(data) ? current(data) : data,
                );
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
}

const Patch = t.intersection([t.type({
    op: t.union([t.literal('replace'), t.literal('remove'), t.literal('add')]),
    path: t.array(t.union([t.string, t.number]))
}), t.partial({
    value: t.unknown,
})]);

export const immerDeltaType = t.array(Patch);

export function immerGetDelta<T>(_a: T, _b: T, patches: Patch[]) {
    if (patches.length > 0) {
        return patches;
    }
    return;
}

export function immerApplyDelta<T>(componentData: T, delta: Patch[]) {
    if (!delta || delta.length === 0) {
        return componentData;
    }
    try {
        return applyPatches(componentData as Objectish, delta) as T;
    } catch {
        // If a batch patch fails (e.g. due to a concurrent local merge or a
        // missing intermediate path), apply each valid patch individually so
        // one stale path never aborts delta application for the whole entity.
        let currentVal = componentData as Objectish;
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
        return currentVal as T;
    }
}

import {
    ArgsToData,
    ArgTypes,
    Emit,
    Entities,
    GetEntity,
    GetWorld,
    RunQuery,
    UUID,
} from "./arg_types";
import { DeleteEvent, StepEvent } from "./events";
import { Optional } from "./optional";
import { applyPatchesBestEffort, cloneValue, diffValues, isCloneableContainer, Patch } from "./patch";
import { Plugin } from "./plugin";
import { Resource } from "./resource";
import { BaseSystemArgs, System } from "./system";
import { DefaultMap } from "./utils";


export class AsyncSystemData {
    systems: DefaultMap<string /* system name */,
        DefaultMap<string /* entity uuid */, {
            patches: Patch[][],
            promise: Promise<void>,
            inFlightCount: number,
        }>> = new DefaultMap(
            () => new DefaultMap(() => {
                return {
                    patches: [],
                    promise: Promise.resolve(),
                    inFlightCount: 0,
                };
            })
        );
    pendingPatchUuids = new Map<string /* system name */, Set<string>>();
    private activePromises = new Set<Promise<void>>();

    trackPromise(promise: Promise<void>): void {
        this.activePromises.add(promise);
        // Attach a settlement listener so failed runs clean up and cannot
        // poison future `done` awaits or leak unhandled rejections.
        const cleanup = () => {
            this.activePromises.delete(promise);
        };
        promise.then(cleanup, cleanup);
    }

    get done(): Promise<void> {
        if (this.activePromises.size === 0) {
            return Promise.resolve();
        }
        return Promise.all([...this.activePromises]).then(() => undefined);
    }

    hasPendingPatches(systemName: string): boolean {
        const pending = this.pendingPatchUuids.get(systemName);
        return pending !== undefined && pending.size > 0;
    }
}

export const AsyncSystemResource = new Resource<AsyncSystemData>('AsyncSystemResource');

export interface AsyncSystemArgs<StepArgTypes extends readonly ArgTypes[]>
    extends BaseSystemArgs<StepArgTypes> {
    step: (...args: ArgsToData<StepArgTypes>) =>
        Promise<void | boolean>;
    exclusive?: boolean; // Run this system only once at a time (per entity)
    skipIfApplyingPatches?: boolean; // Don't run the system if there are patches to apply from previous runs. Just apply the patches.
    alwaysRunOnEvents?: boolean; // Always run the system on events other than the step event.
    canSkipStep?: (...args: ArgsToData<StepArgTypes>) => boolean;
}

const OptionalStepEvent = Optional(StepEvent);

function isNonIsolatableArgDescriptor(arg: ArgTypes): boolean {
    return arg === Entities
        || arg === GetWorld
        || arg === GetEntity
        || arg === RunQuery
        || arg === Emit
        || arg === UUID;
}

function applyAsyncPatchesSafely(stepArgs: unknown[], patches: readonly Patch[]): void {
    // Concurrent synchronous mutations may have shrunk an array or removed
    // an optional component while the async step was in flight. Apply each
    // patch at most once so stale paths skip cleanly without re-running
    // earlier non-idempotent patches (such as array pushes).
    applyPatchesBestEffort(stepArgs, patches);
}

export class AsyncSystem<StepArgTypes extends readonly ArgTypes[] = readonly ArgTypes[]>
    extends System<[typeof AsyncSystemResource, typeof UUID, typeof OptionalStepEvent, ...StepArgTypes]> {

    constructor(systemArgs: AsyncSystemArgs<StepArgTypes>) {
        const alwaysRunOnEvents = systemArgs.alwaysRunOnEvents ?? true;
        const skipIsolation = systemArgs.args.map(isNonIsolatableArgDescriptor);
        super({
            ...systemArgs,
            args: [AsyncSystemResource, UUID, OptionalStepEvent, ...systemArgs.args],
            step: (asyncSystemData, UUID, step, ...stepArgs) => {
                const system = asyncSystemData.systems.get(this.name);
                const entityStatus = system?.get(UUID);
                if (!entityStatus) {
                    throw new Error("Expected default map to provide entity status");
                }

                const canSkip = step || !alwaysRunOnEvents;
                if (systemArgs.exclusive && entityStatus.inFlightCount > 0 && canSkip) {
                    return;
                }

                // Drain queued patches before applying so a stale/failed patch
                // can never replay on every subsequent frame or wedge exclusive systems.
                const queued = entityStatus.patches;
                const hasPatches = queued.length > 0;
                const willSkip = systemArgs.skipIfApplyingPatches &&
                    hasPatches && canSkip;
                if (hasPatches) {
                    entityStatus.patches = [];
                    asyncSystemData.pendingPatchUuids.get(this.name)?.delete(UUID);
                    for (const patches of queued) {
                        applyAsyncPatchesSafely(stepArgs, patches);
                    }
                }

                if (willSkip || (canSkip && systemArgs.canSkipStep?.(...stepArgs))) {
                    return;
                }

                // Snapshot mutable container arguments before running the async
                // step so mutations performed asynchronously are isolated from
                // live world state and can be diffed back as forward patches on
                // the next synchronous step.
                const baseSnapshots = new Array<unknown>(stepArgs.length);
                const workingArgs = new Array<unknown>(stepArgs.length);
                const diffIndices: number[] = [];
                for (let i = 0; i < stepArgs.length; i++) {
                    const arg = stepArgs[i];
                    if (!skipIsolation[i] && isCloneableContainer(arg)) {
                        baseSnapshots[i] = cloneValue(arg);
                        workingArgs[i] = cloneValue(arg);
                        diffIndices.push(i);
                    } else {
                        baseSnapshots[i] = arg;
                        workingArgs[i] = arg;
                    }
                }

                let stepPromise: Promise<void | boolean>;
                entityStatus.inFlightCount++;
                try {
                    stepPromise = systemArgs.step(...(workingArgs as typeof stepArgs));
                } catch (e) {
                    entityStatus.inFlightCount = Math.max(0, entityStatus.inFlightCount - 1);
                    throw e;
                }

                const trackedPromise = stepPromise
                    .then(apply => {
                        if (diffIndices.length === 0) {
                            return;
                        }
                        const shouldApply = apply == null || Boolean(apply);
                        if (!shouldApply) {
                            return;
                        }
                        const patches: Patch[] = [];
                        for (let k = 0; k < diffIndices.length; k++) {
                            const i = diffIndices[k];
                            diffValues(baseSnapshots[i], workingArgs[i], [i], patches);
                        }

                        if (patches.length > 0
                            && system.has(UUID) && system.get(UUID) === entityStatus) {
                            entityStatus.patches.push(patches);
                            let pending = asyncSystemData.pendingPatchUuids.get(this.name);
                            if (!pending) {
                                pending = new Set<string>();
                                asyncSystemData.pendingPatchUuids.set(this.name, pending);
                            }
                            pending.add(UUID);
                        }
                    })
                    .finally(() => {
                        entityStatus.inFlightCount = Math.max(0, entityStatus.inFlightCount - 1);
                    });

                entityStatus.promise = trackedPromise;
                asyncSystemData.trackPromise(trackedPromise);
            }
        });
    }
}

const AsyncSystemCleanup = new System({
    name: 'AsyncSystemCleanup',
    events: [DeleteEvent],
    args: [UUID, AsyncSystemResource] as const,
    step(deleted, asyncSystemData) {
        for (const entities of asyncSystemData.systems.values()) {
            entities.delete(deleted);
        }
        for (const pending of asyncSystemData.pendingPatchUuids.values()) {
            pending.delete(deleted);
        }
    }
});

export const AsyncSystemPlugin: Plugin = {
    name: 'AsyncSystem',
    build: (world) => {
        world.resources.set(AsyncSystemResource, new AsyncSystemData());
        world.addSystem(AsyncSystemCleanup);
    }
};

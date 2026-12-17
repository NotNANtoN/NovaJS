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
            running?: boolean, // Only meaningful on exclusive systems
        }>> = new DefaultMap(
            () => new DefaultMap(() => {
                return {
                    patches: [],
                    promise: Promise.resolve(),
                }
            })
        );
    pendingPatchUuids = new Map<string /* system name */, Set<string>>();
    done: Promise<void> = Promise.resolve();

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
    /**
     * When false, pass step arguments directly without cloning/diffing.
     * Used by read-only providers such as `ProvideAsync` that mutate live
     * entity components directly after awaiting. Defaults to true.
     */
    isolateArgs?: boolean;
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
        const isolateArgs = systemArgs.isolateArgs ?? true;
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
                if (systemArgs.exclusive && entityStatus.running && canSkip) {
                    return;
                }
                entityStatus.running = true; // Only for exclusive systems.

                // Drain queued patches before applying so a stale/failed patch
                // can never replay on every subsequent frame or wedge exclusive systems.
                const queued = entityStatus.patches;
                const hasPatches = queued.length > 0;
                const willSkip = systemArgs.skipIfApplyingPatches &&
                    hasPatches && canSkip;
                if (hasPatches) {
                    entityStatus.patches = [];
                    asyncSystemData.pendingPatchUuids.get(this.name)?.delete(UUID);
                    try {
                        for (const patches of queued) {
                            applyAsyncPatchesSafely(stepArgs, patches);
                        }
                    } catch (e) {
                        entityStatus.running = false;
                        throw e;
                    }
                }

                let baseSnapshots: unknown[] | undefined;
                let workingArgs: unknown[];
                let diffIndices: number[] | undefined;
                let stepPromise: Promise<void | boolean>;
                try {
                    if (willSkip || (canSkip && systemArgs.canSkipStep?.(...stepArgs))) {
                        entityStatus.running = false;
                        return;
                    }

                    if (!isolateArgs) {
                        workingArgs = stepArgs;
                    } else {
                        // Snapshot mutable container arguments before running the async
                        // step so mutations performed asynchronously are isolated from
                        // live world state and can be diffed back as forward patches on
                        // the next synchronous step.
                        baseSnapshots = new Array<unknown>(stepArgs.length);
                        workingArgs = new Array<unknown>(stepArgs.length);
                        diffIndices = [];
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
                    }

                    stepPromise = systemArgs.step(...(workingArgs as typeof stepArgs));
                } catch (e) {
                    entityStatus.running = false;
                    throw e;
                }

                entityStatus.promise = stepPromise
                    .then(apply => {
                        if (!diffIndices || diffIndices.length === 0 || !baseSnapshots) {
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
                        entityStatus.running = false;
                    });

                asyncSystemData.done = Promise.all([
                    asyncSystemData.done,
                    entityStatus.promise
                ]).then(() => {/* Ignore non-errors */ });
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

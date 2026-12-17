import { ArgsToData, ArgTypes, GetEntity, GetWorld, UUID } from "./arg_types";
import { AsyncSystem, AsyncSystemResource } from "./async_system";
import { Component } from "./component";
import { DeleteEvent, StepEvent } from "./events";
import { Optional } from "./optional";
import { ChangeEvents, ProvidePlugin, Without } from "./provide";
import { Resource } from "./resource";
import { System, SystemArgs } from "./system";
import { Plugin } from "./plugin";

type AsyncProviderData =
    Map<string /* provider system name */,
        Map<string /* entity uuid */,
            symbol | undefined /* running */>>;

export const AsyncProviderResource =
    new Resource<AsyncProviderData>('AsyncProviderResource');

export type ProvideAsyncArgs<Data, Args extends readonly ArgTypes[]> =
    Without<SystemArgs<Args>, 'step' | 'events'> & {
        provided: Component<Data>,
        factory: (...args: ArgsToData<Args>) => Data | Promise<Data>,
        update?: Iterable<Component<any>>,
        onError?: (err: Error) => void,
        dispose?: (data: Data) => void,
    };

const RETRY_NEXT_STEP = Symbol('provide-async-retry-next-step');

export function ProvideAsync<Data, Args extends readonly ArgTypes[]>({ name, provided, update, factory, args, before, after, onError, dispose }: ProvideAsyncArgs<Data, Args>) {
    const updateEvents = [...update ?? []].map(component => ChangeEvents.get(component));

    const system = new AsyncSystem({
        name,
        events: [StepEvent, ...updateEvents],
        before, after,
        args: [Optional(provided), GetWorld, UUID,
            GetEntity, Optional(StepEvent), ...args] as const,
        skipIfApplyingPatches: true,
        exclusive: true,
        canSkipStep(providedValue, world, uuid, _entity, step, ..._args) {
            if (!step) {
                return false;
            }
            if (providedValue !== undefined) {
                return true;
            }
            const asyncProviderData = world.resources.get(AsyncProviderResource);
            const providerEntries = asyncProviderData?.get(name);
            const state = providerEntries?.get(uuid);
            if (state === RETRY_NEXT_STEP) {
                providerEntries?.delete(uuid);
                return true;
            }
            return Boolean(state);
        },
        async step(providedValue, world, uuid, entity, step, ...args) {
            const originalProvidedValue = entity.components.get(provided);

            const liveProviderData = world.resources.get(AsyncProviderResource);
            if (!liveProviderData) {
                return;
            }
            const running = liveProviderData.get(name)?.get(uuid);
            if ((running || providedValue !== undefined) && step) {
                return;
            }

            const runningSymbol = Symbol(); // Unique to this run

            if (!liveProviderData.has(name)) {
                liveProviderData.set(name, new Map());
            }
            const providerEntries = liveProviderData.get(name)!;
            providerEntries.set(uuid, runningSymbol);
            try {
                providedValue = await factory(...args);

                // The entity may have been deleted while the factory was
                // waiting for network or asset data. Do not retain the
                // completed graphic (or any other owned async resource).
                if (world.entities.get(uuid) !== entity) {
                    dispose?.(providedValue);
                    return;
                }

                // If this instance of the provider is the most recent run,
                // then apply the provided data.
                if (providerEntries.get(uuid) === runningSymbol) {

                    // If the provided value is changed while the provider is running,
                    // don't set the value.
                    // TODO: Is this desirable?
                    if (entity.components.get(provided) !== originalProvidedValue) {
                        dispose?.(providedValue);
                        return;
                    }
                    entity.components.set(provided, providedValue);
                } else {
                    dispose?.(providedValue);
                }
            } catch (e) {
                if (providerEntries.get(uuid) === runningSymbol) {
                    providerEntries.set(uuid, RETRY_NEXT_STEP);
                }
                (onError ?? console.warn)(e);
            } finally {
                if (providerEntries.get(uuid) === runningSymbol) {
                    providerEntries.delete(uuid);
                }
            }
        }
    });
    system.query.stepExcludeComponent = provided;
    system.query.stepHasPendingWork = (resources) =>
        resources.get(AsyncSystemResource)?.hasPendingPatches(system.name) ?? false;
    return system;
}

const AsyncProviderCleanup = new System({
    name: 'AsyncProviderCleanup',
    events: [DeleteEvent],
    args: [UUID, AsyncProviderResource] as const,
    step(deleted, asyncProviderData) {
        for (const entities of asyncProviderData.values()) {
            entities.delete(deleted);
        }
    }
});

export const ProvideAsyncPlugin: Plugin = {
    name: 'ProvideAsyncPlugin',
    build: (world) => {
        world.addPlugin(ProvidePlugin); // for component change events.
        world.resources.set(AsyncProviderResource, new Map());
        world.addSystem(AsyncProviderCleanup);
    }
};

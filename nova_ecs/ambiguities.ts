import { ArgModifier, UnknownArgModifier } from "./arg_modifier";
import {
    ArgTypes,
    Emit,
    EmitNow,
    Entities,
    GetArg,
    GetEntity,
    GetWorld,
    RunQuery,
} from "./arg_types";
import { Component } from "./component";
import { Query } from "./query";
import { Resource } from "./resource";
import { Sortable, System } from "./system";
import { SingletonComponent, World } from "./world";

/**
 * Ambiguity & ordering analysis for `nova_ecs` (adapted from Bevy's
 * ambiguity detection and upstream NovaJS's `ambiguities.ts`).
 *
 * Inspects a `World`'s registered `System`s and `Marker`s to find:
 * 1. Dependency cycles in declared `before` / `after` / `during` / `Phase` edges.
 * 2. Pairs of systems that share at least one triggering event, have no
 *    transitive declared ordering path between them, and reach overlapping
 *    component or resource state (where at least one side is not declared
 *    read-only).
 *
 * Notes specific to this repository's `nova_ecs`:
 * - `SingletonComponent` has data type `undefined` and is a pure tag required
 *   on every singleton `StepEvent` system; it carries no mutable payload, so it
 *   is excluded from conflict checks.
 * - `Optional(x)` and `FirstAvailable([...])` expose exact reached sets via
 *   `ArgModifier.optionalValue` / `modifierComponents` / `modifierResources`,
 *   so they do not degrade to `everything = true` from their internal `GetArg`.
 * - `GetEntity` reaches all components on the entity (`allComponents = true`),
 *   and `Entities` / `RunQuery` / `GetWorld` / raw `GetArg` reach arbitrary
 *   world state (`everything = true`). None of these can be marked read-only.
 * - `Emit` mutates the FIFO event queue, and `EmitNow` synchronously invokes
 *   `world.runEvent` on arbitrary handlers/entities, so `Emit` is never
 *   treated as read-only and `EmitNow` is treated as `everything = true`.
 */

export interface AccessSet {
    readonly components: ReadonlySet<Component<any>>;
    readonly resources: ReadonlySet<Resource<any>>;
    /** `GetEntity`: every component on the entity. */
    readonly allComponents: boolean;
    /** `Entities` / `RunQuery` / `GetWorld` / raw `GetArg`: anything in the world. */
    readonly everything: boolean;
    /**
     * Components reached exclusively through read-only declarations.
     * Read/read sharing on a component is not reported as an ambiguity.
     */
    readonly readComponents: ReadonlySet<Component<any>>;
    /**
     * Resources reached exclusively through read-only declarations.
     * Read/read sharing on a resource is not reported as an ambiguity.
     */
    readonly readResources: ReadonlySet<Resource<any>>;
}

/** Optional per-arg read-only annotations supplied to the analyzer. */
export interface AccessOptions {
    readonly readOnlyComponents?: ReadonlySet<Component<any>>;
    readonly readOnlyResources?: ReadonlySet<Resource<any>>;
}

export interface FindAmbiguitiesOptions {
    /**
     * Optional per-system read-only declarations. Any component or resource
     * listed for a system (and not also treated as unconditionally writable
     * like `Emit`/`EmitNow` or world-reaching args) is treated as a pure read.
     */
    readonly readOnly?: ReadonlyMap<System | string, AccessOptions>;
}

export interface Ambiguity {
    /** `a.name < b.name` in code-unit order. */
    readonly a: System;
    readonly b: System;
    /** Shared triggering event names, sorted. */
    readonly events: readonly string[];
    /**
     * Overlapping state, sorted: `component:X`, `resource:Y`, `entity`
     * (both take `GetEntity`), or `*` (at least one reaches everything).
     */
    readonly shared: readonly string[];
}

/** Everything `args` (and any nested queries/modifiers) reach. */
export function accessSetOf(
    args: readonly ArgTypes[],
    options?: AccessOptions,
): AccessSet {
    const components = new Set<Component<any>>();
    const resources = new Set<Resource<any>>();
    const readComponents = new Set<Component<any>>();
    const readResources = new Set<Resource<any>>();
    const declaredReadComponents = options?.readOnlyComponents;
    const declaredReadResources = options?.readOnlyResources;

    let allComponents = false;
    let everything = false;

    const recordComponent = (component: Component<any>) => {
        if (component === SingletonComponent) {
            return;
        }
        components.add(component);
        if (declaredReadComponents?.has(component)) {
            readComponents.add(component);
        }
    };

    const recordResource = (resource: Resource<any>) => {
        resources.add(resource);
        if (
            resource === Entities
            || resource === RunQuery
            || resource === GetWorld
            || resource === EmitNow
        ) {
            everything = true;
            return;
        }
        if (resource === Emit) {
            return;
        }
        if (declaredReadResources?.has(resource)) {
            readResources.add(resource);
        }
    };

    const visit = (arg: ArgTypes) => {
        if (arg instanceof Resource) {
            recordResource(arg);
        } else if (arg instanceof Component) {
            recordComponent(arg);
        } else if (arg instanceof Query) {
            for (const nested of arg.args) {
                visit(nested);
            }
        } else if (arg instanceof ArgModifier) {
            const modifier = arg as UnknownArgModifier;
            if (modifier.optionalValue !== undefined) {
                visit(modifier.optionalValue);
            } else {
                // Always recurse into query.args so modifiers that compose
                // Optional(GetEntity) / Optional(Entities) (e.g. FirstAvailable)
                // cannot mask world- or entity-wide reach behind merged sets.
                for (const nested of modifier.query.args) {
                    visit(nested);
                }
            }
        } else if (arg === GetEntity) {
            allComponents = true;
        } else if (arg === GetArg) {
            everything = true;
        }
        // Components (name map), UUID, and EcsEvent reach no mutable state.
    };

    for (const arg of args) {
        visit(arg);
    }

    return {
        components,
        resources,
        allComponents,
        everything,
        readComponents,
        readResources,
    };
}

function touchesAnything(access: AccessSet): boolean {
    return access.everything
        || access.allComponents
        || access.components.size > 0
        || access.resources.size > 0;
}

/**
 * The overlapping state two access sets both reach, sorted.
 * Read/read sharing on named components or resources is ignored.
 */
export function sharedAccess(a: AccessSet, b: AccessSet): string[] {
    if (
        (a.everything && touchesAnything(b))
        || (b.everything && touchesAnything(a))
    ) {
        return ['*'];
    }

    const shared: string[] = [];
    if (a.allComponents && b.allComponents) {
        shared.push('entity');
    } else if (a.allComponents || b.allComponents) {
        const named = a.allComponents ? b.components : a.components;
        for (const component of named) {
            shared.push(`component:${component.name}`);
        }
    } else {
        for (const component of a.components) {
            if (
                b.components.has(component)
                && !(a.readComponents.has(component) && b.readComponents.has(component))
            ) {
                shared.push(`component:${component.name}`);
            }
        }
    }

    for (const resource of a.resources) {
        if (
            b.resources.has(resource)
            && !(a.readResources.has(resource) && b.readResources.has(resource))
        ) {
            shared.push(`resource:${resource.name}`);
        }
    }

    return shared.sort();
}

/**
 * Direct execution-order graph over `sortables`:
 * - `outgoing`: `u -> v` means `u` is constrained to run before `v`.
 * - `incoming`: `v -> u` means `u` is constrained to run before `v`.
 * Only edges whose endpoints are both in `sortables` are included.
 */
export function buildOrderGraph(sortables: readonly Sortable[]): {
    outgoing: Map<Sortable, Set<Sortable>>;
    incoming: Map<Sortable, Set<Sortable>>;
} {
    const present = new Set(sortables);
    const outgoing = new Map<Sortable, Set<Sortable>>(
        sortables.map(s => [s, new Set<Sortable>()]),
    );
    const incoming = new Map<Sortable, Set<Sortable>>(
        sortables.map(s => [s, new Set<Sortable>()]),
    );

    for (const sortable of sortables) {
        for (const before of sortable.before) {
            if (present.has(before)) {
                outgoing.get(sortable)!.add(before);
                incoming.get(before)!.add(sortable);
            }
        }
        for (const after of sortable.after) {
            if (present.has(after)) {
                outgoing.get(after)!.add(sortable);
                incoming.get(sortable)!.add(after);
            }
        }
    }

    return { outgoing, incoming };
}

function transitiveClosure(
    adjacency: ReadonlyMap<Sortable, ReadonlySet<Sortable>>,
): Map<Sortable, Set<Sortable>> {
    const closure = new Map<Sortable, Set<Sortable>>();
    for (const start of adjacency.keys()) {
        const seen = new Set<Sortable>();
        const stack = [start];
        while (stack.length > 0) {
            const current = stack.pop()!;
            for (const next of adjacency.get(current)!) {
                if (!seen.has(next)) {
                    seen.add(next);
                    stack.push(next);
                }
            }
        }
        closure.set(start, seen);
    }
    return closure;
}

/**
 * For every sortable, the set of sortables it is constrained to run before
 * (transitively, through markers, phases, and other systems).
 */
export function successors(
    sortables: readonly Sortable[],
): Map<Sortable, Set<Sortable>> {
    return transitiveClosure(buildOrderGraph(sortables).outgoing);
}

/**
 * For every sortable, the set of sortables constrained to run before it
 * (transitively, through markers, phases, and other systems).
 */
export function predecessors(
    sortables: readonly Sortable[],
): Map<Sortable, Set<Sortable>> {
    return transitiveClosure(buildOrderGraph(sortables).incoming);
}

/**
 * Detects directed cycles among `sortables` using 3-color DFS.
 * Finds back-edge cycles (guaranteed to return at least one cycle whenever
 * the graph is cyclic, though not necessarily every elementary cycle).
 * Returns each discovered cycle as a closed list `[a, b, ..., a]`,
 * deduplicated by object identity and canonical rotation.
 */
export function findOrderCycles(sortables: readonly Sortable[]): Sortable[][] {
    const uniqueSortables = [...new Set(sortables)];
    const { outgoing } = buildOrderGraph(uniqueSortables);
    const ids = new Map<Sortable, number>();
    uniqueSortables.forEach((sortable, index) => ids.set(sortable, index));
    // 0 = unvisited, 1 = visiting (on stack), 2 = done
    const state = new Map<Sortable, number>();
    const stack: Sortable[] = [];
    const cycles: Sortable[][] = [];
    const seenKeys = new Set<string>();

    const canonicalCycleKey = (loop: readonly Sortable[]): string => {
        const loopIds = loop.map(s => ids.get(s)!);
        let minPos = 0;
        for (let i = 1; i < loopIds.length; i++) {
            if (loopIds[i]! < loopIds[minPos]!) {
                minPos = i;
            }
        }
        const rotated = [
            ...loopIds.slice(minPos),
            ...loopIds.slice(0, minPos),
        ];
        return rotated.join('->');
    };

    const dfs = (node: Sortable) => {
        state.set(node, 1);
        stack.push(node);
        for (const next of outgoing.get(node)!) {
            const nextState = state.get(next) ?? 0;
            if (nextState === 1) {
                const startIndex = stack.indexOf(next);
                if (startIndex >= 0) {
                    const loop = stack.slice(startIndex);
                    const key = canonicalCycleKey(loop);
                    if (!seenKeys.has(key)) {
                        seenKeys.add(key);
                        cycles.push([...loop, next]);
                    }
                }
            } else if (nextState === 0) {
                dfs(next);
            }
        }
        stack.pop();
        state.set(node, 2);
    };

    for (const node of uniqueSortables) {
        if ((state.get(node) ?? 0) === 0) {
            dfs(node);
        }
    }

    return cycles;
}

function sharedEvents(a: System, b: System): string[] {
    const out: string[] = [];
    for (const event of a.events) {
        if (b.events.has(event)) {
            out.push(event.name ?? '<unnamed>');
        }
    }
    return out.sort();
}

function byName(a: Ambiguity, b: Ambiguity): number {
    return a.a.name < b.a.name ? -1 : a.a.name > b.a.name ? 1
        : a.b.name < b.b.name ? -1 : a.b.name > b.b.name ? 1 : 0;
}

/**
 * Finds all unordered conflicting system pairs among `sortables`.
 */
export function findAmbiguities(
    sortables: readonly Sortable[],
    options?: FindAmbiguitiesOptions,
): Ambiguity[] {
    const uniqueSortables = [...new Set(sortables)];
    const systems = uniqueSortables.filter((s): s is System => s instanceof System);
    const reach = successors(uniqueSortables);
    const access = new Map(
        systems.map(s => {
            const sysOptions = options?.readOnly?.get(s) ?? options?.readOnly?.get(s.name);
            return [s, accessSetOf(s.args, sysOptions)] as const;
        }),
    );

    const ambiguities: Ambiguity[] = [];
    for (let i = 0; i < systems.length; i++) {
        for (let j = i + 1; j < systems.length; j++) {
            const first = systems[i]!;
            const second = systems[j]!;
            const events = sharedEvents(first, second);
            if (events.length === 0) {
                continue;
            }
            if (reach.get(first)!.has(second) || reach.get(second)!.has(first)) {
                continue;
            }
            const shared = sharedAccess(access.get(first)!, access.get(second)!);
            if (shared.length === 0) {
                continue;
            }
            const [a, b] = first.name < second.name
                ? [first, second]
                : [second, first];
            ambiguities.push({ a, b, events, shared });
        }
    }

    return ambiguities.sort(byName);
}

/** `findAmbiguities` over all systems and markers registered in `world`. */
export function reportAmbiguities(
    world: World,
    options?: FindAmbiguitiesOptions,
): Ambiguity[] {
    return findAmbiguities(world.registeredSortables, options);
}

/** One line per pair: `A <-> B [events]: shared...`, plus a count. */
export function formatAmbiguities(ambiguities: readonly Ambiguity[]): string {
    const lines = ambiguities.map(
        ({ a, b, events, shared }) =>
            `${a.name} <-> ${b.name} [${events.join(', ')}]: ${shared.join(', ')}`,
    );
    lines.push(`${ambiguities.length} ambiguous pair(s)`);
    return lines.join('\n');
}

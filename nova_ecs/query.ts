import { ArgModifier, UnknownArgModifier } from "./arg_modifier";
import { ArgTypes, Components, GetArg } from "./arg_types";
import { BinSet, BinSetC } from "./bin_set";
import { Component, UnknownComponent } from "./component";
import { Entity } from "./entity";
import { EcsEvent } from "./events";
import { Resource, UnknownResource } from "./resource";
import { ReadonlyResourceMap } from "./resource_map";

const querySymbol = Symbol('Query');

/**
 * A query provides a way of iterating over all the Entities that have
 * a given set of components. It also allows access to other kinds of data such
 * as Resources.
 * 
 * nova_ecs provides several convenience resources by default:
 * - Entities: A map of all the entities in the world.
 * - Emit: A function that emits an event to the world.
 * - EmitNow: A function that emits an event to the world to be immediately run.
 * - RunQuery: A function to run a query in the world.
 * - GetWorld: The world itself.
 *
 * There are also other values, which are not resources, that queries can get:
 * - GetEntity: The current entity.
 * - Components: A map of the entity's components.
 * - UUID: The entity's uuid.
 * - GetArg: A function that gets a given arg type from the current entity.
 * - Any EcsEvent: Queries are also used for getting the value of an event. If a
 *                 system responds to an event, then putting that event in the 
 *                 query will cause it to return that event's value
 *                 (if present). See `events.ts` for details and a list of
 *                 events available by default.
 *
 * Sometimes, it's necessary to express a more complicated requirement than
 * "entities with these components". ArgModifiers can help with this, but they
 * can have a small performance penalty. It's still unclear whether this
 * approach is a good solution, though. See `arg_modifier.ts` for details.
 * - Optional(arg): Makes an arg type in a query optional.
 * - FirstAvailable(arg, ...): Returns the first available arg.
 * - Without(arg): Prevents the query from returning values if `arg` resolves 
 *                 to a value. `arg` is usually a component in this case.
 *
 * Sometimes, it's necessary to run a system only once per step. A common
 * pattern here is to make the system depend on the `SingletonComponent` and
 * store any shared data it modifies in Resources. The world always has a single
 * entity with this component, so the system will run once on that entity. Other
 * systems that run on different entities can access the results of the first
 * system by checking the Resources it modified.
 *
 * Queries can also be nested, and a nested query will run on _all_ the entities
 * in the world. This provides a way to compare entities against each other. For
 * an example of this, see the CollisionSystem in NovaJS.
 *
 * For a full list of what a query can resolve, take a look at the `getArg`
 * function in `world.ts`, the default resources set in the `World`'s
 * constructor, and the default events in `events.ts`.
 * 
 * https://github.com/mattsoulanille/NovaJS/blob/jsdocs/nova/src/nova_plugin/collisions_plugin.ts#L261-L264
 */
export class Query<QueryArgs extends readonly ArgTypes[]
    = readonly ArgTypes[]> {

    // Prevent query from being a subtype of EcsEvent
    private readonly _querySymbol = querySymbol;
    readonly components: ReadonlySet<UnknownComponent>;
    readonly allComponents: ReadonlySet<UnknownComponent> | null;
    readonly resources: ReadonlySet<UnknownResource>;
    readonly allResources: ReadonlySet<UnknownResource> | null;
    readonly hasEventArg: boolean;
    readonly queries: Query[];
    readonly hasModifierQueries: boolean;
    readonly componentsBinSet: BinSet<UnknownComponent>;
    /**
     * Optional component whose non-undefined presence excludes an entity from
     * cached StepEvent results (used by Provide / ProvideAsync so already-
     * populated entities incur zero per-frame ECS cost while update events
     * still run normally).
     */
    stepExcludeComponent?: Component<any>;
    /**
     * Optional O(1) predicate indicating pending deferred work (e.g. AsyncSystem
     * patches) that must bypass `stepExcludeComponent` until flushed.
     */
    stepHasPendingWork?: (resources: ReadonlyResourceMap) => boolean;

    constructor(readonly args: QueryArgs, readonly name?: string) {
        const modifiers = args.filter(arg => arg instanceof ArgModifier) as UnknownArgModifier[];
        const modifierComponents = modifiers
            .map(modifier => modifier.query.components)
            .reduce((a, b) => new Set([...a, ...b]), new Set());

        const modifierResources = modifiers
            .map(modifier => modifier.query.resources)
            .reduce((a, b) => new Set([...a, ...b]), new Set());


        this.components = new Set([...(this.args.filter(
            a => (a instanceof Component)
                && !(a instanceof Resource)) as UnknownComponent[]),
        ...modifierComponents]);

        let allComponents: Set<UnknownComponent> | null = new Set(this.components);
        for (const arg of this.args) {
            if (arg === Components || arg === GetArg) {
                allComponents = null;
                break;
            }
            if (arg instanceof ArgModifier) {
                const modComps = arg.modifierComponents !== undefined
                    ? arg.modifierComponents
                    : arg.query.allComponents;
                if (modComps === null) {
                    allComponents = null;
                    break;
                }
                for (const c of modComps) {
                    allComponents.add(c);
                }
                for (const c of arg.query.components) {
                    allComponents.add(c);
                }
            }
        }
        this.allComponents = allComponents;

        this.resources = new Set([...(this.args.filter(
            a => (a instanceof Resource)) as UnknownResource[]),
        ...modifierResources]);

        let allResources: Set<UnknownResource> | null = new Set(this.resources);
        let hasEventArg = false;
        for (const arg of this.args) {
            if (arg instanceof EcsEvent || arg === GetArg) {
                hasEventArg = true;
            } else if (arg instanceof ArgModifier) {
                if (arg.optionalValue instanceof EcsEvent || arg.optionalValue === GetArg) {
                    hasEventArg = true;
                } else if (arg.optionalValue === undefined && arg.query.hasEventArg) {
                    hasEventArg = true;
                }
            }
            if (allResources !== null) {
                if (arg === GetArg) {
                    allResources = null;
                } else if (arg instanceof ArgModifier) {
                    const modRes = arg.modifierResources !== undefined
                        ? arg.modifierResources
                        : arg.query.allResources;
                    if (modRes === null) {
                        allResources = null;
                    } else {
                        for (const r of modRes) {
                            allResources.add(r);
                        }
                        for (const r of arg.query.resources) {
                            allResources.add(r);
                        }
                    }
                }
            }
        }
        this.allResources = allResources;
        this.hasEventArg = hasEventArg;

        const nestedQueries = new Set<Query>();
        let hasModifierQueries = false;
        const collectArgQueries = (arg: ArgTypes, inModifier: boolean) => {
            if (arg instanceof Query) {
                nestedQueries.add(arg);
                if (inModifier) {
                    hasModifierQueries = true;
                }
            } else if (arg instanceof ArgModifier) {
                const modifier = arg as UnknownArgModifier;
                if (modifier.optionalValue !== undefined) {
                    collectArgQueries(modifier.optionalValue, true);
                } else {
                    for (const subArg of modifier.query.args) {
                        collectArgQueries(subArg, true);
                    }
                }
            }
        };
        for (const arg of this.args) {
            collectArgQueries(arg, false);
        }
        this.queries = [...nestedQueries];
        this.hasModifierQueries = hasModifierQueries;

        this.componentsBinSet = BinSetC.of(this.components);
    }

    supportsEntity(entity: Entity) {
        return this.componentsBinSet.isSubsetOf(entity.componentsBinSet);
    }

    toString() {
        return `Query(${this.name ?? 'unnamed'})`;
    }
}

import { BinSet, BinSetC } from "./bin_set";
import { Component, UnknownComponent } from "./component";
import { ComponentMap } from "./component_map";
import { EventMap } from "./event_map";

export type ComponentTypes = Set<UnknownComponent>;

export interface EntityWorldHook {
    _onEntityComponentSet(entity: Entity, component: UnknownComponent, isNew: boolean, silent: boolean): void;
    _onEntityComponentDelete(entity: Entity, component: UnknownComponent): void;
}

class EntityComponentMap extends EventMap<UnknownComponent, unknown> {
    worldOwner?: EntityWorldHook;

    constructor(
        private readonly ownerEntity: Entity,
        entries?: Iterable<readonly [UnknownComponent, unknown]>,
    ) {
        super(entries ?? []);
    }

    protected override onStorageSet(
        component: UnknownComponent,
        _value: unknown,
        isNew: boolean,
    ): void {
        if (isNew && this.ownerEntity) {
            this.ownerEntity.componentsBinSet.add(component);
        }
    }

    protected override onStorageDelete(component: UnknownComponent): void {
        if (this.ownerEntity) {
            this.ownerEntity.componentsBinSet.delete(component);
        }
    }

    protected override onAfterSet(
        component: UnknownComponent,
        _value: unknown,
        isNew: boolean,
        silent: boolean,
    ): void {
        if (this.worldOwner) {
            this.worldOwner._onEntityComponentSet(this.ownerEntity, component, isNew, silent);
        }
    }

    protected override onAfterDelete(component: UnknownComponent): void {
        if (this.worldOwner) {
            this.worldOwner._onEntityComponentDelete(this.ownerEntity, component);
        }
    }

    protected override onBeforeClear(): void {
        if (!this.ownerEntity) return;
        for (const comp of this.keys()) {
            this.ownerEntity.componentsBinSet.delete(comp);
            if (this.worldOwner) {
                this.worldOwner._onEntityComponentDelete(this.ownerEntity, comp);
            }
        }
    }
}

/**
 * An `Entity` has a unique `uuid` and a map of `Components`. A `System` runs on
 * the `Entity` if the entity has every component that the system requires.
 */
export class Entity {
    readonly components: ComponentMap;
    readonly componentsBinSet: BinSet<UnknownComponent>;
    private readonly componentMap: EntityComponentMap;

    /**
     * Construct a new Entity. A common pattern is to use the chaining api
     * ```
     * const entity = new Entity().addComponent(...);
     * ```
     * However, you can also add components to the components map directly.
     * ```
     * entity.components.set(...);
     * ```
     * Note that although uuid is readonly in this class, it will be reassigned
     * when the entity is added to a world.
     */
    constructor(public name?: string, components?: ComponentMap,
                public readonly uuid: string = '') {
        this.componentsBinSet = new BinSet(BinSetC);
        const map = new EntityComponentMap(this, components);
        if (components) {
            for (const comp of map.keys()) {
                this.componentsBinSet.add(comp);
            }
        }
        this.componentMap = map;
        this.components = map as unknown as ComponentMap;
    }

    /** @internal Attach fast zero-closure world hook (returns false if another world already owns it). */
    _attachWorldOwner(owner: EntityWorldHook): boolean {
        if (this.componentMap.worldOwner === undefined || this.componentMap.worldOwner === owner) {
            this.componentMap.worldOwner = owner;
            return true;
        }
        return false;
    }

    /** @internal Detach fast world hook. */
    _detachWorldOwner(owner: EntityWorldHook): void {
        if (this.componentMap.worldOwner === owner) {
            this.componentMap.worldOwner = undefined;
        }
    }

    /**
     * Set a component to a given value. Can be chained.
     */
    addComponent<Data>(component: Component<Data>, data: Data): this {
        this.components.set(component as UnknownComponent, data);
        return this;
    }

    /**
     * Remove a component. Can be chained.
     */
    removeComponent(component: Component<any>): this {
        this.components.delete(component);
        return this;
    }

    /**
     * Set the entity's name. This is used for debugging.
     */
    setName(name: string): this {
        this.name = name;
        return this;
    }

    /**
     * Get a map of components keyed by their name instead of by references to
     * `Component`s. For debugging only and not performant.
     */
    get componentsByName() {
        return new Map([...this.components].map(([component, value]) =>
            [component.name, value] as const));
    }
}

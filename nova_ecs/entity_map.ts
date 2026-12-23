import { UnknownComponent } from "./component";
import { Entity, EntityWorldHook } from "./entity";
import { EventMap, EventMapEvents, SyncSubject } from "./event_map";


export interface EntityMap extends Map<string, Entity> { }

export type EntityMapEvents = EventMapEvents<string, Entity> & {
    addComponent: SyncSubject<[string, Entity, UnknownComponent]>;
    deleteComponent: SyncSubject<[string, Entity, UnknownComponent]>;
    changeComponent: SyncSubject<[string, Entity, UnknownComponent]>;
    // Always emits on a changed component, even if changed silently.
    // e.g. delta component sets silently to avoid triggering providers.
    changeComponentAlways: SyncSubject<[string, Entity, UnknownComponent]>;
};

export class EntityMapWithEvents extends EventMap<string, Entity> implements EntityMap, EntityWorldHook {
    private readonly _entityEvents: EntityMapEvents;

    private fallbackUnsubscribe?: Map<string, { unsubscribe: () => void }>;

    constructor() {
        super();
        const base = super.events;
        this._entityEvents = Object.assign(base, {
            addComponent: new SyncSubject<[string, Entity, UnknownComponent]>(),
            deleteComponent: new SyncSubject<[string, Entity, UnknownComponent]>(),
            changeComponent: new SyncSubject<[string, Entity, UnknownComponent]>(),
            changeComponentAlways: new SyncSubject<[string, Entity, UnknownComponent]>(),
        });
    }

    override get events(): EntityMapEvents {
        return this._entityEvents;
    }

    _onEntityComponentSet(entity: Entity, component: UnknownComponent, isNew: boolean, silent: boolean): void {
        const ev = this._entityEvents;
        const emitAlways = ev.changeComponentAlways.hasSubscribers;
        const emitChange = !silent && ev.changeComponent.hasSubscribers;
        const emitAdd = !silent && isNew && ev.addComponent.hasSubscribers;
        if (emitAlways || emitChange || emitAdd) {
            const payload: [string, Entity, UnknownComponent] = [entity.uuid, entity, component];
            if (emitAlways) ev.changeComponentAlways.next(payload);
            if (emitChange) ev.changeComponent.next(payload);
            if (emitAdd) ev.addComponent.next(payload);
        }
    }

    _onEntityComponentDelete(entity: Entity, component: UnknownComponent): void {
        if (this._entityEvents.deleteComponent.hasSubscribers) {
            this._entityEvents.deleteComponent.next([entity.uuid, entity, component]);
        }
    }

    override set(uuid: string, entity: Entity) {
        // This is the only place where the entity's uuid should be set.
        // 'uuid' is marked as readonly to avoid accidentally setting it elsewhere.
        (entity as { uuid: string }).uuid = uuid;

        const current = this.get(uuid);
        if (current) {
            if (current !== entity) {
                current._detachWorldOwner(this);
                this.fallbackUnsubscribe?.get(uuid)?.unsubscribe();
                this.fallbackUnsubscribe?.delete(uuid);
                this._entityEvents.delete.next(new Set([[uuid, current]]));
            }
        }

        // Fast path: attach direct zero-closure world hook onto the entity's component map.
        if (!entity._attachWorldOwner(this)) {
            this.fallbackUnsubscribe?.get(uuid)?.unsubscribe();
            const componentEvents = entity.components.events;
            const s1 = componentEvents.add.subscribe(([component]) => {
                if (this._entityEvents.addComponent.hasSubscribers) {
                    this._entityEvents.addComponent.next([uuid, entity, component]);
                }
            });
            const s2 = componentEvents.delete.subscribe((components) => {
                if (this._entityEvents.deleteComponent.hasSubscribers) {
                    for (const [component] of components) {
                        this._entityEvents.deleteComponent.next([uuid, entity, component]);
                    }
                }
            });
            const s3 = componentEvents.set.subscribe(([component]) => {
                if (this._entityEvents.changeComponent.hasSubscribers) {
                    this._entityEvents.changeComponent.next([uuid, entity, component]);
                }
            });
            const s4 = componentEvents.setAlways.subscribe(([component]) => {
                if (this._entityEvents.changeComponentAlways.hasSubscribers) {
                    this._entityEvents.changeComponentAlways.next([uuid, entity, component]);
                }
            });
            if (!this.fallbackUnsubscribe) {
                this.fallbackUnsubscribe = new Map();
            }
            this.fallbackUnsubscribe.set(uuid, {
                unsubscribe() {
                    s1.unsubscribe();
                    s2.unsubscribe();
                    s3.unsubscribe();
                    s4.unsubscribe();
                },
            });
        }

        // Set the entity
        return super.set(uuid, entity);
    }

    override delete(key: string) {
        if (key === 'singleton') {
            throw new Error('Can not delete the singleton entity');
        }
        const existing = this.get(key);
        if (existing) {
            existing._detachWorldOwner(this);
        }
        if (this.fallbackUnsubscribe) {
            this.fallbackUnsubscribe.get(key)?.unsubscribe();
            this.fallbackUnsubscribe.delete(key);
        }
        return super.delete(key);
    }

    override clear() {
        for (const entity of this.values()) {
            entity._detachWorldOwner(this);
        }
        if (this.fallbackUnsubscribe) {
            for (const { unsubscribe } of this.fallbackUnsubscribe.values()) {
                unsubscribe();
            }
            this.fallbackUnsubscribe.clear();
        }
        super.clear();
    }
}

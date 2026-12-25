export interface SyncSubscription {
    unsubscribe: () => void;
}

type Callback<V> = (val: V) => void;
export class SyncSubject<V> {
    private callbacks: Callback<V>[] = [];
    private dispatching = 0;

    get hasSubscribers(): boolean {
        return this.callbacks.length > 0;
    }
    get subscriberCount(): number {
        return this.callbacks.length;
    }
    subscribe(callback: Callback<V>) {
        if (this.dispatching > 0) {
            this.callbacks = this.callbacks.slice();
        }
        this.callbacks.push(callback);
        let active = true;
        const subscription: SyncSubscription = {
            unsubscribe: () => {
                if (!active) return;
                active = false;
                if (this.dispatching > 0) {
                    this.callbacks = this.callbacks.slice();
                }
                const idx = this.callbacks.indexOf(callback);
                if (idx >= 0) {
                    this.callbacks.splice(idx, 1);
                }
            }
        };
        return subscription;
    }

    next(val: V) {
        const cbs = this.callbacks;
        const len = cbs.length;
        if (len === 0) {
            return;
        }
        if (len === 1) {
            this.dispatching++;
            try {
                cbs[0](val);
            } finally {
                this.dispatching--;
            }
            return;
        }
        this.dispatching++;
        try {
            for (let i = 0; i < len; i++) {
                cbs[i](val);
            }
        } finally {
            this.dispatching--;
        }
    }
}

export interface EventMapEvents<K, V> {
    delete: SyncSubject<Set<[K, V]>>;
    set: SyncSubject<[K, V]>;
    setAlways: SyncSubject<[K, V]>; // Used for query cache
    // Add only triggers when it's a key not in the map
    add: SyncSubject<[K, V]>;
}

/**
 * A map that emits events when its contents are changed.
 */
export class EventMap<K, V> extends Map<K, V> {
    private _events?: EventMapEvents<K, V>;

    get events(): EventMapEvents<K, V> {
        let ev = this._events;
        if (!ev) {
            ev = {
                delete: new SyncSubject<Set<[K, V]>>(),
                set: new SyncSubject<[K, V]>(),
                setAlways: new SyncSubject<[K, V]>(),
                add: new SyncSubject<[K, V]>(),
            };
            this._events = ev;
        }
        return ev;
    }

    protected onStorageSet(_key: K, _value: V, _isNew: boolean): void {
        // Optional subclass hook run immediately after Map.set, before event subscribers fire
    }

    protected onStorageDelete(_key: K, _value: V): void {
        // Optional subclass hook run immediately after Map.delete, before event subscribers fire
    }

    protected onAfterSet(_key: K, _value: V, _isNew: boolean, _silent: boolean): void {
        // Optional subclass hook (zero-closure fast path for Entity components)
    }

    protected onAfterDelete(_key: K, _value: V): void {
        // Optional subclass hook
    }

    protected onBeforeClear(): void {
        // Optional subclass hook
    }

    override clear(): void {
        this.onBeforeClear();
        const events = this._events;
        if (events?.delete.hasSubscribers) {
            const toDelete = new Set<[K, V]>(this.entries());
            super.clear();
            events.delete.next(toDelete);
        } else {
            super.clear();
        }
    }
    override set(key: K, value: V, silent = false): this {
        const events = this._events;
        const hasStorageHook = this.onStorageSet !== EventMap.prototype.onStorageSet;
        const hasAfterHook = this.onAfterSet !== EventMap.prototype.onAfterSet;
        if (!events && !hasStorageHook && !hasAfterHook) {
            super.set(key, value);
            return this;
        }
        const needNewCheck = (!silent && Boolean(events?.add.hasSubscribers))
            || hasStorageHook
            || hasAfterHook;
        const isNew = needNewCheck ? !this.has(key) : false;
        super.set(key, value);
        if (hasStorageHook) {
            this.onStorageSet(key, value, isNew);
        }
        if (events) {
            const emitAlways = events.setAlways.hasSubscribers;
            const emitSet = !silent && events.set.hasSubscribers;
            const emitAdd = !silent && isNew && events.add.hasSubscribers;
            if (emitAlways || emitSet || emitAdd) {
                const pair: [K, V] = [key, value];
                if (emitAlways) events.setAlways.next(pair);
                if (emitSet) events.set.next(pair);
                if (emitAdd) events.add.next(pair);
            }
        }
        if (hasAfterHook) {
            this.onAfterSet(key, value, isNew, silent);
        }
        return this;
    }
    override delete(key: K) {
        const events = this._events;
        const hasStorageHook = this.onStorageDelete !== EventMap.prototype.onStorageDelete;
        const hasHook = this.onAfterDelete !== EventMap.prototype.onAfterDelete;
        const hasSub = Boolean(events?.delete.hasSubscribers);
        if (!hasSub && !hasHook && !hasStorageHook) {
            return super.delete(key);
        }
        if (!this.has(key)) {
            return false;
        }
        const val = this.get(key)!;
        const result = super.delete(key);
        if (hasStorageHook) {
            this.onStorageDelete(key, val);
        }
        if (hasSub) {
            events!.delete.next(new Set([[key, val]]));
        }
        if (hasHook) {
            this.onAfterDelete(key, val);
        }
        return result;
    }
}

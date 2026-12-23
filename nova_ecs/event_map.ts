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

/**
 * A map that emits events when its contents are changed.
 */
export class EventMap<K, V> extends Map<K, V> {
    // TODO(mattsoulanille): Add more events.
    readonly events = {
        delete: new SyncSubject<Set<[K, V]>>(),
        set: new SyncSubject<[K, V]>(),
        setAlways: new SyncSubject<[K, V]>(), // Used for query cache
        // Add only triggers when it's a key not in the map
        add: new SyncSubject<[K, V]>(),
    }

    override clear(): void {
        if (this.events.delete.hasSubscribers) {
            const toDelete = new Set<[K, V]>(this.entries());
            super.clear();
            this.events.delete.next(toDelete);
        } else {
            super.clear();
        }
    }
    override set(key: K, value: V, silent = false): this {
        const events = this.events;
        if (!events) {
            super.set(key, value);
            return this;
        }
        const hadKeyAlready = !silent && events.add.hasSubscribers ? this.has(key) : true;
        super.set(key, value);
        const emitAlways = events.setAlways.hasSubscribers;
        const emitSet = !silent && events.set.hasSubscribers;
        const emitAdd = !silent && !hadKeyAlready && events.add.hasSubscribers;
        if (emitAlways || emitSet || emitAdd) {
            const pair: [K, V] = [key, value];
            if (emitAlways) events.setAlways.next(pair);
            if (emitSet) events.set.next(pair);
            if (emitAdd) events.add.next(pair);
        }
        return this;
    }
    override delete(key: K) {
        if (!this.events.delete.hasSubscribers) {
            return super.delete(key);
        }
        let toDelete: Set<[K, V]> | undefined;
        if (this.has(key)) {
            const val = this.get(key)!;
            toDelete = new Set([[key, val]]);
        }
        const result = super.delete(key);
        if (toDelete) {
            this.events.delete.next(toDelete);
        }
        return result;
    }
}

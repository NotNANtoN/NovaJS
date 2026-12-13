export const CUSTOM_CONTROLS_STORAGE_KEY = 'novaCustomControls';
export const CONTROLS_UPDATED_EVENT = 'nova:controls-updated';

export interface StorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
}

export type ControlBindingOverride = string | string[] | { key: string; modifiers?: string[] };
export type CustomControlOverrides = Record<string, ControlBindingOverride>;

function resolveStorage(storage?: StorageLike): StorageLike | undefined {
    if (storage) {
        return storage;
    }
    try {
        if (typeof localStorage !== 'undefined') {
            return localStorage;
        }
    } catch {
        // Private browsing or non-browser runtime
    }
    return undefined;
}

function isValidBindingValue(value: unknown): value is ControlBindingOverride {
    if (typeof value === 'string') {
        return value.trim().length > 0;
    }
    if (Array.isArray(value)) {
        return value.length > 0 && value.every(v => typeof v === 'string' && v.trim().length > 0);
    }
    if (value && typeof value === 'object' && typeof (value as { key?: unknown }).key === 'string') {
        return ((value as { key: string }).key).trim().length > 0;
    }
    return false;
}

export function loadCustomControlOverrides(storage?: StorageLike): CustomControlOverrides {
    const store = resolveStorage(storage);
    if (!store) {
        return {};
    }
    try {
        const raw = store.getItem(CUSTOM_CONTROLS_STORAGE_KEY);
        if (!raw) {
            return {};
        }
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return {};
        }
        const clean: CustomControlOverrides = {};
        for (const [action, binding] of Object.entries(parsed as Record<string, unknown>)) {
            if (isValidBindingValue(binding)) {
                clean[action] = binding;
            }
        }
        return clean;
    } catch {
        return {};
    }
}

function notifyControlsUpdated(overrides: CustomControlOverrides) {
    try {
        if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
            window.dispatchEvent(new CustomEvent(CONTROLS_UPDATED_EVENT, { detail: overrides }));
        }
    } catch {
        // Ignore in headless/non-DOM environments
    }
}

export function saveCustomControlOverrides(
    overrides: CustomControlOverrides,
    storage?: StorageLike,
): void {
    const store = resolveStorage(storage);
    if (store) {
        try {
            if (Object.keys(overrides).length === 0) {
                store.removeItem(CUSTOM_CONTROLS_STORAGE_KEY);
            } else {
                store.setItem(CUSTOM_CONTROLS_STORAGE_KEY, JSON.stringify(overrides));
            }
        } catch {
            // Storage quota / restricted mode
        }
    }
    notifyControlsUpdated(overrides);
}

export function clearCustomControlOverrides(storage?: StorageLike): void {
    const store = resolveStorage(storage);
    if (store) {
        try {
            store.removeItem(CUSTOM_CONTROLS_STORAGE_KEY);
        } catch {
            // Ignore
        }
    }
    notifyControlsUpdated({});
}

export function mergeControlSettings(
    baseControls: unknown,
    overrides: CustomControlOverrides,
): Record<string, unknown> {
    const base = baseControls && typeof baseControls === 'object' && !Array.isArray(baseControls)
        ? { ...(baseControls as Record<string, unknown>) }
        : {};
    for (const [action, binding] of Object.entries(overrides)) {
        if (isValidBindingValue(binding)) {
            base[action] = binding;
        }
    }
    return base;
}

export function rebindControlAction(
    currentOverrides: CustomControlOverrides,
    action: string,
    keyCode: string,
    storage?: StorageLike,
): CustomControlOverrides {
    const next: CustomControlOverrides = {
        ...currentOverrides,
        [action]: keyCode,
    };
    saveCustomControlOverrides(next, storage);
    return next;
}

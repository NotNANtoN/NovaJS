import { isLeft } from 'nova_ecs/either';
import { EmitNow } from 'nova_ecs/arg_types';
import { EcsEvent } from 'nova_ecs/events';
import { Plugin } from 'nova_ecs/plugin';
import { EcsKeyboardEvent } from 'nova_ecs/plugins/keyboard_plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import { Subject } from 'rxjs';
import { ControlAction, Controls, getActions, SavedControls } from './controls';
import {
    CONTROLS_UPDATED_EVENT,
    CUSTOM_CONTROLS_STORAGE_KEY,
    loadCustomControlOverrides,
    mergeControlSettings,
} from './custom_controls';
import { GameDataResource } from './game_data_resource';
import { PlatformResource } from './platform_plugin';

export const DEFAULT_CONTROL_SETTINGS: Readonly<Record<string, unknown>> = {
    accelerate: 'ArrowUp',
    turnRight: 'ArrowRight',
    turnLeft: 'ArrowLeft',
    reverse: 'ArrowDown',
    pointTo: 'KeyA',
    firePrimary: 'Space',
    fireSecondary: ['ShiftLeft', 'ControlLeft', 'ShiftRight', 'ControlRight'],
    resetSecondary: 'KeyS',
    nextTarget: { key: 'Tab' },
    friendlyTarget: { key: 'Tab', modifiers: ['Alt'] },
    nearestTarget: 'KeyR',
    nextSecondary: 'KeyW',
    previousSecondary: { key: 'KeyW', modifiers: ['Alt'] },
    afterburner: 'KeyZ',
    hail: 'KeyY',
    board: 'KeyB',
    transferEnergy: ['KeyU', 'KeyK'],
    jettison: 'KeyX',
    sos: 'KeyO',
    radialMenu: 'KeyQ',
    escorts: 'KeyE',
    holdPosition: 'KeyV',
    attack: 'KeyF',
    defend: ['KeyD', 'KeyE'],
    formation: 'KeyK',
    cloak: 'KeyC',
    map: 'KeyM',
    smallMap: 'KeyH',
    hyperjump: 'KeyJ',
    resetNav: 'Backquote',
    land: 'KeyL',
    harvest: 'KeyG',
    tradeCenter: 'KeyT',
    shipyard: 'KeyS',
    outfitter: 'KeyO',
    missionBBS: 'KeyN',
    bar: 'KeyB',
    up: 'ArrowUp',
    down: 'ArrowDown',
    left: 'ArrowLeft',
    right: 'ArrowRight',
    sell: 'KeyS',
    buy: 'KeyB',
    depart: ['Escape', 'KeyD'],
    properties: 'KeyP',
    missions: 'KeyI',
    fullscreen: 'Enter',
    volumeUp: 'Equal',
    volumeDown: 'Minus',
    selectStellar1: ['Digit1', 'Numpad1'],
    selectStellar2: ['Digit2', 'Numpad2'],
    selectStellar3: ['Digit3', 'Numpad3'],
    selectStellar4: ['Digit4', 'Numpad4'],
    selectStellar5: ['Digit5', 'Numpad5'],
    selectStellar6: ['Digit6', 'Numpad6'],
    selectStellar7: ['Digit7', 'Numpad7'],
    selectStellar8: ['Digit8', 'Numpad8'],
    selectStellar9: ['Digit9', 'Numpad9'],
    selectStellar10: ['Digit0', 'Numpad0'],
};

let activeBaseControlsJson: unknown = DEFAULT_CONTROL_SETTINGS;
let cachedControlsKey: string | null | undefined;
let cachedActiveControls: Controls | undefined;

function readRawCustomControls(): string | null {
    try {
        if (typeof localStorage !== 'undefined') {
            return localStorage.getItem(CUSTOM_CONTROLS_STORAGE_KEY);
        }
    } catch {
        // Ignore restricted storage access
    }
    return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withDefaultControlSettings(baseControlsJson: unknown): Record<string, unknown> {
    return isPlainRecord(baseControlsJson)
        ? { ...DEFAULT_CONTROL_SETTINGS, ...baseControlsJson }
        : { ...DEFAULT_CONTROL_SETTINGS };
}

export function setActiveBaseControls(baseControlsJson: unknown): void {
    activeBaseControlsJson = withDefaultControlSettings(baseControlsJson);
    cachedActiveControls = undefined;
    cachedControlsKey = undefined;
}

export function getActiveControls(): Controls {
    const rawKey = readRawCustomControls();
    if (cachedActiveControls && cachedControlsKey === rawKey) {
        return cachedActiveControls;
    }
    cachedActiveControls = decodeMergedControls(activeBaseControlsJson);
    cachedControlsKey = rawKey;
    return cachedActiveControls;
}

interface SettingsCapableGameData {
    getSettings(name: string): Promise<unknown>;
}

function hasGetSettings(gameData: unknown): gameData is SettingsCapableGameData {
    return typeof gameData === 'object'
        && gameData !== null
        && 'getSettings' in gameData
        && typeof (gameData as { getSettings?: unknown }).getSettings === 'function';
}


export interface ControlEvent {
    action: ControlAction,
    state: false | 'start' | 'repeat',
    /** Physical key code (`event.code || event.key`) for dual-bound action refcounting. */
    code?: string,
}

export const ControlsResource = new Resource<Controls>('ControlsResource');
export const EcsControlEvent = new EcsEvent<ControlEvent[]>('ControlEvent');
export const ControlsSubject = new Resource<Subject<ControlEvent>>('ControlsObservable');
const ControlsUpdateCleanupResource = new Resource<() => void>('ControlsUpdateCleanupResource');

export const ControlEventSystem = new System({
    name: 'ControlEventSystem',
    events: [EcsKeyboardEvent],
    args: [EcsKeyboardEvent, ControlsSubject, ControlsResource,
        EmitNow, SingletonComponent] as const,
    step(keyboardEvent, controlsSubject, controls, emitNow) {
        const actions = getActions(controls, keyboardEvent);

        const code = keyboardEvent.code || keyboardEvent.key;
        const controlEvents: ControlEvent[] = [];
        for (const action of actions) {
            const controlEvent: ControlEvent = {
                action,
                state: keyboardEvent.type === 'keyup' ? false
                    : keyboardEvent.repeat ? 'repeat' : 'start',
                ...(code ? { code } : {}),
            }

            controlEvents.push(controlEvent);
        }
        if (controlEvents.length > 0) {
            emitNow(EcsControlEvent, controlEvents);
            for (const event of controlEvents) {
                controlsSubject.next(event);
            }
        }
    }
});

export function decodeMergedControls(baseControlsJson: unknown): Controls {
    const normalizedBase = withDefaultControlSettings(baseControlsJson);
    const merged = mergeControlSettings(normalizedBase, loadCustomControlOverrides());
    const mergedDecoded = SavedControls.pipe(Controls).decode(merged);
    if (!isLeft(mergedDecoded)) {
        return mergedDecoded.right;
    }
    const baseDecoded = SavedControls.pipe(Controls).decode(normalizedBase);
    if (isLeft(baseDecoded)) {
        console.error(baseDecoded.left);
        throw new Error('Failed to parse controls');
    }
    return baseDecoded.right;
}

export const ControlsPlugin: Plugin = {
    name: 'ControlsPlugin',
    async build(world) {
        world.resources.set(ControlsSubject, new Subject());

        const platform = world.resources.get(PlatformResource);
        if (platform === 'browser') {
            const gameData = world.resources.get(GameDataResource);
            if (!hasGetSettings(gameData)) {
                throw new Error('Expected world to have gameData');
            }
            const controlsJson = await gameData.getSettings('controls.json');
            setActiveBaseControls(controlsJson);
            world.resources.set(ControlsResource, getActiveControls());
            world.addSystem(ControlEventSystem);

            if (typeof window !== 'undefined') {
                const onControlsUpdated = () => {
                    try {
                        setActiveBaseControls(controlsJson);
                        world.resources.set(ControlsResource, getActiveControls());
                    } catch (error) {
                        console.warn('Failed to apply updated custom controls', error);
                    }
                };
                window.addEventListener(CONTROLS_UPDATED_EVENT, onControlsUpdated);
                world.resources.set(ControlsUpdateCleanupResource, () => {
                    window.removeEventListener(CONTROLS_UPDATED_EVENT, onControlsUpdated);
                });
            }
        }
    },
    remove(world) {
        world.resources.get(ControlsUpdateCleanupResource)?.();
        world.resources.delete(ControlsUpdateCleanupResource);
    },
}

import { isLeft } from 'nova_ecs/either';
import { Emit } from 'nova_ecs/arg_types';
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
    loadCustomControlOverrides,
    mergeControlSettings,
} from './custom_controls';
import { GameDataResource } from './game_data_resource';
import { PlatformResource } from './platform_plugin';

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
}

export const ControlsResource = new Resource<Controls>('ControlsResource');
export const EcsControlEvent = new EcsEvent<ControlEvent[]>('ControlEvent');
export const ControlsSubject = new Resource<Subject<ControlEvent>>('ControlsObservable');
const ControlsUpdateCleanupResource = new Resource<() => void>('ControlsUpdateCleanupResource');

export const ControlEventSystem = new System({
    name: 'ControlEventSystem',
    events: [EcsKeyboardEvent],
    args: [EcsKeyboardEvent, ControlsSubject, ControlsResource,
        Emit, SingletonComponent] as const,
    step(keyboardEvent, controlsSubject, controls, emit) {
        const actions = getActions(controls, keyboardEvent);

        const controlEvents: ControlEvent[] = [];
        for (const action of actions) {
            const controlEvent: ControlEvent = {
                action,
                state: keyboardEvent.type === 'keyup' ? false
                    : keyboardEvent.repeat ? 'repeat' : 'start',
            }

            controlEvents.push(controlEvent);
        }
        emit(EcsControlEvent, controlEvents);
        for (const event of controlEvents) {
            controlsSubject.next(event);
        }
    }
});

export function decodeMergedControls(baseControlsJson: unknown): Controls {
    const merged = mergeControlSettings(baseControlsJson, loadCustomControlOverrides());
    const mergedDecoded = SavedControls.pipe(Controls).decode(merged);
    if (!isLeft(mergedDecoded)) {
        return mergedDecoded.right;
    }
    const baseDecoded = SavedControls.pipe(Controls).decode(baseControlsJson);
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
            world.resources.set(ControlsResource, decodeMergedControls(controlsJson));
            world.addSystem(ControlEventSystem);

            if (typeof window !== 'undefined') {
                const onControlsUpdated = () => {
                    try {
                        world.resources.set(ControlsResource, decodeMergedControls(controlsJson));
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

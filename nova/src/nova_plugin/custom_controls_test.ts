import 'jasmine';
import { isRight } from 'nova_ecs/either';
import { Controls, getActions, SavedControls } from './controls';
import {
    clearCustomControlOverrides,
    CUSTOM_CONTROLS_STORAGE_KEY,
    loadCustomControlOverrides,
    mergeControlSettings,
    rebindControlAction,
    StorageLike,
} from './custom_controls';
import {
    buildFlightGuideEntries,
    dismissFlightGuide,
    shouldAutoShowFlightGuide,
} from '../display/flight_guide_plugin';

function makeMemoryStorage(): StorageLike {
    const map = new Map<string, string>();
    return {
        getItem: (key) => map.get(key) ?? null,
        setItem: (key, value) => { map.set(key, value); },
        removeItem: (key) => { map.delete(key); },
    };
}

describe('Rebindable Controls & First-Flight Quick-Guide', () => {
    it('persists rebound actions to storage, merges cleanly, and decodes into active Controls', () => {
        const storage = makeMemoryStorage();
        expect(loadCustomControlOverrides(storage)).toEqual({});

        let overrides = rebindControlAction({}, 'accelerate', 'KeyW', storage);
        overrides = rebindControlAction(overrides, 'turnLeft', 'KeyA', storage);
        overrides = rebindControlAction(overrides, 'turnRight', 'KeyD', storage);

        const reloaded = loadCustomControlOverrides(storage);
        expect(reloaded).toEqual({
            accelerate: 'KeyW',
            turnLeft: 'KeyA',
            turnRight: 'KeyD',
        });

        const baseControls = {
            accelerate: 'ArrowUp',
            turnLeft: 'ArrowLeft',
            turnRight: 'ArrowRight',
            firePrimary: 'Space',
        };
        const merged = mergeControlSettings(baseControls, reloaded);
        const decoded = SavedControls.pipe(Controls).decode(merged);
        expect(isRight(decoded)).toBeTrue();
        if (isRight(decoded)) {
            const event = {
                code: 'KeyW',
                getModifierState: () => false,
            } as unknown as KeyboardEvent;
            expect(getActions(decoded.right, event)).toEqual(['accelerate']);
        }

        clearCustomControlOverrides(storage);
        expect(storage.getItem(CUSTOM_CONTROLS_STORAGE_KEY)).toBeNull();
        expect(loadCustomControlOverrides(storage)).toEqual({});
    });

    it('auto-shows First-Flight Quick-Guide once for brand-new pilots and reflects rebound keys', () => {
        const storage = makeMemoryStorage();
        expect(shouldAutoShowFlightGuide({ kills: 0, storage })).toBeTrue();
        expect(shouldAutoShowFlightGuide({ kills: 3, storage })).toBeFalse();

        dismissFlightGuide(storage);
        expect(shouldAutoShowFlightGuide({ kills: 0, storage })).toBeFalse();

        rebindControlAction({}, 'firePrimary', 'KeyF', storage);
        const entries = buildFlightGuideEntries({ firePrimary: 'Space' }, storage);
        expect(entries.find(e => e.label === 'Fire Primary Weapons')?.key).toBe('F');
        expect(entries.some(e => e.key === 'F1')).toBeTrue();
    });
});

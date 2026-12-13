import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import {
    CONTROLS_UPDATED_EVENT,
    loadCustomControlOverrides,
    mergeControlSettings,
    StorageLike,
} from '../nova_plugin/custom_controls';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { controlReference } from '../client/start_menu_dialogs';

export const FLIGHT_GUIDE_DISMISSED_KEY = 'novaFlightGuideDismissed';

export interface FlightGuideEntry {
    key: string;
    label: string;
}

function resolveStorage(storage?: StorageLike): StorageLike | undefined {
    if (storage) return storage;
    try {
        if (typeof localStorage !== 'undefined') return localStorage;
    } catch {
        // Ignore
    }
    return undefined;
}

export function isFlightGuideDismissed(storage?: StorageLike): boolean {
    const store = resolveStorage(storage);
    try {
        return store?.getItem(FLIGHT_GUIDE_DISMISSED_KEY) === '1';
    } catch {
        return false;
    }
}

export function dismissFlightGuide(storage?: StorageLike): void {
    const store = resolveStorage(storage);
    try {
        store?.setItem(FLIGHT_GUIDE_DISMISSED_KEY, '1');
    } catch {
        // Ignore
    }
}

/**
 * Auto-show the First-Flight Quick-Guide once for brand-new pilots who have
 * not yet dismissed it and have 0 kills.
 */
export function shouldAutoShowFlightGuide(options: {
    kills?: number;
    storage?: StorageLike;
}): boolean {
    if (isFlightGuideDismissed(options.storage)) {
        return false;
    }
    return (options.kills ?? 0) === 0;
}

export function buildFlightGuideEntries(baseControls?: unknown, storage?: StorageLike): FlightGuideEntry[] {
    const merged = mergeControlSettings(baseControls, loadCustomControlOverrides(storage));
    const ref = new Map(controlReference(merged).map(e => [e.action, e.binding]));
    const accel = ref.get('Accelerate') ?? '↑';
    const left = ref.get('Turn left') ?? '←';
    const right = ref.get('Turn right') ?? '→';
    const rev = ref.get('Reverse') ?? '↓';

    return [
        { key: `${accel} ${left} ${right} ${rev}`, label: 'Fly & Steer Ship' },
        { key: ref.get('Fire primary') ?? 'Space', label: 'Fire Primary Weapons' },
        { key: ref.get('Fire secondary') ?? 'Left Control', label: 'Fire Secondary' },
        { key: ref.get('Next target') ?? 'Tab', label: 'Cycle Target' },
        { key: ref.get('Land') ?? 'L', label: 'Land on Targeted Planet' },
        { key: ref.get('Map') ?? 'M', label: 'Galaxy Starmap' },
        { key: ref.get('Hyperspace') ?? 'J', label: 'Hyperspace Jump' },
        { key: ref.get('Hail target') ?? 'Y', label: 'Hail Ship / Planet' },
        { key: ref.get('Small map') ?? 'H', label: 'Toggle Minimap' },
        { key: ref.get('Board ship') ?? 'B', label: 'Board Disabled Ship' },
        { key: 'F1', label: 'Toggle Quick-Guide' },
    ];
}

interface FlightGuideController {
    visible: boolean;
    initialized: boolean;
    setVisible: (next: boolean) => void;
    toggle: () => void;
    refreshBindings: () => void;
    cleanup: () => void;
}

const FlightGuideResource = new Resource<FlightGuideController>('FlightGuideResource');

function createFlightGuideController(): FlightGuideController | undefined {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
        return undefined;
    }

    const root = document.createElement('div');
    root.id = 'nova-flight-guide';
    root.style.cssText = `
        position: fixed;
        left: 14px;
        bottom: 14px;
        z-index: 430;
        font-family: Geneva, Arial, sans-serif;
        color: #eaf5ff;
        user-select: none;
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 8px;
    `;

    const card = document.createElement('section');
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'First-Flight Controls Quick-Guide');
    card.style.cssText = `
        display: none;
        width: 318px;
        background: rgba(7, 15, 26, 0.90);
        border: 1px solid rgba(68, 212, 255, 0.55);
        border-radius: 6px;
        padding: 10px 12px;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.65);
        backdrop-filter: blur(6px);
    `;

    const header = document.createElement('div');
    header.style.cssText = `
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 8px;
        padding-bottom: 5px;
        border-bottom: 1px solid rgba(68, 212, 255, 0.25);
    `;
    const title = document.createElement('strong');
    title.textContent = 'FLIGHT CONTROLS QUICK-GUIDE';
    title.style.cssText = 'font-size: 11px; letter-spacing: 0.08em; color: #5ce1ff;';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '✕';
    closeBtn.title = 'Hide quick-guide (F1)';
    closeBtn.style.cssText = `
        background: transparent;
        border: 1px solid rgba(140, 180, 210, 0.35);
        border-radius: 3px;
        color: #b8d0e4;
        cursor: pointer;
        font-size: 11px;
        padding: 1px 6px;
    `;
    header.append(title, closeBtn);

    const grid = document.createElement('div');
    grid.style.cssText = `
        display: grid;
        grid-template-columns: auto 1fr;
        gap: 5px 10px;
        align-items: center;
        font-size: 11px;
    `;

    const footer = document.createElement('div');
    footer.style.cssText = `
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-top: 9px;
        padding-top: 7px;
        border-top: 1px solid rgba(68, 212, 255, 0.2);
        gap: 8px;
    `;
    const tip = document.createElement('span');
    tip.textContent = 'Rebind keys anytime in Set Prefs';
    tip.style.cssText = 'font-size: 10px; color: #96b0c4;';

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.textContent = 'Got it';
    dismissBtn.style.cssText = `
        border: 1px solid rgba(68, 212, 255, 0.65);
        background: rgba(16, 78, 108, 0.85);
        color: #e6fbff;
        border-radius: 3px;
        padding: 3px 10px;
        font-size: 11px;
        cursor: pointer;
    `;
    footer.append(tip, dismissBtn);
    card.append(header, grid, footer);

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.textContent = '?';
    toggleBtn.title = 'Controls Quick-Guide (F1)';
    toggleBtn.setAttribute('aria-label', 'Toggle Controls Quick-Guide');
    toggleBtn.style.cssText = `
        width: 28px;
        height: 28px;
        border-radius: 50%;
        border: 1px solid rgba(68, 212, 255, 0.55);
        background: rgba(8, 20, 34, 0.84);
        color: #5ce1ff;
        font: bold 14px Geneva, Arial, sans-serif;
        cursor: pointer;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.5);
    `;

    root.append(card, toggleBtn);
    document.body.appendChild(root);

    const renderGrid = () => {
        grid.replaceChildren();
        for (const entry of buildFlightGuideEntries()) {
            const kbd = document.createElement('kbd');
            kbd.textContent = entry.key;
            kbd.style.cssText = `
                background: rgba(20, 48, 72, 0.85);
                border: 1px solid rgba(86, 205, 245, 0.45);
                border-radius: 3px;
                padding: 2px 6px;
                color: #ffd88a;
                font: 10px Geneva, Monaco, Arial, sans-serif;
                white-space: nowrap;
                text-align: center;
            `;
            const label = document.createElement('span');
            label.textContent = entry.label;
            label.style.cssText = 'color: #d8e9f8;';
            grid.append(kbd, label);
        }
    };
    renderGrid();

    const controller: FlightGuideController = {
        visible: false,
        initialized: false,
        setVisible(next: boolean) {
            controller.visible = next;
            card.style.display = next ? 'block' : 'none';
            toggleBtn.style.background = next
                ? 'rgba(20, 92, 126, 0.92)'
                : 'rgba(8, 20, 34, 0.84)';
        },
        toggle() {
            controller.setVisible(!controller.visible);
        },
        refreshBindings: renderGrid,
        cleanup() {
            window.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener(CONTROLS_UPDATED_EVENT, renderGrid);
            root.remove();
        },
    };

    const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'F1' || event.code === 'F1') {
            event.preventDefault();
            event.stopPropagation();
            controller.toggle();
        }
    };

    toggleBtn.addEventListener('click', () => controller.toggle());
    closeBtn.addEventListener('click', () => controller.setVisible(false));
    dismissBtn.addEventListener('click', () => {
        dismissFlightGuide();
        controller.setVisible(false);
    });
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener(CONTROLS_UPDATED_EVENT, renderGrid);

    return controller;
}

const FlightGuideAutoShowSystem = new System({
    name: 'FlightGuideAutoShowSystem',
    args: [
        PlayerShipSelector,
        PlayerStateComponent,
        Optional(FlightGuideResource),
    ] as const,
    step(_selector, playerState, guide) {
        if (!guide || guide.initialized) {
            return;
        }
        guide.initialized = true;
        if (shouldAutoShowFlightGuide({ kills: playerState.kills })) {
            guide.setVisible(true);
        }
    },
});

export const FlightGuidePlugin: Plugin = {
    name: 'FlightGuidePlugin',
    build(world) {
        const controller = createFlightGuideController();
        if (controller) {
            world.resources.set(FlightGuideResource, controller);
        }
        world.addSystem(FlightGuideAutoShowSystem);
    },
    remove(world) {
        world.removeSystem(FlightGuideAutoShowSystem);
        const controller = world.resources.get(FlightGuideResource);
        controller?.cleanup();
        world.resources.delete(FlightGuideResource);
    },
};

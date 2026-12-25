import { GetWorld } from 'nova_ecs/arg_types';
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
import { isFfaMegaRealmMode, RealmGameMode, RealmModeResource } from '../nova_plugin/realm';
import { controlReference } from '../client/start_menu_dialogs';
import { domModalManager } from '../ui/dom_modal_manager';
import { CLASSIC_HUD_CSS, CLASSIC_HUD_MONO_FONT } from './classic_hud_theme';
import { isSpaceportOpen } from './spaceport_plugin';
import { MegaSystemMapResource, StarmapResource } from './starmap_plugin';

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

export function buildFlightGuideEntries(
    baseControls?: unknown,
    storage?: StorageLike,
    options?: { gameMode?: RealmGameMode },
): FlightGuideEntry[] {
    const merged = mergeControlSettings(baseControls, loadCustomControlOverrides(storage));
    const ref = new Map(controlReference(merged).map(e => [e.action, e.binding]));
    const accel = ref.get('Accelerate') ?? '↑';
    const left = ref.get('Turn left') ?? '←';
    const right = ref.get('Turn right') ?? '→';
    const rev = ref.get('Reverse') ?? '↓';
    const inFfaMega = isFfaMegaRealmMode(options?.gameMode);

    return [
        { key: `${accel} ${left} ${right} ${rev}`, label: 'Fly & Steer Ship' },
        { key: ref.get('Fire primary') ?? 'Space', label: 'Fire Primary Weapons' },
        { key: ref.get('Fire secondary') ?? 'Left Shift', label: 'Fire Secondary' },
        { key: ref.get('Next secondary') ?? 'W', label: 'Cycle Secondary' },
        { key: ref.get('Next target') ?? 'Tab', label: 'Cycle Target' },
        { key: ref.get('Land') ?? 'L', label: 'Land on Targeted Planet' },
        {
            key: ref.get('Map') ?? 'M',
            label: inFfaMega ? 'Sol Mega-System Map' : 'Galaxy Starmap',
        },
        inFfaMega
            ? { key: 'G', label: 'Orbital Planet Harvest' }
            : { key: ref.get('Hyperspace') ?? 'J', label: 'Hyperspace Jump' },
        { key: ref.get('Hail target') ?? 'Y', label: 'Hail Ship / Planet' },
        { key: ref.get('Small map') ?? 'H', label: 'Toggle Minimap' },
        { key: ref.get('Board ship') ?? 'B', label: 'Board Disabled Ship' },
        { key: 'F1', label: 'Toggle Quick-Guide' },
    ];
}

interface FlightGuideController {
    root: HTMLDivElement;
    visible: boolean;
    initialized: boolean;
    setGameMode: (mode: RealmGameMode | undefined) => void;
    setVisible: (next: boolean) => void;
    toggle: () => void;
    refreshBindings: () => void;
    cleanup: () => void;
}

const FlightGuideResource = new Resource<FlightGuideController>('FlightGuideResource');
const FLIGHT_GUIDE_MODAL_ID = 'nova-flight-guide';

function createFlightGuideController(): FlightGuideController | undefined {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
        return undefined;
    }

    let activeGameMode: RealmGameMode | undefined;

    const root = document.createElement('div');
    root.id = 'nova-flight-guide';
    root.style.cssText = `
        position: fixed;
        left: 14px;
        bottom: 14px;
        z-index: 430;
        font-family: ${CLASSIC_HUD_CSS.fontFamily};
        color: ${CLASSIC_HUD_CSS.textPrimary};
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
        background: ${CLASSIC_HUD_CSS.bgPanel};
        border: 1px solid ${CLASSIC_HUD_CSS.border};
        border-radius: 2px;
        padding: 10px 12px;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.65);
    `;

    const header = document.createElement('div');
    header.style.cssText = `
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 8px;
        padding-bottom: 5px;
        border-bottom: 1px solid ${CLASSIC_HUD_CSS.borderSubtle};
    `;
    const title = document.createElement('strong');
    title.textContent = 'FLIGHT CONTROLS QUICK-GUIDE';
    title.style.cssText = `font-size: 11px; letter-spacing: 0.08em; color: ${CLASSIC_HUD_CSS.accentGold};`;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = 'X';
    closeBtn.title = 'Hide quick-guide (F1)';
    closeBtn.style.cssText = `
        background: ${CLASSIC_HUD_CSS.bgButton};
        border: 1px solid ${CLASSIC_HUD_CSS.border};
        border-radius: 2px;
        color: ${CLASSIC_HUD_CSS.accentSilver};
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
        border-top: 1px solid ${CLASSIC_HUD_CSS.borderSubtle};
        gap: 8px;
    `;
    const tip = document.createElement('span');
    tip.textContent = 'Rebind keys anytime in Set Prefs';
    tip.style.cssText = `font-size: 10px; color: ${CLASSIC_HUD_CSS.textMuted};`;

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.textContent = 'Got it';
    dismissBtn.style.cssText = `
        border: 1px solid ${CLASSIC_HUD_CSS.borderActive};
        background: ${CLASSIC_HUD_CSS.bgButtonActive};
        color: ${CLASSIC_HUD_CSS.textPrimary};
        border-radius: 2px;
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
        border: 1px solid ${CLASSIC_HUD_CSS.border};
        background: ${CLASSIC_HUD_CSS.bgTranslucent};
        color: ${CLASSIC_HUD_CSS.accentGold};
        font: bold 14px ${CLASSIC_HUD_CSS.fontFamily};
        cursor: pointer;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.55);
    `;

    root.append(card, toggleBtn);
    document.body.appendChild(root);

    const renderGrid = () => {
        grid.replaceChildren();
        for (const entry of buildFlightGuideEntries(undefined, undefined, { gameMode: activeGameMode })) {
            const kbd = document.createElement('kbd');
            kbd.textContent = entry.key;
            kbd.style.cssText = `
                background: ${CLASSIC_HUD_CSS.bgButton};
                border: 1px solid ${CLASSIC_HUD_CSS.border};
                border-radius: 2px;
                padding: 2px 6px;
                color: ${CLASSIC_HUD_CSS.accentGold};
                font: 10px ${CLASSIC_HUD_MONO_FONT};
                white-space: nowrap;
                text-align: center;
            `;
            const label = document.createElement('span');
            label.textContent = entry.label;
            label.style.cssText = `color: ${CLASSIC_HUD_CSS.textPrimary};`;
            grid.append(kbd, label);
        }
    };
    renderGrid();

    const controller: FlightGuideController = {
        root,
        visible: false,
        initialized: false,
        setGameMode(mode: RealmGameMode | undefined) {
            if (activeGameMode === mode) return;
            activeGameMode = mode;
            renderGrid();
        },
        setVisible(next: boolean) {
            if (controller.visible === next && card.style.display === (next ? 'block' : 'none')) {
                return;
            }
            controller.visible = next;
            card.style.display = next ? 'block' : 'none';
            toggleBtn.style.background = next
                ? CLASSIC_HUD_CSS.bgButtonActive
                : CLASSIC_HUD_CSS.bgTranslucent;
            if (next) {
                domModalManager.open({
                    id: FLIGHT_GUIDE_MODAL_ID,
                    element: card,
                    blockFlightKeys: false,
                    trapFocus: false,
                    onEscape: () => controller.setVisible(false),
                });
            } else {
                domModalManager.close(FLIGHT_GUIDE_MODAL_ID);
            }
        },
        toggle() {
            controller.setVisible(!controller.visible);
        },
        refreshBindings: renderGrid,
        cleanup() {
            domModalManager.close(FLIGHT_GUIDE_MODAL_ID);
            window.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener(CONTROLS_UPDATED_EVENT, renderGrid);
            root.remove();
        },
    };

    const onKeyDown = (event: KeyboardEvent) => {
        if ((event.key === 'F1' || event.code === 'F1') && !event.repeat) {
            event.preventDefault();
            event.stopPropagation();
            controller.toggle();
        }
    };

    toggleBtn.addEventListener('click', () => {
        toggleBtn.blur();
        controller.toggle();
    });
    closeBtn.addEventListener('click', () => {
        closeBtn.blur();
        controller.setVisible(false);
    });
    dismissBtn.addEventListener('click', () => {
        dismissBtn.blur();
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
        Optional(RealmModeResource),
    ] as const,
    step(_selector, playerState, guide, realmMode) {
        if (!guide) {
            return;
        }
        guide.setGameMode(realmMode ?? playerState.gameMode);
        if (guide.initialized) {
            return;
        }
        guide.initialized = true;
        if (shouldAutoShowFlightGuide({ kills: playerState.kills })) {
            guide.setVisible(true);
        }
    },
});

const FlightGuideVisibilitySystem = new System({
    name: 'FlightGuideVisibilitySystem',
    args: [
        SingletonComponent,
        GetWorld,
        Optional(FlightGuideResource),
        Optional(StarmapResource),
        Optional(MegaSystemMapResource),
    ] as const,
    step(_singleton, world, guide, starmap, megaMap) {
        if (!guide) return;
        const hidden = isSpaceportOpen(world)
            || Boolean(starmap?.container.visible)
            || Boolean(megaMap?.visible);
        const desired = hidden ? 'none' : 'flex';
        if (guide.root.style.display !== desired) {
            guide.root.style.display = desired;
        }
        if (hidden && guide.visible) {
            guide.setVisible(false);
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
        world.addSystem(FlightGuideVisibilitySystem);
        world.addSystem(FlightGuideAutoShowSystem);
    },
    remove(world) {
        world.removeSystem(FlightGuideVisibilitySystem);
        world.removeSystem(FlightGuideAutoShowSystem);
        const controller = world.resources.get(FlightGuideResource);
        controller?.cleanup();
        world.resources.delete(FlightGuideResource);
    },
};

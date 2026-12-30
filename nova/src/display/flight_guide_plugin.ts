import { GetWorld } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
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
import { controlReference } from '../client/start_menu_dialog_helpers';
import { domModalManager, isTextEntryTarget } from '../ui/dom_modal_manager';
import { CLASSIC_HUD_CSS, CLASSIC_HUD_MONO_FONT } from './classic_hud_theme';
import {
    COMM_COLOR_WARNING,
    CommStatusBarResource,
    ToggleFlightGuideEvent,
} from './comm_status_bar_plugin';
import { createEvn8524DialogChassis, createEvnRetailButton } from './evn_pict_dialog';
import { hasOpenPixiModal } from './modal_guards';

export const FLIGHT_GUIDE_DISMISSED_KEY = 'novaFlightGuideDismissed';
export const FLIGHT_GUIDE_HINT_TEXT = 'Press F1 for flight controls';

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
 * True once for brand-new pilots who have not yet dismissed the controls hint
 * and have 0 kills. Used to emit a single unobtrusive bottom comm line hint
 * ("Press F1 for flight controls") on first flight.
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

export function compactFlightGuideBinding(binding: string): string {
    const parts = binding.split(' / ').map(p => p.trim()).filter(Boolean);
    if (parts.length <= 1) {
        return binding;
    }
    const set = new Set(parts);
    const out: string[] = [];
    const seen = new Set<string>();
    const pushUnique = (label: string) => {
        if (!seen.has(label)) {
            seen.add(label);
            out.push(label);
        }
    };
    for (const part of parts) {
        if (part === 'Left Shift' || part === 'Right Shift') {
            pushUnique(set.has('Left Shift') && set.has('Right Shift') ? 'Shift' : (part === 'Left Shift' ? 'L-Shift' : 'R-Shift'));
        } else if (part === 'Left Control' || part === 'Right Control') {
            pushUnique(set.has('Left Control') && set.has('Right Control') ? 'Ctrl' : (part === 'Left Control' ? 'L-Ctrl' : 'R-Ctrl'));
        } else if (part === 'Left Alt' || part === 'Right Alt') {
            pushUnique(set.has('Left Alt') && set.has('Right Alt') ? 'Alt' : (part === 'Left Alt' ? 'L-Alt' : 'R-Alt'));
        } else {
            pushUnique(part);
        }
    }
    return out.join(' / ');
}

export function buildFlightGuideEntries(
    baseControls?: unknown,
    storage?: StorageLike,
    options?: { gameMode?: RealmGameMode },
): FlightGuideEntry[] {
    const merged = mergeControlSettings(baseControls, loadCustomControlOverrides(storage));
    const ref = new Map(controlReference(merged).map(e => [e.action, compactFlightGuideBinding(e.binding)]));
    const accel = ref.get('Accelerate') ?? '↑';
    const left = ref.get('Turn left') ?? '←';
    const right = ref.get('Turn right') ?? '→';
    const rev = ref.get('Reverse') ?? '↓';
    const inFfaMega = isFfaMegaRealmMode(options?.gameMode);

    const nearestTarget = ref.get('Nearest target') ?? 'R';
    const orbitalHarvest = ref.get('Orbital harvest') ?? 'G';
    const pointToTarget = ref.get('Point to target') ?? 'A';
    const boardShip = ref.get('Board ship') ?? 'B';
    const pilotStatus = ref.get('Pilot status') ?? 'P';
    const commandDial = ref.get('Command dial') ?? 'Q';

    return [
        { key: `${accel} ${left} ${right} ${rev}`, label: 'Fly & Steer Ship' },
        { key: ref.get('Fire primary') ?? 'Space', label: 'Fire Primary Weapons' },
        { key: ref.get('Fire secondary') ?? 'Left Shift', label: 'Fire Secondary' },
        { key: ref.get('Next secondary') ?? 'W', label: 'Cycle Secondary' },
        { key: `${ref.get('Next target') ?? 'Tab'} / ${nearestTarget}`, label: 'Cycle / Nearest Target' },
        { key: ref.get('Land') ?? 'L', label: 'Land on Targeted Planet' },
        {
            key: ref.get('Map') ?? 'M',
            label: inFfaMega ? 'Sol Mega-System Map' : 'Galaxy Starmap',
        },
        inFfaMega
            ? { key: orbitalHarvest, label: 'Orbital Planet Harvest' }
            : { key: ref.get('Hyperspace') ?? 'J', label: 'Hyperspace Jump' },
        { key: ref.get('Cloak device') ?? 'C', label: 'Toggle Cloak (uses fuel)' },
        { key: `${ref.get('Afterburner') ?? 'Z'} / ${pointToTarget}`, label: 'Afterburner / Point to Target' },
        { key: `${ref.get('Hail target') ?? 'Y'} / ${boardShip}`, label: 'Hail / Board Disabled Ship' },
        { key: `${ref.get('Small map') ?? 'H'} / ${pilotStatus}`, label: 'Minimap / Ship Info' },
        { key: commandDial, label: 'Tactical Command Dial' },
        { key: 'F2 / F3', label: 'Standings / Pilot Roster' },
        { key: 'F1', label: 'Toggle Flight Controls' },
    ];
}

export interface FlightGuideController {
    root: HTMLDivElement;
    visible: boolean;
    hintEmitted: boolean;
    setGameMode: (mode: RealmGameMode | undefined) => void;
    setVisible: (next: boolean) => void;
    toggle: () => void;
    refreshBindings: () => void;
    cleanup: () => void;
}

export const FlightGuideResource = new Resource<FlightGuideController>('FlightGuideResource');
export const FLIGHT_GUIDE_MODAL_ID = 'nova-flight-guide';

export function shouldToggleFlightGuide(
    event: Pick<KeyboardEvent, 'key' | 'code' | 'repeat' | 'defaultPrevented' | 'ctrlKey' | 'altKey' | 'metaKey'>,
    activeElement: Element | null,
    blocked: boolean,
): boolean {
    if (
        (event.key !== 'F1' && event.code !== 'F1')
        || event.repeat
        || event.defaultPrevented
        || event.ctrlKey
        || event.altKey
        || event.metaKey
        || blocked
    ) {
        return false;
    }
    return !isTextEntryTarget(activeElement);
}

/**
 * Authentic EV Nova `PICT 8524/8525/8526` (441x414) centered controls briefing
 * dialog opened on `[F1]`. Zero floating corner `?` Material FABs or web cards.
 */
function createFlightGuideController(options: {
    isBlocked?: () => boolean;
} = {}): FlightGuideController | undefined {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
        return undefined;
    }

    const isBlocked = options.isBlocked ?? (() => false);

    let activeGameMode: RealmGameMode | undefined;
    const chassis = createEvn8524DialogChassis('flightGuideDialog');
    const root = chassis.root;
    root.id = 'nova-flight-guide';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Flight Controls');

    chassis.titleEl.textContent = 'FLIGHT CONTROLS';

    const listEl = document.createElement('div');
    listEl.style.cssText = `
        display: flex;
        flex-direction: column;
        gap: 1px;
        flex: 1;
        font-family: ${CLASSIC_HUD_MONO_FONT};
        font-size: 10px;
        line-height: 14px;
    `;

    const footnote = document.createElement('div');
    footnote.textContent = 'Rebind keys anytime from the Start Menu in Set Prefs.';
    footnote.style.cssText = `
        margin-top: 4px;
        padding-top: 4px;
        border-top: 1px solid #2b2f38;
        font-family: ${CLASSIC_HUD_CSS.fontFamily};
        font-size: 10px;
        color: #8c8c94;
        text-align: center;
    `;
    chassis.bodyWell.append(listEl, footnote);

    const renderList = () => {
        listEl.replaceChildren();
        const entries = buildFlightGuideEntries(undefined, undefined, { gameMode: activeGameMode });
        for (const entry of entries) {
            const row = document.createElement('div');
            row.style.cssText = `
                display: grid;
                grid-template-columns: 116px 1fr;
                gap: 8px;
                align-items: center;
                padding: 1px 4px;
                border-bottom: 1px solid #16181e;
            `;
            const keySpan = document.createElement('span');
            keySpan.textContent = entry.key;
            keySpan.style.cssText = `
                color: #e8df7a;
                font-weight: 700;
                letter-spacing: 0.02em;
                white-space: nowrap;
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
            `;
            const labelSpan = document.createElement('span');
            labelSpan.textContent = entry.label;
            labelSpan.style.cssText = 'color: #e8e8e8; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
            row.append(keySpan, labelSpan);
            listEl.appendChild(row);
        }
    };
    renderList();

    const controller: FlightGuideController = {
        root,
        visible: false,
        hintEmitted: false,
        setGameMode(mode: RealmGameMode | undefined) {
            if (activeGameMode === mode) return;
            activeGameMode = mode;
            renderList();
        },
        setVisible(next: boolean) {
            if (controller.visible === next && root.style.display === (next ? 'block' : 'none')) {
                return;
            }
            controller.visible = next;
            root.style.display = next ? 'block' : 'none';
            if (next) {
                domModalManager.open({
                    id: FLIGHT_GUIDE_MODAL_ID,
                    element: root,
                    blockFlightKeys: false,
                    trapFocus: false,
                    onEscape: () => controller.setVisible(false),
                });
            } else {
                domModalManager.close(FLIGHT_GUIDE_MODAL_ID);
            }
        },
        toggle() {
            if (!controller.visible && isBlocked()) {
                return;
            }
            controller.setVisible(!controller.visible);
        },
        refreshBindings: renderList,
        cleanup() {
            domModalManager.close(FLIGHT_GUIDE_MODAL_ID);
            window.removeEventListener('keydown', onKeyDown, true);
            window.removeEventListener(CONTROLS_UPDATED_EVENT, renderList);
            root.remove();
        },
    };

    const doneBtn = createEvnRetailButton('Done', 62, () => {
        dismissFlightGuide();
        controller.setVisible(false);
    }, { datasetKey: 'flightGuideDone' });
    chassis.buttonTray.appendChild(doneBtn);
    document.body.appendChild(root);

    const onKeyDown = (event: KeyboardEvent) => {
        if (!shouldToggleFlightGuide(event, document.activeElement, isBlocked())) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        controller.toggle();
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener(CONTROLS_UPDATED_EVENT, renderList);

    return controller;
}

const FlightGuideAutoHintSystem = new System({
    name: 'FlightGuideAutoHintSystem',
    args: [
        PlayerShipSelector,
        PlayerStateComponent,
        TimeResource,
        Optional(FlightGuideResource),
        Optional(RealmModeResource),
        Optional(CommStatusBarResource),
    ] as const,
    step(_selector, playerState, time, guide, realmMode, commBar) {
        if (!guide) {
            return;
        }
        guide.setGameMode(realmMode ?? playerState.gameMode);
        if (guide.hintEmitted) {
            return;
        }
        guide.hintEmitted = true;
        if (shouldAutoShowFlightGuide({ kills: playerState.kills })) {
            commBar?.showNotice(FLIGHT_GUIDE_HINT_TEXT, time.time, 6_000, COMM_COLOR_WARNING);
        }
    },
});

const FlightGuideVisibilitySystem = new System({
    name: 'FlightGuideVisibilitySystem',
    args: [
        SingletonComponent,
        GetWorld,
        Optional(FlightGuideResource),
    ] as const,
    step(_singleton, world, guide) {
        if (!guide) return;
        if (guide.visible && hasOpenPixiModal(world)) {
            guide.setVisible(false);
        }
    },
});

const FlightGuideToggleSystem = new System({
    name: 'FlightGuideToggleSystem',
    events: [ToggleFlightGuideEvent],
    args: [
        ToggleFlightGuideEvent,
        SingletonComponent,
        Optional(FlightGuideResource),
    ] as const,
    step(_event, _singleton, guide) {
        guide?.toggle();
    },
});

export const FlightGuidePlugin: Plugin = {
    name: 'FlightGuidePlugin',
    build(world) {
        const isBlocked = () => {
            if (hasOpenPixiModal(world)) {
                return true;
            }
            if (domModalManager.hasOpenModal()) {
                const top = domModalManager.top();
                if (!top || top.id !== FLIGHT_GUIDE_MODAL_ID) {
                    return true;
                }
            }
            return false;
        };
        const controller = createFlightGuideController({ isBlocked });
        if (controller) {
            world.resources.set(FlightGuideResource, controller);
        }
        world.addSystem(FlightGuideVisibilitySystem);
        world.addSystem(FlightGuideAutoHintSystem);
        world.addSystem(FlightGuideToggleSystem);
    },
    remove(world) {
        world.removeSystem(FlightGuideToggleSystem);
        world.removeSystem(FlightGuideVisibilitySystem);
        world.removeSystem(FlightGuideAutoHintSystem);
        const controller = world.resources.get(FlightGuideResource);
        controller?.cleanup();
        world.resources.delete(FlightGuideResource);
    },
};

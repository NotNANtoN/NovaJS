import type { PlayerState } from '../nova_plugin/player_state';
import { ensureStartMenuStyles } from './start_menu_styles';

export type CompatibilityProfileName = 'classic' | 'modern';

export interface ControlReferenceEntry {
    key?: string;
    action: string;
    binding: string;
}

export const CONTROL_LABELS: Readonly<Record<string, string>> = {
    accelerate: 'Accelerate',
    reverse: 'Reverse',
    turnLeft: 'Turn left',
    turnRight: 'Turn right',
    firePrimary: 'Fire primary',
    fireSecondary: 'Fire secondary',
    nextTarget: 'Next target',
    nearestTarget: 'Nearest target',
    pointTo: 'Point to target',
    nextSecondary: 'Next secondary',
    resetSecondary: 'Clear secondary',
    afterburner: 'Afterburner',
    harvest: 'Orbital harvest',
    radialMenu: 'Command dial',
    hail: 'Hail target',
    board: 'Board ship',
    map: 'Map',
    smallMap: 'Small map',
    hyperjump: 'Hyperspace',
    cloak: 'Cloak device',
    land: 'Land',
    depart: 'Depart',
    properties: 'Pilot status',
    missions: 'Mission status',
    fullscreen: 'Fullscreen',
    volumeUp: 'Volume up',
    volumeDown: 'Volume down',
    attack: 'Focus fire on target',
    defend: 'Defend flagship',
    formation: 'Cycle formation',
    holdPosition: 'Hold position',
};

const DEFAULT_CONTROL_CODES: Readonly<Record<string, unknown>> = {
    accelerate: 'ArrowUp',
    reverse: 'ArrowDown',
    turnLeft: 'ArrowLeft',
    turnRight: 'ArrowRight',
    firePrimary: 'Space',
    fireSecondary: ['ShiftLeft', 'ControlLeft', 'ShiftRight', 'ControlRight'],
    nextTarget: 'Tab',
    nearestTarget: 'KeyR',
    pointTo: 'KeyA',
    nextSecondary: 'KeyW',
    resetSecondary: 'KeyS',
    afterburner: 'KeyZ',
    harvest: 'KeyG',
    radialMenu: 'KeyQ',
    hail: 'KeyY',
    board: 'KeyB',
    map: 'KeyM',
    smallMap: 'KeyH',
    hyperjump: 'KeyJ',
    cloak: 'KeyC',
    land: 'KeyL',
    depart: ['Escape', 'KeyD'],
    properties: 'KeyP',
    missions: 'KeyI',
    fullscreen: 'Enter',
    volumeUp: 'Equal',
    volumeDown: 'Minus',
    attack: 'KeyF',
    defend: ['KeyD', 'KeyE'],
    formation: 'KeyK',
    holdPosition: 'KeyV',
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
    ArrowUp: '↑',
    ArrowDown: '↓',
    ArrowLeft: '←',
    ArrowRight: '→',
    Space: 'Space',
    ControlLeft: 'Left Control',
    ControlRight: 'Right Control',
    ShiftLeft: 'Left Shift',
    ShiftRight: 'Right Shift',
    AltLeft: 'Left Option/Alt',
    AltRight: 'Right Option/Alt',
    Equal: '+',
    Minus: '−',
    Backquote: '`',
    Escape: 'Escape',
    Tab: 'Tab',
    Enter: 'Enter',
};

export function humanizeKey(code: string): string {
    if (KEY_ALIASES[code]) {
        return KEY_ALIASES[code];
    }
    if (/^(Key|Digit)/.test(code)) {
        return code.replace(/^(Key|Digit)/, '');
    }
    return code.replace(/([a-z])([A-Z])/g, '$1 $2');
}

function formatControlInput(value: unknown): string | undefined {
    if (typeof value === 'string') {
        return humanizeKey(value);
    }
    if (Array.isArray(value)) {
        const bindings = value
            .map(formatControlInput)
            .filter((binding): binding is string => binding !== undefined);
        return bindings.length > 0 ? bindings.join(' / ') : undefined;
    }
    if (value && typeof value === 'object'
        && typeof (value as { key?: unknown }).key === 'string') {
        const key = humanizeKey((value as { key: string }).key);
        const modifiers = (value as { modifiers?: unknown }).modifiers;
        if (!Array.isArray(modifiers)) {
            return key;
        }
        const prefix = modifiers
            .filter((modifier): modifier is string => typeof modifier === 'string')
            .map(humanizeKey);
        return [...prefix, key].join('+');
    }
    return undefined;
}

export function controlReference(controls: unknown): ControlReferenceEntry[] {
    const configured = controls && typeof controls === 'object'
        && !Array.isArray(controls)
        ? controls as Record<string, unknown>
        : {};
    return Object.entries(CONTROL_LABELS).map(([key, action]) => ({
        key,
        action,
        binding: formatControlInput(
            configured[key] ?? DEFAULT_CONTROL_CODES[key],
        ) ?? 'Unbound',
    }));
}

export function shouldArchivePilot(
    state: PlayerState | undefined,
    currentIsNew: boolean,
    savedAt: number | undefined,
): boolean {
    if (state === undefined) {
        return false;
    }
    return !currentIsNew || savedAt !== undefined;
}

export function canEnterShip(
    state: PlayerState | undefined,
): state is PlayerState {
    if (state === undefined) {
        return false;
    }
    try {
        return state.diedAt === undefined;
    } catch {
        return false;
    }
}

export function makeThemedButton(text: string, extraClass?: string): HTMLButtonElement {
    ensureStartMenuStyles();
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.className = extraClass ? `nova-btn ${extraClass}` : 'nova-btn';
    return button;
}

export function containDialogFocus(
    dialog: HTMLElement,
    onEscape: () => void,
    primary?: HTMLElement,
): () => void {
    const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onEscape();
            return;
        }
        if (event.key === 'Enter' && primary
            && event.target instanceof HTMLElement
            && !event.target.closest('a, button, input, select, textarea')) {
            event.preventDefault();
            primary.click();
            return;
        }
        if (event.key !== 'Tab') {
            return;
        }
        const focusable = [...dialog.querySelectorAll<HTMLElement>(
            'a[href]:not([tabindex="-1"]), '
            + 'button:not([disabled]):not([tabindex="-1"]), '
            + 'input:not([disabled]):not([tabindex="-1"]), '
            + 'select:not([disabled]):not([tabindex="-1"]), '
            + 'textarea:not([disabled]):not([tabindex="-1"]), '
            + '[tabindex]:not([tabindex="-1"])',
        )].filter(element =>
            element.offsetParent !== null
            && (!element.hasAttribute('tabindex') || element.tabIndex >= 0));
        if (focusable.length === 0) {
            event.preventDefault();
            dialog.focus();
            return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    };
    dialog.addEventListener('keydown', onKeyDown);
    return () => dialog.removeEventListener('keydown', onKeyDown);
}

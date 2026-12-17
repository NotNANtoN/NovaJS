/**
 * Unified DOM modal stack manager.
 *
 * Governs z-index stacking, Escape closing (topmost modal first), Tab focus
 * trapping, Enter confirmation, and flight-control keyboard isolation so keys
 * such as Space, Arrow*, L, M, P, I, or Escape never leak into KeyboardPlugin
 * while a DOM modal is open.
 */

export interface DomModalEntry {
    readonly id: string;
    readonly element: HTMLElement;
    readonly onEscape?: () => void;
    readonly onEnter?: () => void;
    readonly onKeyDown?: (event: KeyboardEvent) => boolean | void;
    /** Trap Tab focus within `element` (default true). */
    readonly trapFocus?: boolean;
    /** Block keyboard events from reaching document/flight controls (default true). */
    readonly blockFlightKeys?: boolean;
    /** Optional base z-index override (e.g., Escape menu / Debug drawer). */
    readonly zIndex?: number;
}

const FOCUSABLE_SELECTOR =
    'a[href], button:not([disabled]), input:not([disabled]), '
    + 'select:not([disabled]), textarea:not([disabled]), '
    + '[tabindex]:not([tabindex="-1"])';

const BASE_Z_INDEX = 1100;
const Z_INDEX_STEP = 10;

function isInteractiveTarget(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    if (!el) return false;
    if (typeof el.closest === 'function') {
        return Boolean(el.closest('a, button, input, select, textarea'));
    }
    const tag = el.tagName;
    return tag === 'A' || tag === 'BUTTON' || tag === 'INPUT'
        || tag === 'SELECT' || tag === 'TEXTAREA';
}

function isTextEntryTarget(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
        || Boolean(el.isContentEditable);
}

export class DomModalManager {
    private readonly stack: DomModalEntry[] = [];
    private listenersInstalled = false;
    private readonly previousFocus = new Map<string, HTMLElement | null>();

    private readonly handleKeyDown = (event: KeyboardEvent) => {
        const top = this.top();
        if (!top) return;

        const blockFlight = top.blockFlightKeys !== false;

        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            top.onEscape?.();
            return;
        }

        if (event.key === 'Tab' && top.trapFocus !== false && blockFlight) {
            this.trapTab(top.element, event);
            if (blockFlight) {
                event.stopPropagation();
            }
            return;
        }

        if (top.onKeyDown) {
            const handled = top.onKeyDown(event);
            if (handled) {
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation();
                return;
            }
        }

        if (event.key === 'Enter' && top.onEnter && !isInteractiveTarget(event.target)) {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            top.onEnter();
            return;
        }

        // Prevent gameplay keys from reaching KeyboardPlugin on `document`.
        if (blockFlight) {
            // Allow typing inside inputs/textareas/selects without default prevention,
            // while still stopping propagation before document listeners see it.
            if (!isTextEntryTarget(event.target) && (
                event.key === ' '
                || event.key === 'ArrowUp'
                || event.key === 'ArrowDown'
                || event.key === 'ArrowLeft'
                || event.key === 'ArrowRight'
            )) {
                event.preventDefault();
            }
            event.stopPropagation();
        }
    };

    private readonly handleKeyUpOrPress = (event: KeyboardEvent) => {
        const top = this.top();
        if (!top) return;
        if (top.blockFlightKeys !== false) {
            event.stopPropagation();
        }
    };

    private ensureListeners(): void {
        if (this.listenersInstalled || typeof window === 'undefined') {
            return;
        }
        window.addEventListener('keydown', this.handleKeyDown, true);
        window.addEventListener('keyup', this.handleKeyUpOrPress, true);
        window.addEventListener('keypress', this.handleKeyUpOrPress, true);
        this.listenersInstalled = true;
    }

    private detachListenersIfEmpty(): void {
        if (!this.listenersInstalled || this.stack.length > 0 || typeof window === 'undefined') {
            return;
        }
        window.removeEventListener('keydown', this.handleKeyDown, true);
        window.removeEventListener('keyup', this.handleKeyUpOrPress, true);
        window.removeEventListener('keypress', this.handleKeyUpOrPress, true);
        this.listenersInstalled = false;
    }

    private trapTab(container: HTMLElement, event: KeyboardEvent): void {
        if (typeof document === 'undefined' || typeof container.querySelectorAll !== 'function') {
            return;
        }
        const focusable = [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
            .filter(el => el.offsetParent !== null);
        if (focusable.length === 0) {
            event.preventDefault();
            container.focus?.();
            return;
        }
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (!active || !container.contains?.(active)) {
            event.preventDefault();
            (event.shiftKey ? last : first).focus?.();
            return;
        }
        if (event.shiftKey && active === first) {
            event.preventDefault();
            last.focus?.();
        } else if (!event.shiftKey && active === last) {
            event.preventDefault();
            first.focus?.();
        }
    }

    private syncZIndices(): void {
        for (let i = 0; i < this.stack.length; i++) {
            const entry = this.stack[i]!;
            const z = entry.zIndex ?? (BASE_Z_INDEX + i * Z_INDEX_STEP);
            entry.element.style.zIndex = String(z);
        }
    }

    open(entry: DomModalEntry): void {
        this.ensureListeners();
        const existingIndex = this.stack.findIndex(item => item.id === entry.id);
        if (existingIndex >= 0) {
            this.stack.splice(existingIndex, 1);
        } else if (typeof document !== 'undefined') {
            this.previousFocus.set(
                entry.id,
                (document.activeElement as HTMLElement | null) ?? null,
            );
        }
        this.stack.push(entry);
        this.syncZIndices();
    }

    close(id: string): void {
        const index = this.stack.findIndex(item => item.id === id);
        if (index < 0) return;
        this.stack.splice(index, 1);
        this.syncZIndices();
        const previous = this.previousFocus.get(id);
        this.previousFocus.delete(id);
        if (this.stack.length === 0) {
            this.detachListenersIfEmpty();
            if (typeof document !== 'undefined') {
                const active = document.activeElement as HTMLElement | null;
                active?.blur?.();
            }
        } else if (previous && previous.isConnected) {
            previous.focus?.();
        }
    }

    top(): DomModalEntry | undefined {
        return this.stack[this.stack.length - 1];
    }

    hasOpenModal(): boolean {
        return this.stack.length > 0;
    }

    isBlockingFlightKeys(): boolean {
        return this.stack.some(entry => entry.blockFlightKeys !== false);
    }

    size(): number {
        return this.stack.length;
    }

    isOpen(id: string): boolean {
        return this.stack.some(entry => entry.id === id);
    }

    clear(): void {
        this.stack.length = 0;
        this.previousFocus.clear();
        this.detachListenersIfEmpty();
    }
}

export const domModalManager = new DomModalManager();

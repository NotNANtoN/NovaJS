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
    readonly element?: HTMLElement;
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

export function isTextEntryTarget(target: EventTarget | null | undefined): boolean {
    const el = target as HTMLElement | null | undefined;
    if (!el) return false;
    const tag = el.tagName?.toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        return true;
    }
    if (el.isContentEditable) {
        return true;
    }
    const attr = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null;
    return attr === '' || attr === 'true' || attr === 'plaintext-only';
}

function containsTarget(element: HTMLElement, target: EventTarget | null): boolean {
    if (!target) return false;
    if (element === target) return true;
    if (typeof Node !== 'undefined' && !(target instanceof Node)) return false;
    return typeof element.contains === 'function' && element.contains(target as Node);
}

export class DomModalManager {
    private readonly stack: DomModalEntry[] = [];
    private listenersInstalled = false;
    private readonly previousFocus = new Map<string, HTMLElement | null>();
    private readonly bubbleBlockers = new Map<
        string,
        { element: HTMLElement; handler: (event: KeyboardEvent) => void }
    >();

    private isTargetInOpenModal(target: EventTarget | null): boolean {
        return this.stack.some(entry => entry.element ? containsTarget(entry.element, target) : false);
    }

    private attachBubbleBlocker(entry: DomModalEntry): void {
        this.detachBubbleBlocker(entry.id);
        if (!entry.element) return;
        const handler = (event: KeyboardEvent) => {
            if (this.isBlockingFlightKeys()) {
                event.stopPropagation();
            }
        };
        entry.element.addEventListener('keydown', handler, false);
        entry.element.addEventListener('keypress', handler, false);
        this.bubbleBlockers.set(entry.id, { element: entry.element, handler });
    }

    private detachBubbleBlocker(id: string): void {
        const existing = this.bubbleBlockers.get(id);
        if (!existing) return;
        existing.element.removeEventListener('keydown', existing.handler, false);
        existing.element.removeEventListener('keypress', existing.handler, false);
        this.bubbleBlockers.delete(id);
    }

    private readonly handleKeyDown = (event: KeyboardEvent) => {
        const top = this.top();
        if (!top) return;

        const blockFlight = this.isBlockingFlightKeys();

        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            if (!event.repeat) {
                top.onEscape?.();
            }
            return;
        }

        if (event.key === 'Tab' && top.trapFocus !== false && blockFlight && top.element) {
            this.trapTab(top.element, event);
            event.stopPropagation();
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
            if (!event.repeat) {
                top.onEnter();
            }
            return;
        }

        // Prevent gameplay keys from reaching KeyboardPlugin on `document`.
        // When event.target is inside an open modal, let descendant listeners
        // (such as text inputs handling Enter-to-send) fire first; the modal
        // root's bubble-phase listener stops propagation before `document`.
        if (blockFlight) {
            if (!isTextEntryTarget(event.target) && (
                (event.key === ' ' && !isInteractiveTarget(event.target))
                || event.key === 'ArrowUp'
                || event.key === 'ArrowDown'
                || event.key === 'ArrowLeft'
                || event.key === 'ArrowRight'
            )) {
                event.preventDefault();
            }
            if (!this.isTargetInOpenModal(event.target)) {
                event.stopPropagation();
            }
        }
    };

    private readonly handleKeyPress = (event: KeyboardEvent) => {
        const top = this.top();
        if (!top) return;
        if (this.isBlockingFlightKeys() && !this.isTargetInOpenModal(event.target)) {
            event.stopPropagation();
        }
    };

    private ensureListeners(): void {
        if (this.listenersInstalled || typeof window === 'undefined') {
            return;
        }
        window.addEventListener('keydown', this.handleKeyDown, true);
        window.addEventListener('keypress', this.handleKeyPress, true);
        this.listenersInstalled = true;
    }

    private detachListenersIfEmpty(): void {
        if (!this.listenersInstalled || this.stack.length > 0 || typeof window === 'undefined') {
            return;
        }
        window.removeEventListener('keydown', this.handleKeyDown, true);
        window.removeEventListener('keypress', this.handleKeyPress, true);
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
            if (!entry.element) continue;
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
        this.attachBubbleBlocker(entry);
        this.syncZIndices();
    }

    close(id: string): void {
        const index = this.stack.findIndex(item => item.id === id);
        if (index < 0) return;
        this.stack.splice(index, 1);
        this.detachBubbleBlocker(id);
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
        for (const id of [...this.bubbleBlockers.keys()]) {
            this.detachBubbleBlocker(id);
        }
        this.stack.length = 0;
        this.previousFocus.clear();
        this.detachListenersIfEmpty();
    }
}

export const domModalManager = new DomModalManager();

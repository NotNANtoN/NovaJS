import { firstValueFrom, Observable, Subject } from 'rxjs';
import { artworkUrl } from '../client/artwork_url';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent, getActiveControls } from '../nova_plugin/controls_plugin';
import { MenuControls } from '../spaceport/menu_controls';
import { domModalManager, isTextEntryTarget } from './dom_modal_manager';
import { ensureDomUiStyles } from './dom_ui_styles';

export type DomChild = Node | HTMLElement | string | undefined | false | null;

export type DomModalSize = 'sm' | 'md' | 'lg' | 'xl';

export function isDomAvailable(): boolean {
    return typeof document !== 'undefined' && Boolean(document.body);
}

export function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    props: Partial<HTMLElementTagNameMap[K]> & {
        className?: string;
        dataset?: Record<string, string>;
        attrs?: Record<string, string>;
    } = {},
    ...children: DomChild[]
): HTMLElementTagNameMap[K] {
    const element = document.createElement(tag);
    const { dataset, attrs, ...rest } = props;
    Object.assign(element, rest);
    if (dataset) {
        for (const [k, v] of Object.entries(dataset)) {
            element.dataset[k] = v;
        }
    }
    if (attrs) {
        for (const [k, v] of Object.entries(attrs)) {
            element.setAttribute(k, v);
        }
    }
    for (const child of children) {
        if (child === undefined || child === false || child === null) continue;
        element.append(child as Node | string);
    }
    return element;
}

export interface UiButtonOptions {
    variant?: 'primary' | 'secondary' | 'danger';
    onClick?: (event: MouseEvent) => void;
    disabled?: boolean;
    title?: string;
    testId?: string;
    className?: string;
}

export function makeUiButton(
    label: string,
    options: UiButtonOptions = {},
): HTMLButtonElement {
    const classes = ['nova-ui-btn'];
    if (options.variant === 'secondary') classes.push('is-secondary');
    if (options.variant === 'danger') classes.push('is-danger');
    if (options.className) classes.push(options.className);
    const button = el('button', {
        type: 'button',
        textContent: label,
        className: classes.join(' '),
        disabled: Boolean(options.disabled),
        ...(options.title ? { title: options.title } : {}),
        ...(options.testId ? { dataset: { testId: options.testId } } : {}),
    });
    if (options.onClick) {
        button.addEventListener('click', event => {
            if (!button.disabled) {
                options.onClick?.(event);
            }
        });
    }
    return button;
}

export function makeArtImage(
    pictId: string | undefined,
    alt: string,
    className = 'nova-ui-preview-art',
): HTMLImageElement | undefined {
    if (!pictId || pictId === 'default' || !isDomAvailable()) {
        return undefined;
    }
    const img = el('img', {
        alt,
        className,
        src: artworkUrl('PictImage', pictId),
    });
    img.loading = 'lazy';
    img.addEventListener('error', () => {
        img.style.display = 'none';
    });
    return img;
}

export function setElementVisible(element: HTMLElement | undefined, visible: boolean): void {
    if (!element) return;
    element.style.display = visible ? '' : 'none';
}

function isVisibleAndEnabled(element: HTMLElement): boolean {
    if ((element as HTMLButtonElement).disabled || element.hasAttribute?.('disabled')) {
        return false;
    }
    let node: HTMLElement | null = element;
    while (node) {
        if (node.hidden || node.style?.display === 'none' || node.classList?.contains('is-hidden')) {
            return false;
        }
        node = node.parentElement;
    }
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        const computed = window.getComputedStyle(element);
        if (computed.display === 'none' || computed.visibility === 'hidden') {
            return false;
        }
    }
    return true;
}

const FORBIDDEN_UNLISTED_MODIFIERS = ['Control', 'Alt', 'Meta'] as const;
const REPEATABLE_MODAL_ACTIONS = new Set<string>(['up', 'down', 'left', 'right']);

function hasEventModifier(event: KeyboardEvent, modifier: string): boolean {
    if (typeof event.getModifierState === 'function') {
        return event.getModifierState(modifier);
    }
    if (modifier === 'Shift') return Boolean(event.shiftKey);
    if (modifier === 'Control') return Boolean(event.ctrlKey);
    if (modifier === 'Alt') return Boolean(event.altKey);
    if (modifier === 'Meta') return Boolean(event.metaKey);
    return false;
}

export function eventModifiersMatch(event: KeyboardEvent, modifiers: readonly string[]): boolean {
    for (const modifier of modifiers) {
        if (!hasEventModifier(event, modifier)) {
            return false;
        }
    }
    for (const modifier of FORBIDDEN_UNLISTED_MODIFIERS) {
        if (!modifiers.includes(modifier) && hasEventModifier(event, modifier)) {
            return false;
        }
    }
    return true;
}

export interface CompatContainer {
    visible: boolean;
    label: string;
    position: {
        x: number;
        y: number;
        set(x: number, y: number): void;
    };
    parent: { removeChild(child: unknown): void } | null;
}

let nextModalId = 1;

export interface DomModalShellOptions {
    title?: string;
    subtitle?: string;
    size?: DomModalSize;
    role?: 'dialog' | 'alertdialog';
    showCloseButton?: boolean;
    closeOnBackdropClick?: boolean;
    testId?: string;
}

/**
 * Headless-safe base class for all DOM modals in Spaceport & Flight.
 *
 * Mirrors the Menu<T> lifecycle (`buildPromise`, `built`, `show(input)`,
 * `done()`, `controls`, `suspendControls()`, `resumeControls()`) and provides
 * a lightweight `container` shim (`visible`, `position.set()`) so ECS plugins
 * and existing tests interact seamlessly without any PixiJS display objects.
 */
export abstract class DomModal<T> {
    readonly modalId: string;
    readonly container: CompatContainer;
    readonly buildPromise: Promise<void>;
    built = false;

    protected controls: MenuControls;
    protected input!: T;
    private readonly results = new Subject<T>();
    private _visible = false;

    protected backdrop?: HTMLDivElement;
    protected dialogEl?: HTMLElement;
    protected headerEl?: HTMLDivElement;
    protected titleEl?: HTMLHeadingElement;
    protected subtitleEl?: HTMLParagraphElement;
    protected headerMetaEl?: HTMLDivElement;
    protected bodyEl?: HTMLDivElement;
    protected statusEl?: HTMLDivElement;
    protected footerEl?: HTMLDivElement;

    private readonly shellOptions: DomModalShellOptions;

    constructor(
        protected gameData: GameData,
        controlEvents: Observable<ControlEvent>,
        options: DomModalShellOptions = {},
    ) {
        this.modalId = `nova-modal-${nextModalId++}`;
        this.shellOptions = options;
        this.controls = new MenuControls(controlEvents);

        const pos = {
            x: 0,
            y: 0,
            set(x: number, y: number) {
                this.x = x;
                this.y = y;
            },
        };
        const compat: CompatContainer = {
            visible: false,
            label: options.testId ?? this.modalId,
            position: pos,
            parent: null,
        };
        Object.defineProperty(compat, 'visible', {
            configurable: true,
            enumerable: true,
            get: () => this._visible,
            set: (val: boolean) => { this.setVisible(val); },
        });
        this.container = compat;

        this.initDomShell();
        this.buildPromise = this.doBuild();
    }

    get visible(): boolean {
        return this._visible;
    }

    get rootElement(): HTMLElement | undefined {
        return this.backdrop;
    }

    private initDomShell(): void {
        if (!isDomAvailable()) {
            return;
        }
        ensureDomUiStyles();
        const sizeClass = `size-${this.shellOptions.size ?? 'md'}`;
        const headingId = `${this.modalId}-title`;

        this.titleEl = el('h2', {
            id: headingId,
            className: 'nova-ui-title',
            textContent: this.shellOptions.title ?? '',
        });
        this.subtitleEl = el('p', {
            className: 'nova-ui-subtitle',
            textContent: this.shellOptions.subtitle ?? '',
        });
        if (!this.shellOptions.subtitle) {
            this.subtitleEl.style.display = 'none';
        }
        this.headerMetaEl = el('div', { className: 'nova-ui-header-meta' });

        const headerChildren: DomChild[] = [
            el('div', { className: 'nova-ui-header-titles' }, this.titleEl, this.subtitleEl),
            this.headerMetaEl,
        ];
        if (this.shellOptions.showCloseButton !== false) {
            const closeBtn = el('button', {
                type: 'button',
                className: 'nova-ui-close',
                textContent: '✕',
                title: 'Close (Esc)',
                attrs: { 'aria-label': 'Close' },
            });
            closeBtn.addEventListener('click', () => this.onEscape());
            headerChildren.push(closeBtn);
        }

        this.headerEl = el('div', { className: 'nova-ui-header' }, ...headerChildren);
        this.bodyEl = el('div', { className: 'nova-ui-body' });
        this.statusEl = el('div', { className: 'nova-ui-status', attrs: { role: 'status' } });
        this.footerEl = el('div', { className: 'nova-ui-footer' });

        this.dialogEl = el('section', {
            className: `nova-ui-dialog ${sizeClass}`,
            tabIndex: -1,
            attrs: {
                role: this.shellOptions.role ?? 'dialog',
                'aria-modal': 'true',
                'aria-labelledby': headingId,
            },
            ...(this.shellOptions.testId
                ? { dataset: { novaDialog: this.shellOptions.testId } }
                : {}),
        }, this.headerEl, this.bodyEl, this.statusEl, this.footerEl);

        this.backdrop = el('div', {
            className: 'nova-ui-backdrop is-hidden',
            dataset: { novaModalId: this.modalId },
        }, this.dialogEl);

        if (this.shellOptions.closeOnBackdropClick) {
            this.backdrop.addEventListener('click', event => {
                if (event.target === this.backdrop) {
                    this.onEscape();
                }
            });
        }
    }

    protected setTitle(title: string, subtitle?: string): void {
        if (this.titleEl) {
            this.titleEl.textContent = title;
        }
        if (this.subtitleEl && subtitle !== undefined) {
            this.subtitleEl.textContent = subtitle;
            this.subtitleEl.style.display = subtitle ? '' : 'none';
        }
    }

    protected setHeaderMeta(text: string): void {
        if (this.headerMetaEl) {
            this.headerMetaEl.textContent = text;
        }
    }

    protected setStatus(text: string, tone: 'default' | 'error' | 'success' = 'default'): void {
        if (!this.statusEl) return;
        this.statusEl.textContent = text;
        this.statusEl.classList.toggle('is-error', tone === 'error');
        this.statusEl.classList.toggle('is-success', tone === 'success');
    }

    protected setVisible(visible: boolean): void {
        this._visible = visible;
        if (!this.backdrop || !isDomAvailable()) {
            if (!visible) domModalManager.close(this.modalId);
            return;
        }
        if (visible) {
            if (!this.backdrop.isConnected) {
                document.body.appendChild(this.backdrop);
            }
            this.backdrop.classList.remove('is-hidden');
            this.backdrop.style.display = 'flex';
            if (!domModalManager.isOpen(this.modalId)) {
                domModalManager.open({
                    id: this.modalId,
                    element: this.backdrop,
                    onEscape: () => this.onEscape(),
                    onEnter: () => this.onEnter(),
                    onKeyDown: event => this.onModalKeyDown(event),
                });
            }
            this.focusInitialElement();
        } else {
            this.backdrop.classList.add('is-hidden');
            this.backdrop.style.display = 'none';
            domModalManager.close(this.modalId);
        }
    }

    protected focusInitialElement(): void {
        if (!this.dialogEl) return;
        const candidates = this.dialogEl.querySelectorAll<HTMLElement>('[data-autofocus]');
        for (const candidate of candidates) {
            if (isVisibleAndEnabled(candidate)) {
                candidate.focus?.();
                return;
            }
        }
        this.dialogEl.focus?.();
    }

    protected onEscape(): void {
        this.done();
    }

    protected onEnter(): void {
        // Subclasses may override for default primary confirmation.
    }

    protected onModalKeyDown(event: KeyboardEvent): boolean | void {
        if (!this.controls.isBound) {
            return false;
        }
        if (isTextEntryTarget(event.target)) {
            return false;
        }
        if (event.key === 'Enter' || event.key === 'Escape') {
            return false;
        }
        const possibleActions = getActiveControls().get(event.code);
        if (!possibleActions) {
            return false;
        }
        for (const { action, modifiers } of possibleActions) {
            if (!eventModifiersMatch(event, modifiers)) {
                continue;
            }
            const handler = this.controls.controls[action];
            if (handler) {
                if (!event.repeat || REPEATABLE_MODAL_ACTIONS.has(action)) {
                    handler();
                }
                return true;
            }
        }
        return false;
    }

    private async doBuild(): Promise<void> {
        await this.build();
        this.built = true;
    }

    protected async build(): Promise<void> {}

    suspendControls(): void {
        this.controls.unbind();
    }

    resumeControls(): void {
        this.controls.bind();
    }

    protected setInput(input: T): void {
        this.input = input;
    }

    async show(input: T): Promise<T> {
        this.setInput(input);
        this.setVisible(true);
        this.controls.bind();
        try {
            return await firstValueFrom(this.results);
        } finally {
            this.setVisible(false);
            this.controls.unbind();
        }
    }

    protected done(): void {
        this.results.next(this.input);
    }

    dispose(): void {
        this.setVisible(false);
        this.controls.unbind();
        this.backdrop?.remove();
    }
}

/**
 * Lightweight headless DOM test harness for unit-testing DOM UI components
 * without jsdom or copy-pasting FakeElement classes across test files.
 */

export type FakeListener = (event: any) => void;

interface ListenerEntry {
    callback: FakeListener;
    capture: boolean;
    once: boolean;
}

function toCamelCase(attr: string): string {
    return attr.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

function toKebabCase(prop: string): string {
    return prop.replace(/[A-Z]/g, ch => `-${ch.toLowerCase()}`);
}

class FakeClassList {
    private readonly classes = new Set<string>();

    constructor(private readonly owner: FakeElement) {}

    syncFromString(value: string): void {
        this.classes.clear();
        for (const token of value.split(/\s+/)) {
            if (token) this.classes.add(token);
        }
    }

    toString(): string {
        return [...this.classes].join(' ');
    }

    add(...tokens: string[]): void {
        for (const token of tokens) {
            if (token) this.classes.add(token);
        }
        this.owner._syncClassAttr();
    }

    remove(...tokens: string[]): void {
        for (const token of tokens) {
            this.classes.delete(token);
        }
        this.owner._syncClassAttr();
    }

    toggle(token: string, force?: boolean): boolean {
        const shouldHave = force !== undefined ? force : !this.classes.has(token);
        if (shouldHave) this.classes.add(token);
        else this.classes.delete(token);
        this.owner._syncClassAttr();
        return shouldHave;
    }

    contains(token: string): boolean {
        return this.classes.has(token);
    }
}

export class FakeElement {
    readonly tagName: string;
    readonly style: Record<string, string> & { cssText: string };
    readonly attributes = new Map<string, string>();
    readonly listeners: Record<string, FakeListener[]> = {};
    private readonly listenerEntries = new Map<string, ListenerEntry[]>();
    readonly classList: FakeClassList;
    readonly dataset: Record<string, string>;
    children: FakeElement[] = [];
    parentElement: FakeElement | null = null;
    private rawText = '';
    private _innerHTML = '';
    id = '';
    value = '';
    type = '';
    disabled = false;
    checked = false;
    selected = false;
    tabIndex = -1;
    title = '';
    alt = '';
    src = '';
    href = '';
    placeholder = '';
    autocomplete = '';
    maxLength = -1;
    min = '';
    max = '';
    step = '';
    htmlFor = '';
    loading = '';
    isContentEditable = false;
    ownerDocument: FakeDocument | null = null;
    [key: string]: any;

    constructor(tag: string, ownerDocument: FakeDocument | null = null) {
        this.tagName = tag.toUpperCase();
        this.ownerDocument = ownerDocument;
        this.classList = new FakeClassList(this);

        let cssText = '';
        const styleTarget: Record<string, string> = {};
        this.style = new Proxy(styleTarget, {
            get(target, prop) {
                if (prop === 'cssText') return cssText;
                return target[String(prop)] ?? '';
            },
            set(target, prop, val) {
                const str = val == null ? '' : String(val);
                if (prop === 'cssText') {
                    cssText = str;
                    for (const part of str.split(';')) {
                        const colon = part.indexOf(':');
                        if (colon > 0) {
                            const key = toCamelCase(part.slice(0, colon).trim());
                            const value = part.slice(colon + 1).trim();
                            if (key) target[key] = value;
                        }
                    }
                    return true;
                }
                target[String(prop)] = str;
                return true;
            },
        }) as Record<string, string> & { cssText: string };

        this.dataset = new Proxy({} as Record<string, string>, {
            get: (_, prop) => {
                if (typeof prop !== 'string') return undefined;
                return this.attributes.get(`data-${toKebabCase(prop)}`);
            },
            set: (_, prop, val) => {
                if (typeof prop === 'string') {
                    this.attributes.set(`data-${toKebabCase(prop)}`, String(val));
                }
                return true;
            },
            deleteProperty: (_, prop) => {
                if (typeof prop === 'string') {
                    this.attributes.delete(`data-${toKebabCase(prop)}`);
                }
                return true;
            },
            has: (_, prop) => {
                if (typeof prop !== 'string') return false;
                return this.attributes.has(`data-${toKebabCase(prop)}`);
            },
        });
    }

    _syncClassAttr(): void {
        const str = this.classList.toString();
        if (str) this.attributes.set('class', str);
        else this.attributes.delete('class');
    }

    get className(): string {
        return this.classList.toString();
    }

    set className(val: string) {
        this.classList.syncFromString(val ?? '');
        this._syncClassAttr();
    }

    get childElementCount(): number {
        return this.children.length;
    }

    get firstChild(): FakeElement | null {
        return this.children[0] ?? null;
    }

    get lastChild(): FakeElement | null {
        return this.children[this.children.length - 1] ?? null;
    }

    get isConnected(): boolean {
        if (this.tagName === 'BODY' || this.tagName === 'HEAD' || this.tagName === 'HTML') {
            return true;
        }
        let node: FakeElement | null = this.parentElement;
        while (node) {
            if (node.tagName === 'BODY' || node.tagName === 'HEAD' || node.tagName === 'HTML') {
                return true;
            }
            node = node.parentElement;
        }
        return false;
    }

    get offsetParent(): FakeElement | null {
        if (this.style.display === 'none') return null;
        let node = this.parentElement;
        while (node) {
            if (node.style.display === 'none') return null;
            node = node.parentElement;
        }
        return this.isConnected ? (this.parentElement ?? this) : null;
    }

    get textContent(): string {
        const childText = this.children.map(c => c.textContent).join('');
        return this.rawText + childText;
    }

    set textContent(val: string | null) {
        this.rawText = val ?? '';
        this._innerHTML = '';
        for (const child of this.children) child.parentElement = null;
        this.children = [];
    }

    get innerHTML(): string {
        return this._innerHTML || this.textContent;
    }

    set innerHTML(val: string) {
        this._innerHTML = val;
        this.rawText = val.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        for (const child of this.children) child.parentElement = null;
        this.children = [];
    }

    setAttribute(name: string, value: string): void {
        const str = String(value);
        this.attributes.set(name, str);
        if (name === 'id') this.id = str;
        else if (name === 'class') this.classList.syncFromString(str);
        else if (name === 'style') this.style.cssText = str;
        else if (name === 'disabled') this.disabled = true;
        else if (name === 'tabindex') this.tabIndex = Number(str);
    }

    getAttribute(name: string): string | null {
        if (name === 'id') return this.id || this.attributes.get('id') || null;
        if (name === 'class') return this.className || null;
        return this.attributes.get(name) ?? null;
    }

    removeAttribute(name: string): void {
        this.attributes.delete(name);
        if (name === 'disabled') this.disabled = false;
        if (name === 'class') this.classList.syncFromString('');
    }

    hasAttribute(name: string): boolean {
        if (name === 'disabled') return this.disabled || this.attributes.has('disabled');
        return this.attributes.has(name);
    }

    appendChild(child: FakeElement): FakeElement {
        this.append(child);
        return child;
    }

    insertBefore(child: FakeElement, reference: FakeElement | null): FakeElement {
        child.remove();
        child.parentElement = this;
        const index = reference ? this.children.indexOf(reference) : -1;
        if (index >= 0) this.children.splice(index, 0, child);
        else this.children.push(child);
        return child;
    }

    append(...items: (FakeElement | string | undefined | null)[]): void {
        for (const item of items) {
            if (item == null) continue;
            if (typeof item === 'string') {
                this.rawText += item;
            } else {
                item.remove();
                item.parentElement = this;
                this.children.push(item);
            }
        }
    }

    replaceChildren(...items: (FakeElement | string)[]): void {
        for (const child of this.children) child.parentElement = null;
        this.children = [];
        this.rawText = '';
        this.append(...items);
    }

    remove(): void {
        if (this.parentElement) {
            this.parentElement.children = this.parentElement.children.filter(c => c !== this);
            this.parentElement = null;
        }
    }

    contains(node: FakeElement | null): boolean {
        if (!node) return false;
        let current: FakeElement | null = node;
        while (current) {
            if (current === this) return true;
            current = current.parentElement;
        }
        return false;
    }

    addEventListener(
        type: string,
        callback: FakeListener,
        options?: boolean | { capture?: boolean; once?: boolean },
    ): void {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        const once = typeof options === 'object' ? Boolean(options?.once) : false;
        const list = this.listenerEntries.get(type) ?? [];
        list.push({ callback, capture, once });
        this.listenerEntries.set(type, list);
        this.listeners[type] = list.map(e => e.callback);
    }

    removeEventListener(
        type: string,
        callback: FakeListener,
        options?: boolean | { capture?: boolean },
    ): void {
        const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
        const list = this.listenerEntries.get(type);
        if (!list) return;
        const next = list.filter(e => !(e.callback === callback && e.capture === capture));
        this.listenerEntries.set(type, next);
        this.listeners[type] = next.map(e => e.callback);
    }

    _invokeListeners(
        type: string,
        event: Record<string, any>,
        phase: 'capture' | 'bubble' | 'all',
        isImmediateStopped: () => boolean,
    ): void {
        const entries = [...(this.listenerEntries.get(type) ?? [])];
        for (const entry of entries) {
            if (phase === 'capture' && !entry.capture) continue;
            if (phase === 'bubble' && entry.capture) continue;
            if (isImmediateStopped()) break;
            if (entry.once) {
                this.removeEventListener(type, entry.callback, entry.capture);
            }
            event.currentTarget = this;
            entry.callback(event);
        }
    }

    dispatchEvent(event: Record<string, any>): boolean {
        const type = String(event.type ?? '');
        let defaultPrevented = Boolean(event.defaultPrevented);
        let propagationStopped = false;
        let immediateStopped = false;
        const fullEvent = {
            target: this,
            currentTarget: this,
            bubbles: true,
            cancelable: true,
            ...event,
            get defaultPrevented() { return defaultPrevented; },
            preventDefault() { defaultPrevented = true; },
            stopPropagation() { propagationStopped = true; },
            stopImmediatePropagation() {
                propagationStopped = true;
                immediateStopped = true;
            },
        };
        this._invokeListeners(type, fullEvent, 'all', () => immediateStopped);
        if (fullEvent.bubbles && !propagationStopped && this.parentElement) {
            this.parentElement.dispatchEvent({ ...fullEvent, target: fullEvent.target });
        }
        return !defaultPrevented;
    }

    dispatch(type: string, event: Record<string, unknown> = {}): boolean {
        let stopped = false;
        const full = {
            type,
            target: this,
            currentTarget: this,
            preventDefault() {},
            stopPropagation() { stopped = true; },
            stopImmediatePropagation() { stopped = true; },
            ...event,
        };
        for (const entry of [...(this.listenerEntries.get(type) ?? [])]) {
            if (entry.once) {
                this.removeEventListener(type, entry.callback, entry.capture);
            }
            entry.callback(full);
        }
        return stopped;
    }

    click(eventInit: Record<string, unknown> = {}): void {
        if (this.disabled) return;
        this.dispatchEvent({ type: 'click', bubbles: true, ...eventInit });
    }

    focus(): void {
        if (this.ownerDocument) {
            this.ownerDocument.activeElement = this;
        }
        this.dispatchEvent({ type: 'focus', bubbles: false });
    }

    blur(): void {
        if (this.ownerDocument && this.ownerDocument.activeElement === this) {
            this.ownerDocument.activeElement = null;
        }
        this.dispatchEvent({ type: 'blur', bubbles: false });
    }

    all(): FakeElement[] {
        return [this, ...this.children.flatMap(child => child.all())];
    }

    find(predicate: (el: FakeElement) => boolean): FakeElement | undefined {
        return this.all().find(predicate);
    }

    matches(selector: string): boolean {
        for (const part of selector.split(',')) {
            if (this.matchesSimple(part.trim())) return true;
        }
        return false;
    }

    private matchesSimple(sel: string): boolean {
        if (!sel) return false;
        let rest = sel;

        // :not(...)
        const notMatches: string[] = [];
        rest = rest.replace(/:not\(([^)]+)\)/g, (_, inner: string) => {
            notMatches.push(inner.trim());
            return '';
        });

        // [attr="val"] or [attr]
        const attrChecks: Array<{ name: string; value?: string }> = [];
        rest = rest.replace(/\[([^\]]+)\]/g, (_, inner: string) => {
            const eq = inner.indexOf('=');
            if (eq === -1) {
                attrChecks.push({ name: inner.trim() });
            } else {
                const name = inner.slice(0, eq).trim();
                const value = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
                attrChecks.push({ name, value });
            }
            return '';
        });

        // Tag, #id, .class
        const tokens = rest.match(/([#.][^#.]+|[^#.]+)/g) ?? [];
        for (const token of tokens) {
            if (token.startsWith('#')) {
                if (this.id !== token.slice(1)) return false;
            } else if (token.startsWith('.')) {
                if (!this.classList.contains(token.slice(1))) return false;
            } else if (token !== '*') {
                if (this.tagName !== token.toUpperCase()) return false;
            }
        }

        for (const check of attrChecks) {
            if (check.value === undefined) {
                if (!this.hasAttribute(check.name)) return false;
            } else {
                const actual = this.getAttribute(check.name);
                if (actual !== check.value) return false;
            }
        }

        for (const neg of notMatches) {
            if (this.matchesSimple(neg)) return false;
        }
        return true;
    }

    closest(selector: string): FakeElement | null {
        if (this.matches(selector)) return this;
        let current: FakeElement | null = this.parentElement;
        while (current) {
            if (current.matches(selector)) return current;
            current = current.parentElement;
        }
        return null;
    }

    querySelector(selector: string): FakeElement | null {
        for (const child of this.children) {
            if (child.matches(selector)) return child;
            const nested = child.querySelector(selector);
            if (nested) return nested;
        }
        return null;
    }

    querySelectorAll(selector: string): FakeElement[] {
        const results: FakeElement[] = [];
        for (const child of this.children) {
            if (child.matches(selector)) results.push(child);
            results.push(...child.querySelectorAll(selector));
        }
        return results;
    }
}

export interface FakeDocument {
    body: FakeElement;
    head: FakeElement;
    documentElement: FakeElement;
    activeElement: FakeElement | null;
    fullscreenElement: FakeElement | null;
    hidden: boolean;
    visibilityState: string;
    createElement(tag: string): FakeElement;
    getElementById(id: string): FakeElement | null;
    querySelector(selector: string): FakeElement | null;
    querySelectorAll(selector: string): FakeElement[];
    addEventListener(type: string, cb: FakeListener, opts?: boolean | { capture?: boolean }): void;
    removeEventListener(type: string, cb: FakeListener, opts?: boolean | { capture?: boolean }): void;
    dispatchEvent(event: Record<string, any>): boolean;
    exitFullscreen(): Promise<void>;
}

export interface FakeDomEnv {
    body: FakeElement;
    head: FakeElement;
    document: FakeDocument;
    window: Record<string, any>;
    storage: Map<string, string>;
    dispatchKey(
        type: 'keydown' | 'keyup' | 'keypress',
        init: {
            key: string;
            code?: string;
            shiftKey?: boolean;
            altKey?: boolean;
            ctrlKey?: boolean;
            metaKey?: boolean;
            repeat?: boolean;
            target?: FakeElement | null;
        },
    ): { defaultPrevented: boolean; propagationStopped: boolean; immediateStopped: boolean };
    cleanup(): void;
}

export function installFakeDom(options: { search?: string; innerWidth?: number; innerHeight?: number } = {}): FakeDomEnv {
    const saved = Object.fromEntries(
        ['document', 'window', 'localStorage', 'HTMLElement', 'Node'].map(
            name => [name, Object.getOwnPropertyDescriptor(globalThis, name)],
        ),
    );

    const docListeners = new Map<string, ListenerEntry[]>();
    const winListeners = new Map<string, ListenerEntry[]>();

    const addListener = (
        map: Map<string, ListenerEntry[]>,
        type: string,
        callback: FakeListener,
        opts?: boolean | { capture?: boolean; once?: boolean },
    ) => {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const once = typeof opts === 'object' ? Boolean(opts?.once) : false;
        const list = map.get(type) ?? [];
        list.push({ callback, capture, once });
        map.set(type, list);
    };

    const removeListener = (
        map: Map<string, ListenerEntry[]>,
        type: string,
        callback: FakeListener,
        opts?: boolean | { capture?: boolean },
    ) => {
        const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
        const list = map.get(type);
        if (!list) return;
        map.set(type, list.filter(e => !(e.callback === callback && e.capture === capture)));
    };

    const documentElement = new FakeElement('html');
    const head = new FakeElement('head');
    const body = new FakeElement('body');
    documentElement.append(head, body);

    const fakeDoc: FakeDocument = {
        body,
        head,
        documentElement,
        activeElement: null,
        fullscreenElement: null,
        hidden: false,
        visibilityState: 'visible',
        createElement: (tag: string) => new FakeElement(tag, fakeDoc),
        getElementById: (id: string) => documentElement.find(el => el.id === id) ?? null,
        querySelector: (selector: string) => documentElement.querySelector(selector),
        querySelectorAll: (selector: string) => documentElement.querySelectorAll(selector),
        addEventListener: (type, cb, opts) => addListener(docListeners, type, cb, opts),
        removeEventListener: (type, cb, opts) => removeListener(docListeners, type, cb, opts),
        dispatchEvent: (event) => {
            const entries = [...(docListeners.get(event.type) ?? [])];
            for (const entry of entries) entry.callback(event);
            return !event.defaultPrevented;
        },
        exitFullscreen: async () => { fakeDoc.fullscreenElement = null; },
    };
    documentElement.ownerDocument = fakeDoc;
    head.ownerDocument = fakeDoc;
    body.ownerDocument = fakeDoc;
    documentElement.requestFullscreen = async () => { fakeDoc.fullscreenElement = documentElement; };

    const storage = new Map<string, string>();
    let search = options.search ?? '';
    let rafId = 1;

    const fakeWin: Record<string, any> = {
        innerWidth: options.innerWidth ?? 1280,
        innerHeight: options.innerHeight ?? 800,
        get location() {
            return { search, href: `http://localhost/${search}`, reload() {} };
        },
        history: {
            state: null,
            replaceState: (_s: unknown, _t: string, url: string) => {
                search = new URL(url).search;
            },
        },
        addEventListener: (type: string, cb: FakeListener, opts?: boolean | { capture?: boolean }) =>
            addListener(winListeners, type, cb, opts),
        removeEventListener: (type: string, cb: FakeListener, opts?: boolean | { capture?: boolean }) =>
            removeListener(winListeners, type, cb, opts),
        requestAnimationFrame: (cb: (now: number) => void) => {
            const id = rafId++;
            queueMicrotask(() => cb(Date.now()));
            return id;
        },
        cancelAnimationFrame: () => {},
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        close: () => {},
        dispatchEvent: (event: Record<string, any>) => {
            for (const entry of [...(winListeners.get(event.type) ?? [])]) {
                entry.callback(event);
            }
            return !event.defaultPrevented;
        },
    };

    const define = (name: string, value: unknown) => {
        Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    };
    define('document', fakeDoc);
    define('window', fakeWin);
    define('HTMLElement', FakeElement);
    define('Node', FakeElement);
    define('localStorage', {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
    });

    const dispatchKey = (
        type: 'keydown' | 'keyup' | 'keypress',
        init: {
            key: string;
            code?: string;
            shiftKey?: boolean;
            altKey?: boolean;
            ctrlKey?: boolean;
            metaKey?: boolean;
            repeat?: boolean;
            target?: FakeElement | null;
        },
    ) => {
        let defaultPrevented = false;
        let propagationStopped = false;
        let immediateStopped = false;
        const target = init.target ?? fakeDoc.activeElement ?? body;
        const event = {
            type,
            key: init.key,
            code: init.code ?? init.key,
            shiftKey: Boolean(init.shiftKey),
            altKey: Boolean(init.altKey),
            ctrlKey: Boolean(init.ctrlKey),
            metaKey: Boolean(init.metaKey),
            repeat: Boolean(init.repeat),
            target,
            get defaultPrevented() { return defaultPrevented; },
            preventDefault() { defaultPrevented = true; },
            stopPropagation() { propagationStopped = true; },
            stopImmediatePropagation() {
                propagationStopped = true;
                immediateStopped = true;
            },
        };

        const runList = (map: Map<string, ListenerEntry[]>, capture: boolean) => {
            for (const entry of [...(map.get(type) ?? [])]) {
                if (entry.capture !== capture) continue;
                if (immediateStopped) break;
                if (entry.once) removeListener(map, type, entry.callback, entry.capture);
                entry.callback(event);
            }
        };

        // 1. Window capture
        runList(winListeners, true);
        if (propagationStopped) return { defaultPrevented, propagationStopped, immediateStopped };

        // 2. Document capture
        runList(docListeners, true);
        if (propagationStopped) return { defaultPrevented, propagationStopped, immediateStopped };

        // Build ancestor chain from target up to root (excluding target).
        const ancestors: FakeElement[] = [];
        let node: FakeElement | null = target.parentElement;
        while (node) {
            ancestors.push(node);
            node = node.parentElement;
        }

        // 3. Ancestor capture (top-down)
        for (let i = ancestors.length - 1; i >= 0; i--) {
            ancestors[i]!._invokeListeners(type, event, 'capture', () => immediateStopped);
            if (propagationStopped) return { defaultPrevented, propagationStopped, immediateStopped };
        }

        // 4. Target (all listeners)
        target._invokeListeners(type, event, 'all', () => immediateStopped);
        if (propagationStopped) return { defaultPrevented, propagationStopped, immediateStopped };

        // 5. Ancestor bubble (bottom-up)
        for (const ancestor of ancestors) {
            ancestor._invokeListeners(type, event, 'bubble', () => immediateStopped);
            if (propagationStopped) return { defaultPrevented, propagationStopped, immediateStopped };
        }

        // 6. Document bubble
        runList(docListeners, false);
        if (propagationStopped) return { defaultPrevented, propagationStopped, immediateStopped };

        // 7. Window bubble
        runList(winListeners, false);
        return { defaultPrevented, propagationStopped, immediateStopped };
    };

    const cleanup = () => {
        for (const [name, descriptor] of Object.entries(saved)) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor);
            else Reflect.deleteProperty(globalThis, name);
        }
    };

    return { body, head, document: fakeDoc, window: fakeWin, storage, dispatchKey, cleanup };
}

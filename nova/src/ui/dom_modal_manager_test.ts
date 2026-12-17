import 'jasmine';
import { DomModalManager } from './dom_modal_manager';
import { FakeDomEnv, installFakeDom } from './dom_test_harness';

describe('DomModalManager', () => {
    let dom: FakeDomEnv;
    let manager: DomModalManager;

    beforeEach(() => {
        dom = installFakeDom();
        manager = new DomModalManager();
    });

    afterEach(() => {
        manager.clear();
        dom.cleanup();
    });

    it('closes modals in LIFO Escape order and updates z-index stacking', () => {
        const outerEl = dom.document.createElement('div');
        const innerEl = dom.document.createElement('div');
        dom.body.append(outerEl, innerEl);

        const closed: string[] = [];
        manager.open({
            id: 'outer',
            element: outerEl as unknown as HTMLElement,
            onEscape: () => {
                closed.push('outer');
                manager.close('outer');
            },
        });
        manager.open({
            id: 'inner',
            element: innerEl as unknown as HTMLElement,
            onEscape: () => {
                closed.push('inner');
                manager.close('inner');
            },
        });

        expect(Number(innerEl.style.zIndex)).toBeGreaterThan(Number(outerEl.style.zIndex));
        expect(manager.size()).toBe(2);

        dom.dispatchKey('keydown', { key: 'Escape' });
        expect(closed).toEqual(['inner']);
        expect(manager.size()).toBe(1);

        dom.dispatchKey('keydown', { key: 'Escape' });
        expect(closed).toEqual(['inner', 'outer']);
        expect(manager.size()).toBe(0);
        expect(manager.hasOpenModal()).toBeFalse();
    });

    it('blocks flight keydown from reaching document while allowing keyup through to release held keys', () => {
        const dialogEl = dom.document.createElement('div');
        dom.body.append(dialogEl);

        const leakedDown: string[] = [];
        const receivedUp: string[] = [];
        dom.document.addEventListener('keydown', (e: any) => leakedDown.push(e.key));
        dom.document.addEventListener('keyup', (e: any) => receivedUp.push(e.key));

        manager.open({
            id: 'shop',
            element: dialogEl as unknown as HTMLElement,
            onEscape: () => manager.close('shop'),
        });

        for (const key of [' ', 'ArrowUp', 'ArrowLeft', 'l', 'm', 'p', 'i']) {
            const down = dom.dispatchKey('keydown', { key });
            expect(down.propagationStopped).toBeTrue();
            const up = dom.dispatchKey('keyup', { key });
            expect(up.propagationStopped).toBeFalse();
        }
        expect(leakedDown).toEqual([]);
        expect(receivedUp).toEqual([' ', 'ArrowUp', 'ArrowLeft', 'l', 'm', 'p', 'i']);

        manager.close('shop');
        dom.dispatchKey('keydown', { key: 'ArrowUp' });
        expect(leakedDown).toEqual(['ArrowUp']);
    });

    it('delivers keydown Enter to descendant inputs inside a blocking modal while stopping propagation before document', () => {
        const dialogEl = dom.document.createElement('div');
        const inputEl = dom.document.createElement('input');
        dialogEl.append(inputEl);
        dom.body.append(dialogEl);

        const inputKeys: string[] = [];
        const documentKeys: string[] = [];
        inputEl.addEventListener('keydown', (e: any) => inputKeys.push(e.key));
        dom.document.addEventListener('keydown', (e: any) => documentKeys.push(e.key));

        let onEnterCalls = 0;
        manager.open({
            id: 'chat',
            element: dialogEl as unknown as HTMLElement,
            onEnter: () => { onEnterCalls++; },
        });

        dom.dispatchKey('keydown', { key: 'Enter', target: inputEl });
        dom.dispatchKey('keydown', { key: 'a', target: inputEl });
        expect(inputKeys).toEqual(['Enter', 'a']);
        expect(onEnterCalls).toBe(0);
        expect(documentKeys).toEqual([]);
    });

    it('still blocks flight keys when a non-blocking drawer (DebugMenu) is stacked on top of a blocking modal', () => {
        const spaceportEl = dom.document.createElement('div');
        const debugEl = dom.document.createElement('div');
        const debugBtn = dom.document.createElement('button');
        debugEl.append(debugBtn);
        dom.body.append(spaceportEl, debugEl);

        const leakedToDocument: string[] = [];
        dom.document.addEventListener('keydown', (e: any) => leakedToDocument.push(e.key));

        manager.open({
            id: 'spaceport',
            element: spaceportEl as unknown as HTMLElement,
            blockFlightKeys: true,
        });
        manager.open({
            id: 'debug',
            element: debugEl as unknown as HTMLElement,
            blockFlightKeys: false,
            trapFocus: false,
        });

        expect(manager.isBlockingFlightKeys()).toBeTrue();
        dom.dispatchKey('keydown', { key: 'ArrowUp' });
        dom.dispatchKey('keydown', { key: ' ', target: debugBtn });
        dom.dispatchKey('keypress', { key: 'w', target: debugBtn });
        expect(leakedToDocument).toEqual([]);

        // Closing the blocking modal beneath restores flight keys while debug stays open
        manager.close('spaceport');
        expect(manager.isBlockingFlightKeys()).toBeFalse();
        dom.dispatchKey('keydown', { key: 'ArrowUp', target: debugBtn });
        expect(leakedToDocument).toEqual(['ArrowUp']);
    });

    it('allows flight keys through when blockFlightKeys is false (debug drawer) while still handling Escape', () => {
        const drawerEl = dom.document.createElement('div');
        dom.body.append(drawerEl);

        const leaked: string[] = [];
        dom.document.addEventListener('keydown', (e: any) => leaked.push(e.key));

        let escaped = false;
        manager.open({
            id: 'debug',
            element: drawerEl as unknown as HTMLElement,
            blockFlightKeys: false,
            onEscape: () => {
                escaped = true;
                manager.close('debug');
            },
        });

        dom.dispatchKey('keydown', { key: 'ArrowUp' });
        expect(leaked).toEqual(['ArrowUp']);

        dom.dispatchKey('keydown', { key: 'Escape' });
        expect(escaped).toBeTrue();
        expect(leaked).toEqual(['ArrowUp']);
    });

    it('invokes onEnter when focus is not on an interactive control, and traps Tab focus', () => {
        const dialogEl = dom.document.createElement('div');
        const firstBtn = dom.document.createElement('button');
        const secondBtn = dom.document.createElement('button');
        dialogEl.append(firstBtn, secondBtn);
        dom.body.append(dialogEl);

        let enterCalls = 0;
        manager.open({
            id: 'confirm',
            element: dialogEl as unknown as HTMLElement,
            onEnter: () => { enterCalls++; },
        });

        // Enter on container triggers onEnter
        dom.dispatchKey('keydown', { key: 'Enter', target: dialogEl });
        expect(enterCalls).toBe(1);

        // Enter on button does not double-fire onEnter
        dom.dispatchKey('keydown', { key: 'Enter', target: firstBtn });
        expect(enterCalls).toBe(1);

        // Tab from last button wraps to first
        secondBtn.focus();
        dom.dispatchKey('keydown', { key: 'Tab', target: secondBtn });
        expect(dom.document.activeElement).toBe(firstBtn);

        // Shift+Tab from first button wraps to last
        dom.dispatchKey('keydown', { key: 'Tab', shiftKey: true, target: firstBtn });
        expect(dom.document.activeElement).toBe(secondBtn);
    });

    it('consumes repeated Escape and Enter without re-invoking onEscape or onEnter', () => {
        const dialogEl = dom.document.createElement('div');
        dom.body.append(dialogEl);

        let escapeCalls = 0;
        let enterCalls = 0;
        let bubbleEscapeCalls = 0;
        dom.window.addEventListener('keydown', (e: any) => {
            if (e.key === 'Escape' && !e.defaultPrevented) {
                bubbleEscapeCalls++;
            }
        });

        manager.open({
            id: 'repeat-guard',
            element: dialogEl as unknown as HTMLElement,
            onEscape: () => { escapeCalls++; },
            onEnter: () => { enterCalls++; },
        });

        const repeatEsc = dom.dispatchKey('keydown', { key: 'Escape', repeat: true });
        expect(repeatEsc.defaultPrevented).toBeTrue();
        expect(repeatEsc.propagationStopped).toBeTrue();
        expect(repeatEsc.immediateStopped).toBeTrue();
        expect(escapeCalls).toBe(0);
        expect(bubbleEscapeCalls).toBe(0);

        const freshEsc = dom.dispatchKey('keydown', { key: 'Escape', repeat: false });
        expect(freshEsc.defaultPrevented).toBeTrue();
        expect(escapeCalls).toBe(1);
        expect(bubbleEscapeCalls).toBe(0);

        const repeatEnter = dom.dispatchKey('keydown', { key: 'Enter', repeat: true, target: dialogEl });
        expect(repeatEnter.defaultPrevented).toBeTrue();
        expect(repeatEnter.propagationStopped).toBeTrue();
        expect(repeatEnter.immediateStopped).toBeTrue();
        expect(enterCalls).toBe(0);

        const freshEnter = dom.dispatchKey('keydown', { key: 'Enter', repeat: false, target: dialogEl });
        expect(freshEnter.defaultPrevented).toBeTrue();
        expect(enterCalls).toBe(1);
    });

    it('closes a lightweight non-DOM modal (Starmap) on Escape without triggering a bubble EscapeMenu listener while letting M/D reach document', () => {
        const documentKeys: string[] = [];
        let escapeMenuOpened = 0;
        dom.document.addEventListener('keydown', (e: any) => documentKeys.push(e.code ?? e.key));
        dom.window.addEventListener('keydown', (e: any) => {
            if (e.key === 'Escape' && !e.repeat && !e.defaultPrevented && !manager.hasOpenModal()) {
                escapeMenuOpened++;
            }
        });

        let starmapClosed = 0;
        manager.open({
            id: 'nova-starmap-test',
            blockFlightKeys: false,
            trapFocus: false,
            onEscape: () => {
                starmapClosed++;
                manager.close('nova-starmap-test');
            },
        });

        // Non-blocking PIXI modal still lets M/D reach document KeyboardPlugin
        dom.dispatchKey('keydown', { key: 'm', code: 'KeyM' });
        dom.dispatchKey('keydown', { key: 'd', code: 'KeyD' });
        expect(documentKeys).toEqual(['KeyM', 'KeyD']);

        // Repeated Escape is swallowed without closing or opening EscapeMenu
        dom.dispatchKey('keydown', { key: 'Escape', repeat: true });
        expect(starmapClosed).toBe(0);
        expect(escapeMenuOpened).toBe(0);

        // Fresh Escape closes ONLY the Starmap without opening EscapeMenu
        dom.dispatchKey('keydown', { key: 'Escape' });
        expect(starmapClosed).toBe(1);
        expect(manager.hasOpenModal()).toBeFalse();
        expect(escapeMenuOpened).toBe(0);

        // Subsequent Escape now reaches bubble listener and opens EscapeMenu
        dom.dispatchKey('keydown', { key: 'Escape' });
        expect(escapeMenuOpened).toBe(1);
    });
});

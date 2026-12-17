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
});

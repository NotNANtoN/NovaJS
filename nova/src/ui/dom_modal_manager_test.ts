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

    it('blocks flight keys from reaching document listeners while a modal is open', () => {
        const dialogEl = dom.document.createElement('div');
        dom.body.append(dialogEl);

        const leakedToDocument: string[] = [];
        dom.document.addEventListener('keydown', (e: any) => leakedToDocument.push(e.key));
        dom.document.addEventListener('keyup', (e: any) => leakedToDocument.push(`up:${e.key}`));

        manager.open({
            id: 'shop',
            element: dialogEl as unknown as HTMLElement,
            onEscape: () => manager.close('shop'),
        });

        for (const key of [' ', 'ArrowUp', 'ArrowLeft', 'l', 'm', 'p', 'i']) {
            const down = dom.dispatchKey('keydown', { key });
            expect(down.propagationStopped).toBeTrue();
            const up = dom.dispatchKey('keyup', { key });
            expect(up.propagationStopped).toBeTrue();
        }
        expect(leakedToDocument).toEqual([]);

        manager.close('shop');
        dom.dispatchKey('keydown', { key: 'ArrowUp' });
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

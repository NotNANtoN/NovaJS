import 'jasmine';
import { MockGameData } from 'novadatainterface/MockGameData';
import { installFakeDom, FakeDomEnv } from '../ui/dom_test_harness';
import { domModalManager } from '../ui/dom_modal_manager';
import { installDebugMenu } from './debug_menu';
import { DEBUG_TOKEN_STORAGE_KEY } from './debug_menu_model';

describe('debug menu DOM', () => {
    let dom: FakeDomEnv;

    beforeEach(() => {
        dom = installFakeDom({ search: '?debug=secret-token' });
    });

    afterEach(() => {
        domModalManager.clear();
        dom.cleanup();
    });

    const host = () => ({ gameData: new MockGameData(), player: () => undefined, statusBarWidth: () => 194 });

    it('stays hidden when the server refuses the token, and forgets it', async () => {
        const calls: string[] = [];
        const menu = await installDebugMenu(host(), 'pilot', (async (url: string) => {
            calls.push(url);
            return { ok: false, status: 403 };
        }) as any);
        expect(menu).toBeUndefined();
        expect(calls).toEqual(['/debug/status?token=secret-token']);
        expect(dom.storage.has(DEBUG_TOKEN_STORAGE_KEY)).toBeFalse();
        expect(dom.body.children.length).toBe(0);
        expect(dom.window.location.search).toBe('');
    });

    it('stays hidden without a token and never calls the server', async () => {
        dom.cleanup();
        dom = installFakeDom({ search: '' });
        const menu = await installDebugMenu(host(), 'pilot', (async () => {
            throw new Error('unexpected fetch');
        }) as any);
        expect(menu).toBeUndefined();
    });

    it('adds a DEBUG button and a closable panel that keeps typing away from the game', async () => {
        const menu = await installDebugMenu(host(), 'pilot',
            (async () => ({ ok: true, status: 200 })) as any);
        expect(menu).toBeDefined();
        try {
            expect(dom.storage.get(DEBUG_TOKEN_STORAGE_KEY)).toBe('secret-token');
            const button = dom.body.find(el => el.tagName === 'BUTTON' && el.textContent === 'DEBUG')!;
            const panel = dom.body.find(el => el.attributes.get('role') === 'dialog')!;
            expect(button).toBeDefined();
            expect(button.style.bottom).toBe('0');
            expect(panel.style.display).toBe('none');

            button.dispatch('click');
            expect(menu!.visible).toBeTrue();
            expect(domModalManager.isOpen('nova-debug-menu')).toBeTrue();
            expect(panel.find(el => el.textContent === 'GIVE PLANET BUSTER')).toBeDefined();
            expect(panel.find(el => el.tagName === 'H3' && el.textContent === 'Stellars (this system, for you only)'))
                .toBeDefined();

            const input = panel.find(el => el.tagName === 'INPUT')!;
            const fromInput = { target: input, key: 'w', stopPropagation: jasmine.createSpy() };
            for (const listener of panel.listeners.keydown) listener(fromInput);
            expect(fromInput.stopPropagation).toHaveBeenCalled();
            const fromButton = { target: button, key: 'w', stopPropagation: jasmine.createSpy() };
            for (const listener of panel.listeners.keydown) listener(fromButton);
            expect(fromButton.stopPropagation).not.toHaveBeenCalled();

            dom.dispatchKey('keydown', { key: 'Escape', target: input });
            expect(menu!.visible).toBeFalse();
            expect(domModalManager.isOpen('nova-debug-menu')).toBeFalse();
        } finally {
            menu?.dispose();
        }
    });
});

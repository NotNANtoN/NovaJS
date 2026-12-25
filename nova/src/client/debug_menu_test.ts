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

    it('renders Arena Admin controls with Reset Bots and 2-click inline confirmed Start New Round (Full Wipe)', async () => {
        const posted: Array<Record<string, unknown>> = [];
        const prevFetch = globalThis.fetch;
        (globalThis as { fetch?: typeof fetch }).fetch = (async (_url: string, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
            posted.push(body);
            return {
                ok: true,
                status: 200,
                text: async () => '',
                json: async () => ({
                    ok: true,
                    realm: body.realm,
                    matchNumber: 2,
                    botResetGeneration: 1,
                    pilotsReset: 3,
                    message: `ok:${body.action}:${body.realm}`,
                }),
            } as Response;
        }) as typeof fetch;

        const menu = await installDebugMenu(host(), 'pilot',
            (async () => ({ ok: true, status: 200 })) as any);
        expect(menu).toBeDefined();
        try {
            const button = dom.body.find(el => el.tagName === 'BUTTON' && el.textContent === 'DEBUG')!;
            button.dispatch('click');
            const panel = dom.body.find(el => el.attributes.get('role') === 'dialog')!;
            expect(panel.find(el => el.tagName === 'H3' && el.textContent === 'Arena Admin')).toBeDefined();

            const resetBotsBtn = panel.querySelector('[data-arena-reset-bots]')!;
            const wipeBtn = panel.querySelector('[data-arena-start-new-round]')!;
            const realmSelect = panel.querySelector('[data-arena-admin-realm]')!;
            expect(resetBotsBtn.textContent).toBe('Reset Bots');
            expect(wipeBtn.textContent).toBe('Start New Round (Full Wipe)');

            // First click on wipe arms confirmation WITHOUT firing a server call
            wipeBtn.dispatch('click');
            expect(wipeBtn.dataset.confirmArmed).toBe('true');
            expect(wipeBtn.textContent).toContain('Click again to confirm full wipe');
            expect(posted.length).toBe(0);

            // Changing realm disarms the wipe confirmation safely
            realmSelect.value = 'conquest';
            realmSelect.dispatch('change');
            expect(wipeBtn.dataset.confirmArmed).toBe('false');
            expect(wipeBtn.textContent).toBe('Start New Round (Full Wipe)');

            // Reset Bots sends resetArenaBots for selected realm
            resetBotsBtn.dispatch('click');
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(posted.length).toBe(1);
            expect(posted[0]).toEqual(jasmine.objectContaining({
                action: 'resetArenaBots',
                realm: 'conquest',
                token: 'secret-token',
            }));

            // Two clicks on wipe sends startNewRound for selected realm
            realmSelect.value = 'ffa';
            realmSelect.dispatch('change');
            wipeBtn.dispatch('click');
            expect(wipeBtn.dataset.confirmArmed).toBe('true');
            wipeBtn.dispatch('click');
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(posted.length).toBe(2);
            expect(posted[1]).toEqual(jasmine.objectContaining({
                action: 'startNewRound',
                realm: 'ffa',
                token: 'secret-token',
            }));
            expect(wipeBtn.dataset.confirmArmed).toBe('false');
        } finally {
            menu?.dispose();
            globalThis.fetch = prevFetch;
        }
    });

    it('renders Server Logs section and loads recent entries from GET /debug/logs on refresh', async () => {
        const fetchedUrls: string[] = [];
        const prevFetch = globalThis.fetch;
        (globalThis as { fetch?: typeof fetch }).fetch = (async (url: string) => {
            fetchedUrls.push(String(url));
            return {
                ok: true,
                status: 200,
                text: async () => '',
                json: async () => ({
                    ok: true,
                    entries: [
                        {
                            ts: '2026-12-18T17:00:00.000Z',
                            level: 'warn',
                            source: 'http',
                            message: 'GET /debug/logs?token=*** 403',
                        },
                        {
                            ts: '2026-12-18T17:01:00.000Z',
                            level: 'error',
                            source: 'client-error',
                            message: '[sys:nova:130] Boom',
                        },
                    ],
                }),
            } as Response;
        }) as typeof fetch;

        const menu = await installDebugMenu(host(), 'pilot',
            (async () => ({ ok: true, status: 200 })) as any);
        expect(menu).toBeDefined();
        try {
            const button = dom.body.find(el => el.tagName === 'BUTTON' && el.textContent === 'DEBUG')!;
            button.dispatch('click');
            const panel = dom.body.find(el => el.attributes.get('role') === 'dialog')!;
            expect(panel.find(el => el.tagName === 'H3' && el.textContent === 'Server Logs')).toBeDefined();

            const refreshBtn = panel.querySelector('[data-server-logs-refresh]')!;
            const list = panel.querySelector('[data-server-logs-list]')!;
            expect(refreshBtn).toBeDefined();
            expect(list).toBeDefined();

            refreshBtn.dispatch('click');
            await new Promise(resolve => setTimeout(resolve, 10));

            expect(fetchedUrls.length).toBe(1);
            expect(fetchedUrls[0]).toBe('/debug/logs?token=secret-token&limit=100');
            expect(list.children.length).toBe(2);
            expect(list.children[0]!.textContent).toContain('[ERROR] [client-error]');
            expect(list.children[0]!.textContent).toContain('[sys:nova:130] Boom');
            expect(list.children[1]!.textContent).toContain('[WARN] [http]');
        } finally {
            menu?.dispose();
            globalThis.fetch = prevFetch;
        }
    });

    it('uses weathered EV Nova gunmetal/charcoal theme with amber accents and zero legacy indigo', async () => {
        const menu = await installDebugMenu(host(), 'pilot',
            (async () => ({ ok: true, status: 200 })) as any);
        expect(menu).toBeDefined();
        try {
            const panel = dom.body.find(el => el.attributes.get('role') === 'dialog')!;
            expect(panel.style.background).toContain('rgba(8, 8, 10');
            expect(panel.style.borderLeft).toContain('#5a5d64');

            const styleEl = dom.head.find(el => el.tagName === 'STYLE' && el.textContent.includes('data-nova-debug'))!;
            expect(styleEl).toBeDefined();
            const css = styleEl.textContent;
            expect(css).toContain('#e8df7a');
            expect(css).toContain('border-radius: 0');
            expect(css).toContain('scrollbar-color:');
            expect(css).toContain('@supports not (scrollbar-color: auto)');
            expect(css).not.toContain('#06081a');
            expect(css).not.toContain('#1c2350');
            expect(css).not.toContain('#5a66b0');
            expect(css).not.toContain('#05071a');
            expect(css).not.toContain('#3b4690');
        } finally {
            menu?.dispose();
        }
    });
});

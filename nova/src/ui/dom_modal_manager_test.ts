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

describe('DomModal keyboard hotkeys via DomModalManager', () => {
    it('dispatches classic EV Nova hotkeys inside Spaceport without leaking keydown to document', async () => {
        const { Subject } = await import('rxjs');
        const { Entity } = await import('nova_ecs/entity');
        const { MockGameData } = await import('novadatainterface/MockGameData');
        const { getDefaultPlanetData } = await import('novadatainterface/PlanetData');
        const { getDefaultShipData } = await import('novadatainterface/ShipData');
        const { createInitialPlayerState, PlayerStateComponent } = await import('../nova_plugin/player_state');
        const { OutfitsStateComponent } = await import('../nova_plugin/outfit_plugin');
        const { ShipDataComponent } = await import('../nova_plugin/ship_plugin');
        const { Spaceport } = await import('../spaceport/spaceport');
        const { domModalManager } = await import('./dom_modal_manager');

        const dom = installFakeDom();
        try {
            const leakedToDocument: string[] = [];
            dom.document.addEventListener('keydown', (e: any) => leakedToDocument.push(e.code ?? e.key));

            const data = new MockGameData();
            const planet = {
                ...getDefaultPlanetData(),
                id: 'nova:155',
                name: 'Earth',
                hasOutfitter: true,
                hasShipyard: true,
                hasBar: true,
                hasCommodity: true,
                services: ['outfitter', 'shipyard', 'bar', 'commodity'],
            };
            data.data.Planet.map.set(planet.id, planet);

            const controlEvents = new Subject<any>();
            const spaceport = new Spaceport(data as any, planet, controlEvents);
            await spaceport.buildPromise;
            (spaceport as any).presentServiceMissionOffers = async () => {};

            const ship = new Entity()
                .addComponent(PlayerStateComponent, createInitialPlayerState())
                .addComponent(ShipDataComponent, getDefaultShipData())
                .addComponent(OutfitsStateComponent, new Map());

            const showPromise = spaceport.show(ship, [], true);
            await new Promise(resolve => setTimeout(resolve, 10));

            expect(domModalManager.top()?.id).toBe(spaceport.modalId);

            // Ctrl+O should not trigger Outfitter hotkey
            dom.dispatchKey('keydown', { key: 'o', code: 'KeyO', ctrlKey: true });
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(domModalManager.top()?.id).toBe(spaceport.modalId);

            // O opens Outfitter
            dom.dispatchKey('keydown', { key: 'o', code: 'KeyO' });
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(domModalManager.top()?.id).toBe((spaceport as any).outfitter.modalId);

            // D closes Outfitter back to Spaceport
            dom.dispatchKey('keydown', { key: 'd', code: 'KeyD' });
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(domModalManager.top()?.id).toBe(spaceport.modalId);

            // P opens ShipInfo, then P closes ShipInfo
            dom.dispatchKey('keydown', { key: 'p', code: 'KeyP' });
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(domModalManager.top()?.id).toBe((spaceport as any).shipInfo.modalId);

            dom.dispatchKey('keydown', { key: 'p', code: 'KeyP' });
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(domModalManager.top()?.id).toBe(spaceport.modalId);

            // D departs Spaceport
            dom.dispatchKey('keydown', { key: 'd', code: 'KeyD' });
            const returned = await showPromise;
            expect(returned).toBe(ship);
            expect(domModalManager.hasOpenModal()).toBeFalse();
            expect(leakedToDocument).toEqual([]);
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });

    it('cycles Bar hub flavor with ArrowUp/ArrowDown, switches to missions with I, and focuses visible hub Done button', async () => {
        const { Subject } = await import('rxjs');
        const { Entity } = await import('nova_ecs/entity');
        const { MockGameData } = await import('novadatainterface/MockGameData');
        const { getDefaultMissionData } = await import('novadatainterface/MissionData');
        const { createInitialPlayerState, PlayerStateComponent } = await import('../nova_plugin/player_state');
        const { OutfitsStateComponent } = await import('../nova_plugin/outfit_plugin');
        const { Bar } = await import('../spaceport/bar');
        const { BAR_STRING_LISTS } = await import('../spaceport/bar_content');
        const { domModalManager } = await import('./dom_modal_manager');

        const dom = installFakeDom();
        try {
            const leakedToDocument: string[] = [];
            dom.document.addEventListener('keydown', (e: any) => leakedToDocument.push(e.code ?? e.key));

            const data = new MockGameData();
            data.data.StringList.map.set(`nova:${BAR_STRING_LISTS.news}`, {
                id: `nova:${BAR_STRING_LISTS.news}`,
                name: 'Bar News',
                prefix: 'nova',
                strings: ['News Bulletin Alpha', 'News Bulletin Beta', 'News Bulletin Gamma'],
            } as any);

            const controlEvents = new Subject<any>();
            const bar = new Bar(data as any, 'nova:155', controlEvents);
            await bar.buildPromise;

            const ship = new Entity()
                .addComponent(PlayerStateComponent, createInitialPlayerState())
                .addComponent(OutfitsStateComponent, new Map());

            const showPromise = bar.show(ship);
            await new Promise(resolve => setTimeout(resolve, 10));

            // Focus must land on the visible hub Done button, not the hidden boardFooterEl Done button
            const hubDoneBtn = dom.body.querySelector('[data-test-id="bar-done"]');
            expect(hubDoneBtn).toBeTruthy();
            expect(dom.document.activeElement).toBe(hubDoneBtn);

            const initialText = (bar as any).hubContentEl?.textContent;
            expect(initialText).toContain('News Bulletin Alpha');

            // ArrowDown cycles flavor forward in hub mode
            dom.dispatchKey('keydown', { key: 'ArrowDown', code: 'ArrowDown' });
            expect((bar as any).hubContentEl?.textContent).toContain('News Bulletin Beta');

            // ArrowUp cycles flavor back in hub mode
            dom.dispatchKey('keydown', { key: 'ArrowUp', code: 'ArrowUp' });
            expect((bar as any).hubContentEl?.textContent).toContain('News Bulletin Alpha');

            // Inject two mission offers and switch to missions mode via KeyI
            (bar as any).offers = [
                {
                    mission: { ...getDefaultMissionData(), id: 'm1', name: 'Bar Mission 1' },
                    resolved: {},
                    available: true,
                },
                {
                    mission: { ...getDefaultMissionData(), id: 'm2', name: 'Bar Mission 2' },
                    resolved: {},
                    available: true,
                },
            ];
            (bar as any).selectionIndex = 0;
            (bar as any).onOffersUpdated();

            dom.dispatchKey('keydown', { key: 'i', code: 'KeyI' });
            expect((bar as any).mode).toBe('missions');
            expect((bar as any).selectionIndex).toBe(0);

            // ArrowDown in missions mode delegates to MissionBoard.onModalKeyDown
            dom.dispatchKey('keydown', { key: 'ArrowDown', code: 'ArrowDown' });
            expect((bar as any).selectionIndex).toBe(1);

            // Escape returns from missions mode to hub mode, then D closes Bar
            dom.dispatchKey('keydown', { key: 'Escape', code: 'Escape' });
            expect((bar as any).mode).toBe('hub');
            dom.dispatchKey('keydown', { key: 'd', code: 'KeyD' });

            const returned = await showPromise;
            expect(returned).toBe(ship);
            expect(leakedToDocument).toEqual([]);
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });

    it('swallows repeated KeyD and KeyB hotkeys without invoking handlers while allowing navigation repeat', async () => {
        const { Subject } = await import('rxjs');
        const { Entity } = await import('nova_ecs/entity');
        const { MockGameData } = await import('novadatainterface/MockGameData');
        const { getDefaultPlanetData } = await import('novadatainterface/PlanetData');
        const { getDefaultShipData } = await import('novadatainterface/ShipData');
        const { createInitialPlayerState, PlayerStateComponent } = await import('../nova_plugin/player_state');
        const { OutfitsStateComponent } = await import('../nova_plugin/outfit_plugin');
        const { ShipDataComponent } = await import('../nova_plugin/ship_plugin');
        const { Spaceport } = await import('../spaceport/spaceport');
        const { domModalManager } = await import('./dom_modal_manager');

        const dom = installFakeDom();
        try {
            const leakedToDocument: string[] = [];
            dom.document.addEventListener('keydown', (e: any) => leakedToDocument.push(e.code ?? e.key));

            const data = new MockGameData();
            const planet = {
                ...getDefaultPlanetData(),
                id: 'nova:155',
                name: 'Earth',
                hasOutfitter: true,
                hasShipyard: true,
                hasBar: true,
                hasCommodity: true,
                services: ['outfitter', 'shipyard', 'bar', 'commodity'],
            };
            data.data.Planet.map.set(planet.id, planet);

            const controlEvents = new Subject<any>();
            const spaceport = new Spaceport(data as any, planet, controlEvents);
            await spaceport.buildPromise;
            (spaceport as any).presentServiceMissionOffers = async () => {};

            const ship = new Entity()
                .addComponent(PlayerStateComponent, createInitialPlayerState())
                .addComponent(ShipDataComponent, getDefaultShipData())
                .addComponent(OutfitsStateComponent, new Map());

            const showPromise = spaceport.show(ship, [], true);
            await new Promise(resolve => setTimeout(resolve, 10));

            expect(domModalManager.top()?.id).toBe(spaceport.modalId);

            // Repeated KeyB is swallowed without opening Bar
            const repeatB = dom.dispatchKey('keydown', { key: 'b', code: 'KeyB', repeat: true });
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(repeatB.defaultPrevented).toBeTrue();
            expect(repeatB.propagationStopped).toBeTrue();
            expect(domModalManager.top()?.id).toBe(spaceport.modalId);

            // Repeated KeyD is swallowed without departing Spaceport
            const repeatD = dom.dispatchKey('keydown', { key: 'd', code: 'KeyD', repeat: true });
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(repeatD.defaultPrevented).toBeTrue();
            expect(repeatD.propagationStopped).toBeTrue();
            expect(domModalManager.top()?.id).toBe(spaceport.modalId);

            // Fresh KeyB opens Bar, and repeated ArrowDown continues navigating flavor
            dom.dispatchKey('keydown', { key: 'b', code: 'KeyB', repeat: false });
            await new Promise(resolve => setTimeout(resolve, 10));
            const bar = (spaceport as any).bar;
            expect(domModalManager.top()?.id).toBe(bar.modalId);
            const beforeIdx = bar.flavorIndex;
            dom.dispatchKey('keydown', { key: 'ArrowDown', code: 'ArrowDown', repeat: true });
            expect(bar.flavorIndex).toBe(beforeIdx + 1);

            // Bar.cancelSubDialogs resets subDialogOpen
            bar.subDialogOpen = true;
            bar.cancelSubDialogs();
            expect(bar.subDialogOpen).toBeFalse();

            // Fresh KeyD closes Bar, repeated KeyD does not also depart Spaceport
            dom.dispatchKey('keydown', { key: 'd', code: 'KeyD', repeat: false });
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(domModalManager.top()?.id).toBe(spaceport.modalId);

            dom.dispatchKey('keydown', { key: 'd', code: 'KeyD', repeat: true });
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(domModalManager.top()?.id).toBe(spaceport.modalId);

            // Fresh KeyD departs Spaceport
            dom.dispatchKey('keydown', { key: 'd', code: 'KeyD', repeat: false });
            const returned = await showPromise;
            expect(returned).toBe(ship);
            expect(leakedToDocument).toEqual([]);
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });

    it('matches custom Alt-modified bindings across modals and subclasses while rejecting unwanted Ctrl+KeyO', async () => {
        const { Subject } = await import('rxjs');
        const { Entity } = await import('nova_ecs/entity');
        const { MockGameData } = await import('novadatainterface/MockGameData');
        const { getDefaultPlanetData } = await import('novadatainterface/PlanetData');
        const { getDefaultShipData } = await import('novadatainterface/ShipData');
        const { createInitialPlayerState, PlayerStateComponent } = await import('../nova_plugin/player_state');
        const { OutfitsStateComponent } = await import('../nova_plugin/outfit_plugin');
        const { ShipDataComponent } = await import('../nova_plugin/ship_plugin');
        const { DEFAULT_CONTROL_SETTINGS, setActiveBaseControls } = await import('../nova_plugin/controls_plugin');
        const { Spaceport } = await import('../spaceport/spaceport');
        const { domModalManager } = await import('./dom_modal_manager');

        const dom = installFakeDom();
        try {
            setActiveBaseControls({
                ...DEFAULT_CONTROL_SETTINGS,
                outfitter: { key: 'KeyO', modifiers: ['Alt'] },
                depart: { key: 'KeyD', modifiers: ['Alt'] },
            });

            const data = new MockGameData();
            const planet = {
                ...getDefaultPlanetData(),
                id: 'nova:155',
                name: 'Earth',
                hasOutfitter: true,
                hasShipyard: true,
                hasBar: true,
                hasCommodity: true,
                services: ['outfitter', 'shipyard', 'bar', 'commodity'],
            };
            data.data.Planet.map.set(planet.id, planet);

            const controlEvents = new Subject<any>();
            const spaceport = new Spaceport(data as any, planet, controlEvents);
            await spaceport.buildPromise;
            (spaceport as any).presentServiceMissionOffers = async () => {};

            const ship = new Entity()
                .addComponent(PlayerStateComponent, createInitialPlayerState())
                .addComponent(ShipDataComponent, getDefaultShipData())
                .addComponent(OutfitsStateComponent, new Map());

            const showPromise = spaceport.show(ship, [], true);
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(domModalManager.top()?.id).toBe(spaceport.modalId);

            // Unmodified KeyO, Ctrl+KeyO, and Ctrl+Alt+KeyO must NOT trigger Alt+KeyO outfitter rebind
            dom.dispatchKey('keydown', { key: 'o', code: 'KeyO' });
            dom.dispatchKey('keydown', { key: 'o', code: 'KeyO', ctrlKey: true });
            dom.dispatchKey('keydown', { key: 'o', code: 'KeyO', ctrlKey: true, altKey: true });
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(domModalManager.top()?.id).toBe(spaceport.modalId);

            // Alt+KeyO triggers custom Outfitter binding
            dom.dispatchKey('keydown', { key: 'o', code: 'KeyO', altKey: true });
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(domModalManager.top()?.id).toBe((spaceport as any).outfitter.modalId);

            // Inside Outfitter (ShopMenuBase subclass override), Ctrl+KeyD must NOT close, while Alt+KeyD DOES close
            dom.dispatchKey('keydown', { key: 'd', code: 'KeyD', ctrlKey: true });
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(domModalManager.top()?.id).toBe((spaceport as any).outfitter.modalId);

            dom.dispatchKey('keydown', { key: 'd', code: 'KeyD', altKey: true });
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(domModalManager.top()?.id).toBe(spaceport.modalId);

            // Alt+KeyD departs Spaceport
            dom.dispatchKey('keydown', { key: 'd', code: 'KeyD', altKey: true });
            const returned = await showPromise;
            expect(returned).toBe(ship);
        } finally {
            setActiveBaseControls(DEFAULT_CONTROL_SETTINGS);
            domModalManager.clear();
            dom.cleanup();
        }
    });
});

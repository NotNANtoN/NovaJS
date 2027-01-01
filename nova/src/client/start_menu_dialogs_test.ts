import { createInitialPlayerState } from '../nova_plugin/player_state';
import { EncodedEntity } from 'nova_ecs/plugins/serializer_plugin';
import {
    buildPilotChoices,
    canEnterShip,
    controlReference,
    shouldArchivePilot,
} from './start_menu_dialogs';
import {
    isStartMenuActionDisabled,
    menuPresentationForRetailAssets,
    pilotDeathNotice,
    pilotQuarantineNotice,
    RETAIL_ROLLOVER_SLOT,
    retailRolloverPosition,
} from './start_menu';

describe('start menu action state', () => {
    it('shows the usable fallback while retail artwork loads', () => {
        expect(menuPresentationForRetailAssets('loading')).toBe('fallback');
        expect(menuPresentationForRetailAssets('ready')).toBe('retail');
        expect(menuPresentationForRetailAssets('unavailable'))
            .toBe('fallback');
    });

    it('only enables Enter Ship when a pilot is selected', () => {
        expect(canEnterShip(undefined)).toBeFalse();
        expect(canEnterShip(createInitialPlayerState())).toBeTrue();
    });

    it('requires a dead pilot to restore a snapshot or start over', () => {
        const dead = createInitialPlayerState();
        dead.diedAt = 12_345;
        const restored = createInitialPlayerState();

        expect(canEnterShip(dead)).toBeFalse();
        expect(canEnterShip(restored)).toBeTrue();
        expect(pilotDeathNotice(dead)).toContain('LOAD A SAVED PILOT');
        expect(buildPilotChoices(dead, []).length).toBe(0);
        expect(buildPilotChoices(dead, [{
            id: 'landing',
            createdAt: 10_000,
            reason: 'landing',
            pilotName: 'Restored Captain',
        }]).map(choice => choice.id)).toEqual(['landing']);
    });

    it('archives only pilots that were saved or continued', () => {
        const fresh = createInitialPlayerState();
        expect(shouldArchivePilot(fresh, true, undefined)).toBeFalse();
        expect(shouldArchivePilot(fresh, false, undefined)).toBeTrue();
        expect(shouldArchivePilot(fresh, true, 1_000)).toBeTrue();
    });

    it('does not throw when a revoked death proxy reaches the menu', () => {
        const state = createInitialPlayerState();
        state.diedAt = 12_345;
        const { proxy: revoked, revoke } = Proxy.revocable(state, {});
        revoke();
        expect(() => revoked.diedAt).toThrow();
        expect(() => canEnterShip(revoked)).not.toThrow();
        expect(canEnterShip(revoked)).toBeFalse();
        expect(() => pilotDeathNotice(revoked)).not.toThrow();
        expect(pilotDeathNotice(revoked)).toContain('LOAD A SAVED PILOT');
    });

    it('describes record and file quarantine distinctly', () => {
        const record = pilotQuarantineNotice('record');
        const file = pilotQuarantineNotice('file');
        expect(record).not.toBe(file);
        // The pilot must be told their save still exists, or they will
        // assume it is gone and start over.
        for (const notice of [record, file]) {
            expect(notice).toContain('NOTHING WAS DELETED');
            expect(notice).toContain('REPORT THIS');
        }
        // Only a whole-file failure makes saving impossible.
        expect(file).toContain('NOTHING CAN BE SAVED');
        expect(record).not.toContain('NOTHING CAN BE SAVED');
        expect(pilotQuarantineNotice('none')).toBeUndefined();
        expect(pilotQuarantineNotice(undefined)).toBeUndefined();
    });

    it('blocks play actions but keeps recovery available during quarantine',
        () => {
        for (const quarantine of ['record', 'file'] as const) {
            expect(isStartMenuActionDisabled(
                'New Pilot', undefined, quarantine)).toBeTrue();
            expect(isStartMenuActionDisabled(
                'Enter Ship', createInitialPlayerState(), quarantine))
                .toBeTrue();
            expect(isStartMenuActionDisabled(
                'Open Pilot', undefined, quarantine)).toBeFalse();
            expect(isStartMenuActionDisabled(
                'Quit Nova', undefined, quarantine)).toBeFalse();
            expect(isStartMenuActionDisabled(
                'Set Prefs', undefined, quarantine)).toBeFalse();
            expect(isStartMenuActionDisabled(
                'About Nova', undefined, quarantine)).toBeFalse();
        }
    });

    it('sorts living pilots by last used and lists deceased last', () => {
        const current = createInitialPlayerState();
        current.pilotName = 'Current Captain';
        current.currentSystem = 'nova:130';
        const ship: EncodedEntity = {
            components: [['Ship', { id: current.shipId }]],
        };

        const choices = buildPilotChoices(current, [
            {
                id: 'older',
                createdAt: 100,
                reason: 'landing',
                pilotName: 'Older Captain',
                currentSystem: 'nova:134',
            },
            {
                id: 'newer',
                createdAt: 200,
                reason: 'manual',
                pilotName: 'Newer Captain',
                currentSystem: 'nova:136',
            },
            {
                id: 'dead',
                createdAt: 500,
                reason: 'manual',
                pilotName: 'Dead Captain',
                currentSystem: 'nova:138',
                diedAt: 12_345,
            },
        ], 150, ship);

        expect(choices.map(choice => choice.id))
            .toEqual(['newer', 'current', 'older', 'dead']);
        expect(choices[1]).toEqual(jasmine.objectContaining({
            pilotName: 'Current Captain',
            currentSystem: 'nova:130',
            savedAt: 150,
            ship,
        }));
        expect(choices[3]).toEqual(jasmine.objectContaining({
            pilotName: 'Dead Captain',
            diedAt: 12_345,
        }));
    });

    it('keeps snapshot metadata useful with an older server response', () => {
        const current = createInitialPlayerState();
        current.pilotName = 'Fallback Captain';
        current.currentSystem = 'nova:130';

        const choices = buildPilotChoices(current, [{
            id: 'legacy',
            createdAt: 100,
            reason: 'landing',
        }]);

        expect(choices[1]).toEqual(jasmine.objectContaining({
            pilotName: 'Fallback Captain',
            currentSystem: 'nova:130',
        }));
    });

    it('formats configured control bindings for the read-only reference', () => {
        const reference = controlReference({
            accelerate: 'KeyI',
            friendlyTarget: {
                key: 'Tab',
                modifiers: ['Alt'],
            },
        });

        expect(reference.find(entry => entry.action === 'Accelerate')?.binding)
            .toBe('I');
        expect(reference.find(entry => entry.action === 'Fire primary')?.binding)
            .toBe('Space');
    });

    it('centers the retail rollover artwork in the background circular asset', () => {
        expect(retailRolloverPosition()).toEqual({
            left: 444,
            top: 470,
        });
        expect(RETAIL_ROLLOVER_SLOT).toEqual({
            left: 444,
            top: 470,
            width: 136,
            height: 98,
        });
    });
});

describe('StartMenu responsive layout and New Pilot -> Launch flow', () => {
    it('does not apply transform: scale() to .nova-menu-scene and launches immediately on New Pilot -> Launch', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { StartMenu } = await import('./start_menu');
        const { hideEnteringOverlay } = await import('../display/flight_load_overlay');
        const dom = installFakeDom({ innerWidth: 390, innerHeight: 844 });
        const origFetch = globalThis.fetch;
        (globalThis as any).fetch = async () => ({
            ok: true,
            json: async () => createInitialPlayerState(),
        });
        try {
            const menu = new StartMenu(undefined, { compatibilityProfile: 'modern' });
            const selectionPromise = menu.show(undefined);

            const scene = dom.body.querySelector('.nova-menu-scene')!;
            expect(scene).toBeTruthy();
            expect(scene.style.transform).toBe('');

            const newPilotBtn = dom.body.querySelector('[data-menu-action="New Pilot"]')!;
            expect(newPilotBtn).toBeTruthy();
            newPilotBtn.click();

            const nameInput = dom.body.querySelector('.nova-name-input')!;
            expect(nameInput).toBeTruthy();
            nameInput.value = 'Captain Vega';

            const launchBtn = dom.body.querySelectorAll('button').find(b => b.textContent === 'Launch')!;
            expect(launchBtn).toBeTruthy();
            launchBtn.click();

            const selection = await selectionPromise;
            expect(selection.continued).toBeFalse();
            expect(selection.playerState.pilotName).toBe('Captain Vega');
        } finally {
            hideEnteringOverlay();
            globalThis.fetch = origFetch;
            dom.cleanup();
        }
    });

    it('does not launch New Pilot if cancelled while archivePilot POST is still in flight', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { StartMenu } = await import('./start_menu');
        const { hideEnteringOverlay } = await import('../display/flight_load_overlay');
        const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });
        const origFetch = globalThis.fetch;
        (globalThis as any).fetch = async () => ({
            ok: true,
            json: async () => createInitialPlayerState(),
        });
        try {
            let resolveArchive!: (value: any) => void;
            const archivePromise = new Promise<any>(resolve => {
                resolveArchive = resolve;
            });
            const existingState = createInitialPlayerState();
            existingState.pilotName = 'Existing Captain';

            const menu = new StartMenu(undefined, { compatibilityProfile: 'modern' });
            let resolved = false;
            void menu.show(
                {
                    uuid: 'pilot-1',
                    playerState: existingState,
                    savedAt: 1_000,
                } as any,
                undefined,
                undefined,
                () => archivePromise,
            ).then(() => {
                resolved = true;
            });

            const newPilotBtn = dom.body.querySelector('[data-menu-action="New Pilot"]')!;
            newPilotBtn.click();

            const launchBtn = dom.body.querySelectorAll('button').find(b => b.textContent === 'Launch')!;
            const backBtn = dom.body.querySelectorAll('button').find(b => b.textContent === 'Back')!;
            launchBtn.click();
            await new Promise(resolve => setTimeout(resolve, 0));

            // User clicks Back while archivePilot POST is still in flight
            backBtn.click();
            resolveArchive([]);
            await new Promise(resolve => setTimeout(resolve, 10));

            expect(resolved).toBeFalse();
            expect(dom.body.querySelector('[data-menu-action="Enter Ship"]')).toBeTruthy();
        } finally {
            hideEnteringOverlay();
            globalThis.fetch = origFetch;
            dom.cleanup();
        }
    });

    it('preserves Story pilot save 100% intact across Story -> Conquest -> Story realm switches', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { StartMenu } = await import('./start_menu');
        const { hideEnteringOverlay } = await import('../display/flight_load_overlay');
        const {
            getPersistentPlayerTokenForRealm,
            PLAYER_TOKEN_STORAGE_KEY,
            CONQUEST_PLAYER_TOKEN_STORAGE_KEY,
        } = await import('../communication/player_identity');

        // Verify distinct persistent storage keys per realm
        const mem = new Map<string, string>();
        const mockStorage = {
            getItem: (k: string) => mem.get(k) ?? null,
            setItem: (k: string, v: string) => { mem.set(k, v); },
        };
        const storyTok = getPersistentPlayerTokenForRealm('story', mockStorage);
        const conquestTok = getPersistentPlayerTokenForRealm('conquest', mockStorage);
        expect(storyTok).not.toBe(conquestTok);
        expect(mem.get(PLAYER_TOKEN_STORAGE_KEY)).toBe(storyTok);
        expect(mem.get(CONQUEST_PLAYER_TOKEN_STORAGE_KEY)).toBe(conquestTok);

        const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });
        try {
            const storyPilot = createInitialPlayerState();
            storyPilot.pilotName = 'Story Captain';
            storyPilot.gameMode = 'story';
            storyPilot.currentSystem = 'nova:140';
            storyPilot.lastLandedSystem = 'nova:140';
            storyPilot.lastLandedPlanet = 'nova:200';
            storyPilot.exploredSystems = ['nova:130', 'nova:140'];
            storyPilot.legalRecords = { 'nova:128': -5 };

            const menu = new StartMenu(undefined, {
                compatibilityProfile: 'modern',
                loadRealmPlayerData: async () => undefined,
            });
            const selectionPromise = menu.show({
                uuid: 'story-peer',
                playerState: storyPilot,
                savedAt: 5_000,
            } as any);

            // Switch Realm console bay from Story -> Conquest
            const conquestBay = dom.body.querySelector('[data-realm-mode="conquest"]')!;
            expect(conquestBay).toBeTruthy();
            conquestBay.click();
            await new Promise(resolve => setTimeout(resolve, 0));

            // Conquest slot has no pilot yet -> Enter Ship is disabled, and Story pilot was NOT mutated!
            const enterInConquest = dom.body.querySelector('[data-menu-action="Enter Ship"]')!;
            expect(enterInConquest.disabled).toBeTrue();
            expect(storyPilot.gameMode).toBe('story');
            expect(storyPilot.currentSystem).toBe('nova:140');
            expect(storyPilot.lastLandedPlanet).toBe('nova:200');
            expect(storyPilot.exploredSystems).toEqual(['nova:130', 'nova:140']);
            expect(storyPilot.legalRecords).toEqual({ 'nova:128': -5 });

            // Switch Realm console bay back from Conquest -> Story
            const storyBay = dom.body.querySelector('[data-realm-mode="story"]')!;
            storyBay.click();
            await new Promise(resolve => setTimeout(resolve, 0));

            const enterInStory = dom.body.querySelector('[data-menu-action="Enter Ship"]')!;
            expect(enterInStory.disabled).toBeFalse();
            enterInStory.click();

            const selection = await selectionPromise;
            expect(selection.playerState.gameMode).toBe('story');
            expect(selection.playerState.pilotName).toBe('Story Captain');
            expect(selection.playerState.currentSystem).toBe('nova:140');
            expect(selection.playerState.lastLandedPlanet).toBe('nova:200');
            expect(selection.playerState.exploredSystems).toEqual(['nova:130', 'nova:140']);
            expect(selection.playerState.legalRecords).toEqual({ 'nova:128': -5 });
        } finally {
            hideEnteringOverlay();
            dom.cleanup();
        }
    });

    it('re-syncs the active realm without contaminating slots when initial playerData belongs to another realm', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { StartMenu } = await import('./start_menu');
        const { hideEnteringOverlay } = await import('../display/flight_load_overlay');
        const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });
        const prevLocalStorage = (globalThis as { localStorage?: Storage }).localStorage;
        const backing = new Map<string, string>([['novaGameMode', 'story']]);
        (globalThis as { localStorage?: Storage }).localStorage = {
            getItem: (k: string) => backing.get(k) ?? null,
            setItem: (k: string, v: string) => { backing.set(k, v); },
            removeItem: (k: string) => { backing.delete(k); },
            clear: () => { backing.clear(); },
            key: (i: number) => [...backing.keys()][i] ?? null,
            get length() { return backing.size; },
        } as Storage;

        try {
            const staleConquest = createInitialPlayerState();
            staleConquest.gameMode = 'conquest';
            staleConquest.pilotName = 'Legacy Conquest Pilot';

            const loadedRealms: string[] = [];
            const storyPilot = createInitialPlayerState();
            storyPilot.gameMode = 'story';
            storyPilot.pilotName = 'True Story Pilot';

            const menu = new StartMenu(undefined, {
                loadRealmPlayerData: async (realm: 'story' | 'ffa' | 'ffa_mega' | 'conquest') => {
                    loadedRealms.push(realm);
                    if (realm === 'story') {
                        return { uuid: 'u1', playerState: storyPilot, savedAt: 100, snapshots: [] };
                    }
                    return undefined;
                },
            });

            const selectionPromise = menu.show({
                uuid: 'u0',
                playerState: staleConquest,
                savedAt: 50,
                snapshots: [],
            });
            await new Promise(resolve => setTimeout(resolve, 10));

            expect(loadedRealms).toEqual(['story']);
            const enterButton = dom.body.querySelector('[data-menu-action="Enter Ship"]')!;
            expect(enterButton.disabled).toBeFalse();
            enterButton.click();

            const selection = await selectionPromise;
            expect(selection.playerState.gameMode).toBe('story');
            expect(selection.playerState.pilotName).toBe('True Story Pilot');
        } finally {
            (globalThis as { localStorage?: Storage }).localStorage = prevLocalStorage;
            hideEnteringOverlay();
            dom.cleanup();
        }
    });

    it('awaits in-flight realm load before executing New Pilot archive and reset', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { StartMenu } = await import('./start_menu');
        const { hideEnteringOverlay } = await import('../display/flight_load_overlay');
        const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });
        const prevLocalStorage = (globalThis as { localStorage?: Storage }).localStorage;
        const backing = new Map<string, string>([['novaGameMode', 'story']]);
        (globalThis as { localStorage?: Storage }).localStorage = {
            getItem: (k: string) => backing.get(k) ?? null,
            setItem: (k: string, v: string) => { backing.set(k, v); },
            removeItem: (k: string) => { backing.delete(k); },
            clear: () => { backing.clear(); },
            key: (i: number) => [...backing.keys()][i] ?? null,
            get length() { return backing.size; },
        } as Storage;

        const origFetch = globalThis.fetch;
        (globalThis as { fetch?: typeof fetch }).fetch = (async () => ({
            ok: true,
            json: async () => createInitialPlayerState(),
        })) as unknown as typeof fetch;

        try {
            const storyPilot = createInitialPlayerState();
            storyPilot.gameMode = 'story';
            storyPilot.pilotName = 'Story Pilot';

            const existingConquest = createInitialPlayerState();
            existingConquest.gameMode = 'conquest';
            existingConquest.pilotName = 'Existing Conquest Vet';
            existingConquest.credits = 250_000;

            let resolveConquestFetch!: (value: {
                uuid: string;
                playerState: typeof existingConquest;
                savedAt: number;
                snapshots: [];
            }) => void;
            const conquestFetch = new Promise<{
                uuid: string;
                playerState: typeof existingConquest;
                savedAt: number;
                snapshots: [];
            }>(resolve => {
                resolveConquestFetch = resolve;
            });

            const archivedRequests: Array<{ state: { pilotName: string }; replaceCurrent?: { pilotName: string } }> = [];
            const menu = new StartMenu(undefined, {
                loadRealmPlayerData: (realm: 'story' | 'ffa' | 'ffa_mega' | 'conquest') => realm === 'conquest'
                    ? conquestFetch
                    : Promise.resolve({ uuid: 's', playerState: storyPilot, savedAt: 100, snapshots: [] }),
            });

            const selectionPromise = menu.show(
                { uuid: 's', playerState: storyPilot, savedAt: 100, snapshots: [] },
                undefined,
                undefined,
                async (request: { state: { pilotName: string }; replaceCurrent?: { pilotName: string } }) => {
                    archivedRequests.push(request);
                    return [];
                },
            );
            await new Promise(resolve => setTimeout(resolve, 0));

            // Switch to Conquest (fetch is still pending!)
            const conquestBay = dom.body.querySelector('[data-realm-mode="conquest"]')!;
            conquestBay.click();

            // Immediately click New Pilot and Launch BEFORE conquestFetch resolves
            dom.body.querySelector('[data-menu-action="New Pilot"]')!.click();
            const pilotInput = dom.body.querySelector('.nova-name-input')!;
            pilotInput.value = 'Fresh Conquest Recruit';
            const launchBtn = dom.body.querySelectorAll('button')
                .find(b => b.textContent === 'Launch')!;
            launchBtn.click();

            // Resolve the in-flight Conquest realm load
            resolveConquestFetch({
                uuid: 'c',
                playerState: existingConquest,
                savedAt: 200,
                snapshots: [],
            });

            const selection = await selectionPromise;
            expect(archivedRequests.length).toBe(1);
            expect(archivedRequests[0].state.pilotName).toBe('Existing Conquest Vet');
            expect(archivedRequests[0].replaceCurrent?.pilotName).toBe('Fresh Conquest Recruit');
            expect(selection.playerState.pilotName).toBe('Fresh Conquest Recruit');
            expect(selection.playerState.gameMode).toBe('conquest');
        } finally {
            globalThis.fetch = origFetch;
            (globalThis as { localStorage?: Storage }).localStorage = prevLocalStorage;
            hideEnteringOverlay();
            dom.cleanup();
        }
    });

    it('supports all 4 realms (story, ffa_mega, ffa, conquest), hides Faction selector for story & ffa, and launches new FFA pilots cleanly at Sol/Earth/Shuttle', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { StartMenu } = await import('./start_menu');
        const { GAME_MODE_OPTIONS } = await import('./start_menu_model');
        const { hideEnteringOverlay } = await import('../display/flight_load_overlay');
        const {
            CONQUEST_SOL_PLANET,
            CONQUEST_SOL_SYSTEM,
            CONQUEST_STARTING_SHIP_ID,
        } = await import('../nova_plugin/conquest_config');

        expect(GAME_MODE_OPTIONS.map(o => o.id)).toEqual(['story', 'ffa_mega', 'ffa', 'conquest']);

        const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });
        const origFetch = globalThis.fetch;
        (globalThis as { fetch?: typeof fetch }).fetch = (async () => ({
            ok: true,
            json: async () => createInitialPlayerState(),
        })) as unknown as typeof fetch;

        try {
            const storyPilot = createInitialPlayerState();
            storyPilot.pilotName = 'Story Vet';
            storyPilot.gameMode = 'story';
            storyPilot.currentSystem = 'nova:140';

            const menu = new StartMenu(undefined, {
                compatibilityProfile: 'modern',
                loadRealmPlayerData: async () => undefined,
            });
            const selectionPromise = menu.show({
                uuid: 'story-peer',
                playerState: storyPilot,
                savedAt: 5_000,
            } as any);

            // In Story: Faction selector hidden
            const storyFactionRow = dom.body.querySelector('[data-conquest-faction-selector]')!;
            expect(storyFactionRow.style.display).toBe('none');

            // Switch to Conquest: Faction selector visible
            const conquestBay = dom.body.querySelector('[data-realm-mode="conquest"]')!;
            conquestBay.click();
            await new Promise(resolve => setTimeout(resolve, 0));
            const conqFactionRow = dom.body.querySelector('[data-conquest-faction-selector]')!;
            expect(conqFactionRow.style.display).toBe('inline-flex');

            // Switch to FFA: Faction selector hidden again, Story pilot untouched
            const ffaBay = dom.body.querySelector('[data-realm-mode="ffa"]')!;
            ffaBay.click();
            await new Promise(resolve => setTimeout(resolve, 0));
            const ffaFactionRow = dom.body.querySelector('[data-conquest-faction-selector]')!;
            expect(ffaFactionRow.style.display).toBe('none');
            expect(storyPilot.gameMode).toBe('story');
            expect(storyPilot.currentSystem).toBe('nova:140');

            // Create a new FFA pilot and launch
            dom.body.querySelector('[data-menu-action="New Pilot"]')!.click();
            const pilotInput = dom.body.querySelector('.nova-name-input')!;
            pilotInput.value = 'Arena Hunter';
            const launchBtn = dom.body.querySelectorAll('button')
                .find(b => b.textContent === 'Launch')!;
            launchBtn.click();

            const selection = await selectionPromise;
            expect(selection.playerState.pilotName).toBe('Arena Hunter');
            expect(selection.playerState.gameMode).toBe('ffa');
            expect(selection.playerState.conquestFaction).toBeUndefined();
            expect(selection.playerState.currentSystem).toBe(CONQUEST_SOL_SYSTEM);
            expect(selection.playerState.lastLandedPlanet).toBe(CONQUEST_SOL_PLANET);
            expect(selection.playerState.shipId).toBe(CONQUEST_STARTING_SHIP_ID);
            // Story pilot remained 100% untouched
            expect(storyPilot.gameMode).toBe('story');
            expect(storyPilot.currentSystem).toBe('nova:140');
        } finally {
            globalThis.fetch = origFetch;
            hideEnteringOverlay();
            dom.cleanup();
        }
    });

    it('sets gameMode=ffa on replaceCurrent BEFORE calling archivePilot when replacing an existing FFA pilot', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { StartMenu } = await import('./start_menu');
        const { hideEnteringOverlay } = await import('../display/flight_load_overlay');
        const {
            CONQUEST_SOL_PLANET,
            CONQUEST_SOL_SYSTEM,
            CONQUEST_STARTING_SHIP_ID,
        } = await import('../nova_plugin/conquest_config');

        const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });
        dom.storage.set('novaGameMode', 'ffa');
        const origFetch = globalThis.fetch;
        (globalThis as { fetch?: typeof fetch }).fetch = (async () => ({
            ok: true,
            json: async () => createInitialPlayerState(),
        })) as unknown as typeof fetch;

        try {
            const existingFfa = createInitialPlayerState();
            existingFfa.pilotName = 'Old FFA Whale';
            existingFfa.gameMode = 'ffa';
            existingFfa.credits = 500_000;

            const capturedReplace: Array<{
                gameMode?: string;
                conquestFaction?: string;
                currentSystem: string;
                lastLandedPlanet?: string;
                shipId: string;
            }> = [];

            const menu = new StartMenu(undefined, {
                compatibilityProfile: 'modern',
                loadRealmPlayerData: async realm => realm === 'ffa'
                    ? { uuid: 'ffa-peer', playerState: existingFfa, savedAt: 9_000, snapshots: [] }
                    : undefined,
            });
            const selectionPromise = menu.show(
                { uuid: 'ffa-peer', playerState: existingFfa, savedAt: 9_000 } as any,
                undefined,
                undefined,
                async request => {
                    if (request.replaceCurrent) {
                        capturedReplace.push({
                            gameMode: request.replaceCurrent.gameMode,
                            conquestFaction: request.replaceCurrent.conquestFaction,
                            currentSystem: request.replaceCurrent.currentSystem,
                            lastLandedPlanet: request.replaceCurrent.lastLandedPlanet,
                            shipId: request.replaceCurrent.shipId,
                        });
                    }
                    return [];
                },
            );

            dom.body.querySelector('[data-menu-action="New Pilot"]')!.click();
            const pilotInput = dom.body.querySelector('.nova-name-input')!;
            pilotInput.value = 'Fresh FFA Pilot';
            const launchBtn = dom.body.querySelectorAll('button')
                .find(b => b.textContent === 'Launch')!;
            launchBtn.click();

            const selection = await selectionPromise;
            expect(selection.playerState.gameMode).toBe('ffa');
            expect(capturedReplace.length).toBe(1);
            expect(capturedReplace[0]).toEqual({
                gameMode: 'ffa',
                conquestFaction: undefined,
                currentSystem: CONQUEST_SOL_SYSTEM,
                lastLandedPlanet: CONQUEST_SOL_PLANET,
                shipId: CONQUEST_STARTING_SHIP_ID,
            });
        } finally {
            globalThis.fetch = origFetch;
            hideEnteringOverlay();
            dom.cleanup();
        }
    });

    it('renders the 4-bay EV Nova realm console with no native select, zero Tailwind colors, and weathered steel dialogs', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { StartMenu, EscapeMenu } = await import('./start_menu');
        const { hideEnteringOverlay } = await import('../display/flight_load_overlay');
        const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });
        try {
            const menu = new StartMenu(undefined, {
                compatibilityProfile: 'modern',
                loadRealmPlayerData: async () => undefined,
            });
            void menu.show(undefined);

            // 4-bay console replaces native <select>
            const selector = dom.body.querySelector('[data-game-mode-selector]')!;
            expect(selector.querySelector('select')).toBeNull();
            const consoleEl = selector.querySelector('[data-realm-console]')!;
            expect(consoleEl.getAttribute('role')).toBe('radiogroup');
            const bays = consoleEl.querySelectorAll('[data-realm-mode]');
            expect(bays.map(b => b.dataset.realmMode)).toEqual(['story', 'ffa_mega', 'ffa', 'conquest']);
            expect(bays.map(b => b.textContent)).toEqual(['STORY', 'SOL ARENA', 'CORRIDOR', 'CONQUEST']);
            expect(bays[1].getAttribute('aria-label')).toBe('Sol Arena — FFA Mega-System');
            expect(bays[0].getAttribute('aria-checked')).toBe('true');

            // Keyboard arrow cycling advances realm selection
            bays[0].dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(dom.body.querySelector('[data-realm-mode="ffa_mega"]')?.getAttribute('aria-checked')).toBe('true');

            // Conquest faction buttons use CSS classes without Tailwind inline hexes
            dom.body.querySelector('[data-realm-mode="conquest"]')!.click();
            await new Promise(resolve => setTimeout(resolve, 0));
            const fedBtn = dom.body.querySelector('[data-conquest-faction="federation"]')!;
            const aurBtn = dom.body.querySelector('[data-conquest-faction="auroran"]')!;
            expect(fedBtn.className).toContain('nova-faction-btn');
            expect(fedBtn.style.cssText).not.toContain('#3b82f6');
            expect(aurBtn.style.cssText).not.toContain('#ef4444');
            aurBtn.click();
            expect(aurBtn.getAttribute('aria-pressed')).toBe('true');
            expect(fedBtn.getAttribute('aria-pressed')).toBe('false');

            // Set Prefs dialog uses framed weathered steel shell and amber custom keybind class (no cyan)
            dom.body.querySelector('[data-menu-action="Set Prefs"]')!.click();
            let prefsDialog = dom.body.querySelector('.nova-dialog-prefs');
            for (let i = 0; i < 100 && !prefsDialog; i++) {
                await new Promise(resolve => setTimeout(resolve, 5));
                prefsDialog = dom.body.querySelector('.nova-dialog-prefs');
            }
            expect(prefsDialog).toBeTruthy();
            expect(prefsDialog!.className).toContain('nova-dialog-framed');
            expect(prefsDialog!.querySelector('.nova-dialog-header')).toBeTruthy();
            expect(prefsDialog!.querySelector('.nova-dialog-body')).toBeTruthy();
            expect(prefsDialog!.querySelector('.nova-dialog-footer')).toBeTruthy();
            const accelBtn = prefsDialog!.querySelector('[data-control-action="accelerate"]')!;
            accelBtn.click();
            const capturingBtn = prefsDialog!.querySelector('[data-control-action="accelerate"]')!;
            expect(capturingBtn.className).toContain('is-capturing');
            expect(capturingBtn.style.cssText).not.toContain('#7de8ff');
            dom.dispatchKey('keydown', { key: 'w', code: 'KeyW' });
            const reboundBtn = prefsDialog!.querySelector('[data-control-action="accelerate"]')!;
            expect(reboundBtn.className).toContain('is-customized');
            expect(reboundBtn.style.cssText).not.toContain('#7de8ff');
            expect(reboundBtn.style.cssText).not.toContain('#4db8d8');

            // EscapeMenu also uses framed weathered steel structure
            const escMenu = new EscapeMenu(() => {}, () => {});
            const escCard = escMenu.root.querySelector('.nova-escape-card')!;
            expect(escCard.className).toContain('nova-dialog-framed');
            expect(escCard.querySelector('.nova-dialog-header')).toBeTruthy();
            expect(escCard.querySelector('.nova-dialog-footer')).toBeTruthy();
            escMenu.root.remove();

            // Verify stylesheet compliance: WebP frames, non-overlapping upper realm slot, scrollbars, zero legacy colors
            const styleEl = dom.head.querySelector('#nova-start-menu-styles')!;
            const css = styleEl.textContent;
            expect(css).toContain('/assets/evn_ui_modal_frame.webp');
            expect(css).toContain('/assets/evn_ui_loading_frame.webp');
            expect(css).toContain('/assets/evn_ui_realm_bar.webp');
            expect(css).toContain('top: 2.2%;');
            expect(css).toContain('top: 79.1667%;');
            expect(css).toContain('top: 87.7604%;');
            expect(css).toContain('scrollbar-color:');
            expect(css).toContain('@supports not (scrollbar-color: auto)');
            expect(css).not.toContain('#8eeaff');
            expect(css).not.toContain('#00a8d6');
            expect(css).not.toContain('#004c73');
            expect(css).not.toContain('#7de8ff');
            expect(css).not.toContain('#3b82f6');
            expect(css).not.toContain('#ef4444');
        } finally {
            hideEnteringOverlay();
            dom.cleanup();
        }
    });

    it('retains keyboard focus and Escape trapping during Set Prefs keybind rebinding, async realm switching, and Open Pilot radiogroup navigation', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { StartMenu } = await import('./start_menu');
        const { hideEnteringOverlay } = await import('../display/flight_load_overlay');
        const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });
        try {
            let resolveRealmLoad!: (value: any) => void;
            const realmLoadPromise = new Promise<any>(resolve => {
                resolveRealmLoad = resolve;
            });
            const conquestPilot = createInitialPlayerState();
            conquestPilot.gameMode = 'conquest';
            conquestPilot.pilotName = 'Admiral Sol';

            const storyPilot = createInitialPlayerState();
            storyPilot.gameMode = 'story';
            storyPilot.pilotName = 'Captain One';

            const menu = new StartMenu(undefined, {
                compatibilityProfile: 'modern',
                loadRealmPlayerData: (realm: string) => realm === 'conquest'
                    ? realmLoadPromise
                    : Promise.resolve(undefined),
            });
            void menu.show(
                {
                    uuid: 'story-u',
                    playerState: storyPilot,
                    savedAt: 5_000,
                    snapshots: [
                        { id: 'snap-1', createdAt: 4_000, reason: 'manual', pilotName: 'Captain Two', currentSystem: 'nova:130' },
                        { id: 'snap-2', createdAt: 3_000, reason: 'landing', pilotName: 'Captain Three', currentSystem: 'nova:131' },
                    ],
                } as any,
            );

            // 1. Open Pilot radiogroup: roving tabIndex and ArrowDown/ArrowUp wraparound
            dom.body.querySelector('[data-menu-action="Open Pilot"]')!.click();
            for (let i = 0; i < 100 && dom.body.querySelectorAll('.nova-pilot-row').length === 0; i++) {
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            const pilotRows = dom.body.querySelectorAll('.nova-pilot-row');
            expect(pilotRows.length).toBe(3);
            expect(pilotRows.map(r => r.tabIndex)).toEqual([0, -1, -1]);
            expect(dom.document.activeElement).toBe(pilotRows[0]);

            dom.dispatchKey('keydown', { key: 'ArrowDown', target: pilotRows[0] });
            expect(pilotRows.map(r => r.tabIndex)).toEqual([-1, 0, -1]);
            expect(pilotRows.map(r => r.getAttribute('tabindex'))).toEqual(['-1', '0', '-1']);
            expect(pilotRows[1].getAttribute('aria-checked')).toBe('true');
            expect(dom.document.activeElement).toBe(pilotRows[1]);

            // Focus trap honors roving tabindex: Shift+Tab on pilotRows[1] wraps to Back (not escaping),
            // and Tab on Back wraps back to pilotRows[1] (not pilotRows[0] which has tabindex="-1").
            const openPilotBack = dom.body.querySelectorAll('button').find(b => b.textContent === 'Back')!;
            expect(openPilotBack).toBeTruthy();
            const shiftTabResult = dom.dispatchKey('keydown', {
                key: 'Tab', shiftKey: true, target: pilotRows[1],
            });
            expect(shiftTabResult.defaultPrevented).toBeTrue();
            expect(dom.document.activeElement).toBe(openPilotBack);

            const forwardTabResult = dom.dispatchKey('keydown', {
                key: 'Tab', shiftKey: false, target: openPilotBack,
            });
            expect(forwardTabResult.defaultPrevented).toBeTrue();
            expect(dom.document.activeElement).toBe(pilotRows[1]);

            dom.dispatchKey('keydown', { key: 'ArrowUp', target: pilotRows[1] });
            dom.dispatchKey('keydown', { key: 'ArrowUp', target: pilotRows[0] });
            expect(pilotRows.map(r => r.tabIndex)).toEqual([-1, -1, 0]);
            expect(pilotRows[2].getAttribute('aria-checked')).toBe('true');
            expect(dom.document.activeElement).toBe(pilotRows[2]);

            // Escape closes Open Pilot back to Main Menu
            dom.dispatchKey('keydown', { key: 'Escape', target: pilotRows[2] });
            expect(dom.body.querySelector('[data-menu-action="Open Pilot"]')).toBeTruthy();

            // 2. Set Prefs keybind rebinding preserves focus and Escape trapping
            dom.body.querySelector('[data-menu-action="Set Prefs"]')!.click();
            let prefsDialog = dom.body.querySelector('.nova-dialog-prefs');
            for (let i = 0; i < 100 && !prefsDialog; i++) {
                await new Promise(resolve => setTimeout(resolve, 5));
                prefsDialog = dom.body.querySelector('.nova-dialog-prefs');
            }
            expect(prefsDialog).toBeTruthy();
            prefsDialog!.querySelector('[data-control-action="accelerate"]')!.click();
            const capturingBtn = prefsDialog!.querySelector('[data-control-action="accelerate"]')!;
            expect(dom.document.activeElement).toBe(capturingBtn);

            // First Escape cancels capture and keeps focus on the accelerate button (dialog stays open!)
            dom.dispatchKey('keydown', { key: 'Escape', code: 'Escape' });
            const cancelledBtn = prefsDialog!.querySelector('[data-control-action="accelerate"]')!;
            expect(dom.document.activeElement).toBe(cancelledBtn);
            expect(dom.body.querySelector('.nova-dialog-prefs')).toBeTruthy();

            // Start capture again, bind a key, focus stays on the rebound button
            cancelledBtn.click();
            dom.dispatchKey('keydown', { key: 'i', code: 'KeyI' });
            const reboundBtn = prefsDialog!.querySelector('[data-control-action="accelerate"]')!;
            expect(reboundBtn.className).toContain('is-customized');
            expect(dom.document.activeElement).toBe(reboundBtn);

            // Subsequent Escape closes Set Prefs cleanly via containDialogFocus
            dom.dispatchKey('keydown', { key: 'Escape', code: 'Escape' });
            expect(dom.body.querySelector('.nova-dialog-prefs')).toBeNull();
            expect(dom.body.querySelector('[data-menu-action="Set Prefs"]')).toBeTruthy();

            // 3. Realm-radio focus survives async loadRealmPlayerData re-render
            const conquestBay = dom.body.querySelector('[data-realm-mode="conquest"]')!;
            conquestBay.focus();
            conquestBay.click();
            expect(dom.document.activeElement?.dataset.realmMode).toBe('conquest');

            resolveRealmLoad({
                uuid: 'conq-u',
                playerState: conquestPilot,
                savedAt: 9_000,
                snapshots: [],
            });
            await new Promise(resolve => setTimeout(resolve, 0));

            const rerenderedConquestBay = dom.body.querySelector('[data-realm-mode="conquest"]')!;
            expect(dom.document.activeElement).toBe(rerenderedConquestBay);
        } finally {
            hideEnteringOverlay();
            dom.cleanup();
        }
    });

    it('preserves retail layout and logo while the lazy dialog chunk is pending and cleans up once resolved', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { StartMenu } = await import('./start_menu');
        const dialogsMod = await import('./start_menu_dialogs');
        const { hideEnteringOverlay } = await import('../display/flight_load_overlay');
        const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });

        const origImage = (globalThis as any).Image;
        class FakeImage {
            naturalHeight = 209 * 7;
            onload: (() => void) | null = null;
            onerror: (() => void) | null = null;
            decode() { return Promise.resolve(); }
            set src(_value: string) {
                queueMicrotask(() => this.onload?.());
            }
        }
        (globalThis as any).Image = FakeImage;

        let nextRafId = 1;
        let cancelledRaf = 0;
        const origRaf = (globalThis as any).window.requestAnimationFrame;
        const origCancelRaf = (globalThis as any).window.cancelAnimationFrame;
        (globalThis as any).window.requestAnimationFrame = () => nextRafId++;
        (globalThis as any).window.cancelAnimationFrame = () => {
            cancelledRaf++;
        };

        try {
            let resolveDialogs!: (mod: typeof dialogsMod) => void;
            const deferredDialogs = new Promise<typeof dialogsMod>(resolve => {
                resolveDialogs = resolve;
            });

            const retailGameData = {
                ids: Promise.resolve({
                    PictImage: ['nova:8000', 'nova:8010'],
                    SpriteSheetImage: [
                        'nova:8050', 'nova:8051', 'nova:8052',
                        'nova:8053', 'nova:8054', 'nova:8055',
                    ],
                }),
                data: {
                    System: { get: async () => undefined, getCached: () => undefined },
                },
            } as any;

            const menu = new StartMenu(retailGameData, {
                compatibilityProfile: 'modern',
                loadDialogs: () => deferredDialogs,
            });
            void menu.show(undefined);

            // Wait for retail artwork upgrade to complete
            for (let i = 0; i < 40 && !dom.body.querySelector('.is-retail-home'); i++) {
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            const content = dom.body.querySelector('.nova-menu-content')!;
            expect(content.className).toContain('is-retail-home');
            expect(dom.body.querySelectorAll('[data-nova-menu-artwork]').length).toBeGreaterThan(0);

            const cancelCountBeforeClick = cancelledRaf;
            dom.body.querySelector('[data-menu-action="Set Prefs"]')!.click();
            await new Promise(resolve => setTimeout(resolve, 0));

            // While chunk is pending, retail home layout and logo artwork remain intact
            expect(content.className).toContain('is-retail-home');
            expect(dom.body.querySelectorAll('[data-nova-menu-artwork]').length).toBeGreaterThan(0);
            expect(cancelledRaf).toBe(cancelCountBeforeClick);
            expect(dom.body.querySelector('.nova-dialog-prefs')).toBeNull();

            // Resolve chunk -> transitions cleanly out of retail home and opens Set Prefs
            resolveDialogs(dialogsMod);
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(content.className).not.toContain('is-retail-home');
            expect(dom.body.querySelectorAll('[data-nova-menu-artwork]').length).toBe(0);
            expect(cancelledRaf).toBeGreaterThan(cancelCountBeforeClick);
            expect(dom.body.querySelector('.nova-dialog-prefs')).toBeTruthy();
        } finally {
            (globalThis as any).Image = origImage;
            (globalThis as any).window.requestAnimationFrame = origRaf;
            (globalThis as any).window.cancelAnimationFrame = origCancelRaf;
            hideEnteringOverlay();
            dom.cleanup();
        }
    });

    it('prevents stale dialogs or double renders across rapid clicks, New Pilot, realm switches, and Enter Ship while chunk is pending', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { StartMenu } = await import('./start_menu');
        const dialogsMod = await import('./start_menu_dialogs');
        const { hideEnteringOverlay } = await import('../display/flight_load_overlay');

        // Case 1: Set Prefs -> About Nova rapid click while chunk is pending
        {
            const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });
            try {
                let resolveDialogs!: (mod: typeof dialogsMod) => void;
                const deferred = new Promise<typeof dialogsMod>(resolve => {
                    resolveDialogs = resolve;
                });
                const menu = new StartMenu(undefined, { loadDialogs: () => deferred });
                void menu.show(undefined);

                dom.body.querySelector('[data-menu-action="Set Prefs"]')!.click();
                dom.body.querySelector('[data-menu-action="About Nova"]')!.click();
                resolveDialogs(dialogsMod);
                await new Promise(resolve => setTimeout(resolve, 0));

                expect(dom.body.querySelector('.nova-dialog-prefs')).toBeNull();
                expect(dom.body.querySelectorAll('.nova-dialog-about').length).toBe(1);
                expect(dom.body.querySelectorAll('[role="dialog"]').length).toBe(1);
            } finally {
                hideEnteringOverlay();
                dom.cleanup();
            }
        }

        // Case 2: Set Prefs -> New Pilot while chunk is pending
        {
            const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });
            try {
                let resolveDialogs!: (mod: typeof dialogsMod) => void;
                const deferred = new Promise<typeof dialogsMod>(resolve => {
                    resolveDialogs = resolve;
                });
                const menu = new StartMenu(undefined, { loadDialogs: () => deferred });
                void menu.show(undefined);

                dom.body.querySelector('[data-menu-action="Set Prefs"]')!.click();
                dom.body.querySelector('[data-menu-action="New Pilot"]')!.click();
                resolveDialogs(dialogsMod);
                await new Promise(resolve => setTimeout(resolve, 0));

                expect(dom.body.querySelector('.nova-dialog-prefs')).toBeNull();
                expect(dom.body.querySelector('.nova-dialog-name')).toBeTruthy();
            } finally {
                hideEnteringOverlay();
                dom.cleanup();
            }
        }

        // Case 3: Set Prefs -> Realm switch while chunk is pending
        {
            const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });
            try {
                let resolveDialogs!: (mod: typeof dialogsMod) => void;
                const deferred = new Promise<typeof dialogsMod>(resolve => {
                    resolveDialogs = resolve;
                });
                const menu = new StartMenu(undefined, {
                    loadRealmPlayerData: async () => undefined,
                    loadDialogs: () => deferred,
                });
                void menu.show(undefined);

                dom.body.querySelector('[data-menu-action="Set Prefs"]')!.click();
                dom.body.querySelector('[data-realm-mode="conquest"]')!.click();
                resolveDialogs(dialogsMod);
                await new Promise(resolve => setTimeout(resolve, 0));

                expect(dom.body.querySelector('.nova-dialog-prefs')).toBeNull();
                expect(dom.body.querySelector('[data-realm-mode="conquest"]')?.getAttribute('aria-checked')).toBe('true');
            } finally {
                hideEnteringOverlay();
                dom.cleanup();
            }
        }

        // Case 4: Set Prefs -> Enter Ship while chunk is pending
        {
            const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });
            try {
                let resolveDialogs!: (mod: typeof dialogsMod) => void;
                const deferred = new Promise<typeof dialogsMod>(resolve => {
                    resolveDialogs = resolve;
                });
                const pilot = createInitialPlayerState();
                pilot.pilotName = 'Fast Launcher';
                const menu = new StartMenu(undefined, { loadDialogs: () => deferred });
                const selectionPromise = menu.show({ uuid: 'u1', playerState: pilot, savedAt: 100 });

                dom.body.querySelector('[data-menu-action="Set Prefs"]')!.click();
                dom.body.querySelector('[data-menu-action="Enter Ship"]')!.click();
                const selection = await selectionPromise;
                expect(selection.playerState.pilotName).toBe('Fast Launcher');

                resolveDialogs(dialogsMod);
                await new Promise(resolve => setTimeout(resolve, 0));
                expect(dom.body.querySelector('.nova-dialog-prefs')).toBeNull();
            } finally {
                hideEnteringOverlay();
                dom.cleanup();
            }
        }
    });

    it('hydrates Open Pilot with live active slot data when loadRealmPlayerData resolves while dialog chunk is in-flight', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { StartMenu } = await import('./start_menu');
        const dialogsMod = await import('./start_menu_dialogs');
        const { hideEnteringOverlay } = await import('../display/flight_load_overlay');
        const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });
        try {
            let resolveRealm!: (value: any) => void;
            const realmDeferred = new Promise<any>(resolve => { resolveRealm = resolve; });
            let resolveDialogs!: (mod: typeof dialogsMod) => void;
            const dialogsDeferred = new Promise<typeof dialogsMod>(resolve => {
                resolveDialogs = resolve;
            });

            const storyPilot = createInitialPlayerState();
            storyPilot.gameMode = 'story';
            storyPilot.pilotName = 'Story Captain';

            const conquestPilot = createInitialPlayerState();
            conquestPilot.gameMode = 'conquest';
            conquestPilot.pilotName = 'Conquest Live Pilot';

            const menu = new StartMenu(undefined, {
                loadRealmPlayerData: realm => realm === 'conquest'
                    ? realmDeferred
                    : Promise.resolve(undefined),
                loadDialogs: () => dialogsDeferred,
            });
            void menu.show({ uuid: 's', playerState: storyPilot, savedAt: 100 });

            // Switch to Conquest (slot initially empty), then click Open Pilot while both fetches are pending
            dom.body.querySelector('[data-realm-mode="conquest"]')!.click();
            dom.body.querySelector('[data-menu-action="Open Pilot"]')!.click();

            // Realm fetch resolves BEFORE dialog chunk finishes downloading
            resolveRealm({
                uuid: 'c',
                playerState: conquestPilot,
                savedAt: 9_999,
                snapshots: [],
            });
            await new Promise(resolve => setTimeout(resolve, 0));

            // Now dialog chunk resolves -> must read the live slot, not stale undefined
            resolveDialogs(dialogsMod);
            await new Promise(resolve => setTimeout(resolve, 0));

            const rows = dom.body.querySelectorAll('.nova-pilot-row');
            expect(rows.length).toBe(1);
            expect(rows[0].textContent).toContain('Conquest Live Pilot');
            expect(rows[0].textContent).toContain('CURRENT PILOT');
        } finally {
            hideEnteringOverlay();
            dom.cleanup();
        }
    });

    it('resets inDialog, reports telemetry, shows a subtle notice, and allows retry after a rejected dialog chunk import', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { StartMenu, createStartMenuDialogsLoader } = await import('./start_menu');
        const dialogsMod = await import('./start_menu_dialogs');
        const { hideEnteringOverlay } = await import('../display/flight_load_overlay');
        const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });

        const beaconPayloads: string[] = [];
        const origSendBeacon = (globalThis as any).navigator?.sendBeacon;
        const origFetch = globalThis.fetch;
        const fetchCalls: Array<{ url: string; body?: string }> = [];
        if ((globalThis as any).navigator) {
            (globalThis as any).navigator.sendBeacon = (_url: string, blob: Blob) => {
                void blob.text().then(t => beaconPayloads.push(t));
                return true;
            };
        }
        (globalThis as any).fetch = async (url: string, init?: RequestInit) => {
            fetchCalls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined });
            return { ok: true, json: async () => ({}) };
        };

        try {
            let attempts = 0;
            const loadDialogs = createStartMenuDialogsLoader(async () => {
                attempts++;
                if (attempts === 1) {
                    throw new Error('ChunkLoadError: network down');
                }
                return dialogsMod;
            });

            const menu = new StartMenu(undefined, { loadDialogs });
            void menu.show(undefined);

            // First click fails -> telemetry reported, subtle error notice shown, menu still usable
            dom.body.querySelector('[data-menu-action="Set Prefs"]')!.click();
            await new Promise(resolve => setTimeout(resolve, 10));

            expect(attempts).toBe(1);
            expect(dom.body.querySelector('.nova-dialog-prefs')).toBeNull();
            const errorNotice = dom.body.querySelector('[data-dialog-load-error]');
            expect(errorNotice).toBeTruthy();
            expect(errorNotice?.textContent).toContain('Could not load dialog');
            const telemetryReported = beaconPayloads.some(p => p.includes('start-menu-dialog-load'))
                || fetchCalls.some(c => c.url === '/client-error' && c.body?.includes('start-menu-dialog-load'));
            expect(telemetryReported).toBeTrue();

            // Retry click succeeds cleanly and opens Set Prefs
            dom.body.querySelector('[data-menu-action="Set Prefs"]')!.click();
            await new Promise(resolve => setTimeout(resolve, 10));

            expect(attempts).toBe(2);
            expect(dom.body.querySelector('.nova-dialog-prefs')).toBeTruthy();
            expect(dom.body.querySelector('[data-dialog-load-error]')).toBeNull();
        } finally {
            if ((globalThis as any).navigator) {
                (globalThis as any).navigator.sendBeacon = origSendBeacon;
            }
            globalThis.fetch = origFetch;
            hideEnteringOverlay();
            dom.cleanup();
        }
    });

    it('installs full-height 4:3 retail scaling with container-relative typography, safe compact reset, and isolated EscapeMenu', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { StartMenu } = await import('./start_menu');
        const { hideEnteringOverlay } = await import('../display/flight_load_overlay');
        const dom = installFakeDom({ innerWidth: 1600, innerHeight: 1000 });
        const extractRuleBlock = (css: string, selector: string): string => {
            const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
            return match?.[1] ?? '';
        };
        try {
            const menu = new StartMenu(undefined);
            void menu.show(undefined);
            const styleEl = dom.head.children.find(el => el.id === 'nova-start-menu-styles');
            expect(styleEl).toBeTruthy();
            const css = styleEl?.textContent ?? '';

            // Retail scene rule: vw/vh fallbacks precede dvw/dvh overrides, uncapped width, inline-size container
            const retailScene = extractRuleBlock(css, '.nova-menu-scene.is-retail');
            expect(retailScene).toContain('aspect-ratio: 4 / 3;');
            expect(retailScene).toContain('max-width: none;');
            expect(retailScene).toContain('container-type: inline-size;');
            const vwWidthIdx = retailScene.indexOf('width: min(100vw, calc(100vh * 4 / 3));');
            const dvwWidthIdx = retailScene.indexOf('width: min(100dvw, calc(100dvh * 4 / 3));');
            expect(vwWidthIdx).toBeGreaterThanOrEqual(0);
            expect(dvwWidthIdx).toBeGreaterThan(vwWidthIdx);
            const vhMaxIdx = retailScene.indexOf('max-height: 100vh;');
            const dvhMaxIdx = retailScene.indexOf('max-height: 100dvh;');
            expect(vhMaxIdx).toBeGreaterThanOrEqual(0);
            expect(dvhMaxIdx).toBeGreaterThan(vhMaxIdx);
            expect(retailScene).not.toContain('1024px');

            // Edge vignette pseudo-element must never intercept pointer clicks
            const edgeVignette = extractRuleBlock(
                css,
                '.nova-menu-scene.is-retail > .nova-menu-content.is-retail-home::after',
            );
            expect(edgeVignette).toContain('pointer-events: none;');

            // Escape menu keeps its 12px padding and translucent backdrop (no starfield leak)
            const escapeRoot = extractRuleBlock(css, '.nova-menu-root.nova-escape-root');
            expect(escapeRoot).toContain('padding: 12px;');
            expect(escapeRoot).toContain('background: rgba(0, 0, 0, .82);');

            // Fallback scene keeps a 12px viewport gutter on short wide screens
            const fallbackScene = extractRuleBlock(css, '.nova-menu-scene:not(.is-retail)');
            expect(fallbackScene).toContain('padding: 12px;');

            // Retail realm console uncaps max-width and scopes cqi scaling to .nova-mode-retail
            const retailRealm = extractRuleBlock(css, '.nova-mode-retail .nova-realm-console');
            expect(retailRealm).toContain('max-width: none;');
            const cqiBlocks = [...css.matchAll(/@supports\s*\(font-size:\s*1cqi\)\s*\{([\s\S]*?)\n\}/g)]
                .map(m => m[1] ?? '')
                .join('\n');
            expect(cqiBlocks).toContain('.nova-mode-retail .nova-realm-header');
            expect(cqiBlocks).toContain('.nova-mode-retail .nova-realm-bay');
            expect(cqiBlocks).toContain('clamp(0.46875rem, 0.94cqi, 1.125rem)');
            expect(cqiBlocks).not.toContain('.nova-mode-fallback');

            // Compact @media (max-width: 640px) resets .nova-menu-scene.is-retail (beating inline backgroundImage)
            // and removes stacked fallback padding so compact viewports keep only the 8px root gutter
            const compactBlock = css.slice(css.indexOf('@media (max-width: 640px)'));
            const compactRetail = compactBlock.match(/\.nova-menu-scene\.is-retail\s*\{([^}]*)\}/)?.[1] ?? '';
            expect(compactRetail).toContain('aspect-ratio: auto;');
            expect(compactRetail).toContain('max-height: none;');
            expect(compactRetail).toContain('background-image: none !important;');
            const compactFallback = compactBlock.match(/\.nova-menu-scene:not\(\.is-retail\)\s*\{([^}]*)\}/)?.[1] ?? '';
            expect(compactFallback).toContain('padding: 0;');
        } finally {
            hideEnteringOverlay();
            dom.cleanup();
        }
    });
});

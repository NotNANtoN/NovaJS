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
});

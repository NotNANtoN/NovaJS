import 'jasmine';
import { createInitialPlayerState, PlayerData } from '../nova_plugin/player_state';
import {
    BrowserSession,
    buildRetryPlayerData,
    decodeServerPlayerDataMessage,
    shouldArchiveDeathPilot,
} from './browser_session';
import { Subject } from 'rxjs';
import {
    resolveEscapeKeyOutcome,
    shouldEnableStatsOverlay,
} from './browser_ui_bridge';
import { LoadCancelledError, raceCancel } from './load_cancellation';
import { createStartMenuDialogsLoader } from './start_menu';

describe('frontend browser architecture helpers', () => {
    describe('decodeServerPlayerDataMessage', () => {
        it('decodes direct and room-wrapped PlayerData payloads', () => {
            const payload = {
                uuid: 'peer-1',
                pilotId: 'pilot-abc',
                system: 'nova:130',
            };
            const direct = decodeServerPlayerDataMessage(payload);
            expect(direct?.uuid).toBe('peer-1');
            expect(direct?.pilotId).toBe('pilot-abc');

            const wrapped = decodeServerPlayerDataMessage({
                room: 'main room',
                message: payload,
            });
            expect(wrapped?.uuid).toBe('peer-1');
            expect(wrapped?.pilotId).toBe('pilot-abc');
        });

        it('returns undefined for unrelated or malformed messages', () => {
            expect(decodeServerPlayerDataMessage(null)).toBeUndefined();
            expect(decodeServerPlayerDataMessage('ping')).toBeUndefined();
            expect(decodeServerPlayerDataMessage({ room: 'main room', message: { foo: 1 } }))
                .toBeUndefined();
        });
    });

    describe('shouldArchiveDeathPilot', () => {
        it('returns false for living pilots and already-archived deceased pilots', () => {
            const living = createInitialPlayerState();
            expect(shouldArchiveDeathPilot(living, [])).toBeFalse();

            const deceased = createInitialPlayerState();
            deceased.pilotName = 'Captain Vance';
            deceased.diedAt = 50_000;
            expect(shouldArchiveDeathPilot(deceased, [])).toBeTrue();
            expect(shouldArchiveDeathPilot(deceased, [{
                id: 'snap-1',
                createdAt: 50_001,
                reason: 'manual',
                pilotName: 'Captain Vance',
                diedAt: 50_000,
            }])).toBeFalse();
            expect(shouldArchiveDeathPilot(deceased, [{
                id: 'snap-2',
                createdAt: 40_000,
                reason: 'manual',
                pilotName: 'Captain Vance',
                diedAt: 39_999,
            }])).toBeTrue();
        });
    });

    describe('buildRetryPlayerData', () => {
        it('preserves same-realm metadata when continuing and isolates cross-realm launches', () => {
            const storyPilot = createInitialPlayerState();
            storyPilot.gameMode = 'story';
            const previousData: PlayerData = {
                uuid: 'old-uuid',
                pilotId: 'pilot-old',
                savedAt: 123_456,
                quarantine: 'record',
                snapshots: [{ id: 's1', createdAt: 100, reason: 'landing' }],
                playerState: storyPilot,
                ship: { components: [['Ship', { id: 'nova:128' }]] },
            };

            const continuedSameRealm = buildRetryPlayerData({
                previousData,
                selection: { playerState: storyPilot, continued: true },
                uuid: 'new-uuid',
                localPilotId: 'pilot-new',
            });
            expect(continuedSameRealm.uuid).toBe('new-uuid');
            expect(continuedSameRealm.pilotId).toBe('pilot-new');
            expect(continuedSameRealm.savedAt).toBe(123_456);
            expect(continuedSameRealm.quarantine).toBe('record');
            expect(continuedSameRealm.snapshots?.length).toBe(1);
            expect(continuedSameRealm.ship).toBeUndefined();

            const newPilotSameRealm = buildRetryPlayerData({
                previousData,
                selection: { playerState: storyPilot, continued: false },
                uuid: undefined,
                localPilotId: undefined,
            });
            expect(newPilotSameRealm.uuid).toBe('client');
            expect(newPilotSameRealm.savedAt).toBeUndefined();
            expect(newPilotSameRealm.quarantine).toBeUndefined();
            expect(newPilotSameRealm.snapshots?.length).toBe(1);

            const conquestPilot = createInitialPlayerState();
            conquestPilot.gameMode = 'conquest';
            const crossRealm = buildRetryPlayerData({
                previousData,
                selection: { playerState: conquestPilot, continued: true },
                uuid: 'u-conq',
                localPilotId: 'p-conq',
            });
            expect(crossRealm.savedAt).toBeUndefined();
            expect(crossRealm.quarantine).toBeUndefined();
            expect(crossRealm.snapshots).toBeUndefined();
            expect(crossRealm.playerState?.gameMode).toBe('conquest');
        });
    });

    describe('resolveEscapeKeyOutcome & shouldEnableStatsOverlay', () => {
        const baseInput = {
            key: 'Escape',
            repeat: false,
            defaultPrevented: false,
            gameRunning: true,
            flightOverlayHandled: false,
            hasOpenModal: false,
            debugMenuVisible: false,
            escapeMenuVisible: false,
        };

        it('opens Escape menu only when running and no overlay or modal intercepts', () => {
            expect(resolveEscapeKeyOutcome(baseInput)).toBe('show-escape-menu');
            expect(resolveEscapeKeyOutcome({ ...baseInput, key: 'Enter' })).toBe('ignore');
            expect(resolveEscapeKeyOutcome({ ...baseInput, repeat: true })).toBe('ignore');
            expect(resolveEscapeKeyOutcome({ ...baseInput, gameRunning: false })).toBe('ignore');
            expect(resolveEscapeKeyOutcome({ ...baseInput, defaultPrevented: true })).toBe('ignore');
            expect(resolveEscapeKeyOutcome({ ...baseInput, flightOverlayHandled: true }))
                .toBe('handled-by-overlay');
            expect(resolveEscapeKeyOutcome({ ...baseInput, hasOpenModal: true })).toBe('ignore');
            expect(resolveEscapeKeyOutcome({ ...baseInput, debugMenuVisible: true })).toBe('ignore');
            expect(resolveEscapeKeyOutcome({ ...baseInput, escapeMenuVisible: true })).toBe('ignore');
        });

        it('detects stats overlay query flags accurately', () => {
            expect(shouldEnableStatsOverlay('')).toBeFalse();
            expect(shouldEnableStatsOverlay('?stats=0')).toBeFalse();
            expect(shouldEnableStatsOverlay('?stats=1')).toBeTrue();
            expect(shouldEnableStatsOverlay('?debug=secret')).toBeTrue();
            expect(shouldEnableStatsOverlay('?debug')).toBeTrue();
        });
    });

    describe('createStartMenuDialogsLoader', () => {
        it('caches the dynamic import promise and recovers after transient failures', async () => {
            let calls = 0;
            let shouldFail = true;
            const fakeModule = { tag: 'dialogs-mod' };
            const load = createStartMenuDialogsLoader(async () => {
                calls++;
                if (shouldFail) {
                    throw new Error('transient network error');
                }
                return fakeModule;
            });

            await expectAsync(load()).toBeRejectedWithError('transient network error');
            expect(calls).toBe(1);

            shouldFail = false;
            const [first, second] = await Promise.all([load(), load()]);
            const third = await load();
            expect(first).toBe(fakeModule);
            expect(second).toBe(fakeModule);
            expect(third).toBe(fakeModule);
            expect(calls).toBe(2);
        });
    });

    describe('raceCancel', () => {
        it('resolves normally and rejects with LoadCancelledError when aborted', async () => {
            const controller = new AbortController();
            expect(await raceCancel(Promise.resolve(42), controller.signal)).toBe(42);

            let resolvePending!: (v: string) => void;
            const pending = new Promise<string>(resolve => { resolvePending = resolve; });
            const raced = raceCancel(pending, controller.signal);
            controller.abort();
            await expectAsync(raced).toBeRejectedWithError(LoadCancelledError);
            resolvePending('late');

            await expectAsync(raceCancel(Promise.resolve('never'), controller.signal))
                .toBeRejectedWithError(LoadCancelledError);
        });

        it('propagates AbortSignal to BrowserSession.waitForCommunicatorUuid and stops polling immediately', async () => {
            const messages = new Subject<any>();
            const session = new BrowserSession({
                channel: { playerToken: 'tok', setPlayerToken: () => false } as any,
                communicator: { uuid: undefined, messages } as any,
                gameData: {} as any,
            });
            try {
                const controller = new AbortController();
                const startedAt = Date.now();
                const waiting = session.waitForCommunicatorUuid(5_000, controller.signal);
                controller.abort();
                await expectAsync(waiting).toBeRejectedWithError(LoadCancelledError);
                expect(Date.now() - startedAt).toBeLessThan(1_000);
            } finally {
                session.dispose();
            }
        });
    });
});

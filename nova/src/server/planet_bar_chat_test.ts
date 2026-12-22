import 'jasmine';
import {
    BAR_MAX_MESSAGE_LENGTH,
    BAR_MAX_MESSAGES_PER_ROOM,
    BAR_MIN_POST_INTERVAL_MS,
    BAR_PRESENCE_TTL_MS,
    PlanetBarChatStore,
    sanitizeBarChatText,
} from './planet_bar_chat';

describe('PlanetBarChatStore', () => {
    it('tracks pilots in port per (realm, planet) with TTL expiration and explicit leave', () => {
        const store = new PlanetBarChatStore();
        const snap1 = store.heartbeat('ffa', 'nova:128', {
            pilotId: 'pilot-a',
            pilotName: 'Vega',
            shipId: 'nova:128',
        }, 1_000);
        expect(snap1.pilotsInPort.map(p => p.pilotName)).toEqual(['Vega']);

        const snap2 = store.heartbeat('ffa', 'nova:128', {
            pilotId: 'pilot-b',
            pilotName: 'Altair',
            shipId: 'nova:173',
        }, 2_000);
        expect(snap2.pilotsInPort.map(p => p.pilotName)).toEqual(['Altair', 'Vega']);

        // Isolated across realms and planets
        expect(store.snapshot('story', 'nova:128', 2_000).pilotsInPort).toEqual([]);
        expect(store.snapshot('ffa', 'nova:382', 2_000).pilotsInPort).toEqual([]);

        // Explicit leave removes pilot immediately
        store.leave('ffa', 'nova:128', 'pilot-b', 2_500);
        expect(store.snapshot('ffa', 'nova:128', 2_500).pilotsInPort.map(p => p.pilotId))
            .toEqual(['pilot-a']);

        // Presence expires after TTL
        expect(store.snapshot('ffa', 'nova:128', 1_000 + BAR_PRESENCE_TTL_MS + 1).pilotsInPort)
            .toEqual([]);
    });

    it('sanitizes text, enforces per-pilot rate limiting, and caps room history', () => {
        const store = new PlanetBarChatStore();
        expect(sanitizeBarChatText('  hi\u0007\n\tthere  ')).toBe('hi there');
        expect(sanitizeBarChatText('x'.repeat(300)).length).toBe(BAR_MAX_MESSAGE_LENGTH);

        const empty = store.postMessage('ffa', 'nova:128', {
            pilotId: 'pilot-a',
            pilotName: 'Vega',
            shipId: 'nova:128',
        }, '   \n\t  ', 1_000);
        expect(empty.ok).toBeFalse();
        if (!empty.ok) expect(empty.status).toBe(400);

        const ok1 = store.postMessage('ffa', 'nova:128', {
            pilotId: 'pilot-a',
            pilotName: 'Vega',
            shipId: 'nova:128',
        }, 'Anyone heading to Frontier?', 1_000);
        expect(ok1.ok).toBeTrue();

        const tooFast = store.postMessage('ffa', 'nova:128', {
            pilotId: 'pilot-a',
            pilotName: 'Vega',
            shipId: 'nova:128',
        }, 'Spam!', 1_000 + BAR_MIN_POST_INTERVAL_MS - 10);
        expect(tooFast.ok).toBeFalse();
        if (!tooFast.ok) expect(tooFast.status).toBe(429);

        let now = 5_000;
        for (let i = 0; i < BAR_MAX_MESSAGES_PER_ROOM + 10; i++) {
            now += BAR_MIN_POST_INTERVAL_MS + 50;
            const posted = store.postMessage('ffa', 'nova:128', {
                pilotId: 'pilot-a',
                pilotName: 'Vega',
                shipId: 'nova:128',
            }, `msg-${i}`, now);
            expect(posted.ok).toBeTrue();
        }
        const finalSnap = store.snapshot('ffa', 'nova:128', now);
        expect(finalSnap.messages.length).toBe(BAR_MAX_MESSAGES_PER_ROOM);
        expect(finalSnap.messages[0]?.text).toBe('msg-10');
        expect(finalSnap.messages[finalSnap.messages.length - 1]?.text).toBe(
            `msg-${BAR_MAX_MESSAGES_PER_ROOM + 9}`,
        );
    });
});

import 'jasmine';
import {
    getPersistentPlayerToken,
    getPersistentPlayerTokenForRealm,
    setActivePlayerRealm,
} from './player_identity';
import { combatShopTransaction } from '../nova_plugin/combat_resources';
import { createInitialPlayerState } from '../nova_plugin/player_state';

describe('player_identity per-realm tokens', () => {
    it('returns stable per-realm in-memory fallback tokens when storage throws (private browsing)', () => {
        const throwingStorage = {
            getItem() {
                throw new Error('SecurityError: storage disabled');
            },
            setItem() {
                throw new Error('SecurityError: storage disabled');
            },
        };

        const storyA = getPersistentPlayerToken(throwingStorage, 'story');
        const storyB = getPersistentPlayerToken(throwingStorage, 'story');
        const conquestA = getPersistentPlayerToken(throwingStorage, 'conquest');
        const conquestB = getPersistentPlayerToken(throwingStorage, 'conquest');

        expect(storyA.length).toBeGreaterThan(0);
        expect(storyB).toBe(storyA);
        expect(conquestA.length).toBeGreaterThan(0);
        expect(conquestB).toBe(conquestA);
        expect(conquestA).not.toBe(storyA);
    });

    it('uses state.gameMode realm token in combatShopTransaction even if another tab flipped novaGameMode', async () => {
        const backing = new Map<string, string>();
        const prevLocalStorage = (globalThis as { localStorage?: Storage }).localStorage;
        const prevFetch = globalThis.fetch;
        const fakeStorage = {
            getItem: (key: string) => backing.get(key) ?? null,
            setItem: (key: string, value: string) => { backing.set(key, value); },
            removeItem: (key: string) => { backing.delete(key); },
            clear: () => { backing.clear(); },
            key: (i: number) => [...backing.keys()][i] ?? null,
            get length() { return backing.size; },
        } as Storage;

        try {
            (globalThis as { localStorage?: Storage }).localStorage = fakeStorage;
            const storyToken = getPersistentPlayerTokenForRealm('story', fakeStorage);
            const conquestToken = getPersistentPlayerTokenForRealm('conquest', fakeStorage);
            expect(storyToken).not.toBe(conquestToken);

            // Simulate another tab flipping global novaGameMode to conquest while this tab is in Story.
            setActivePlayerRealm('conquest', fakeStorage);

            const sentBodies: Array<Record<string, unknown>> = [];
            globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
                sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        credits: 10_000,
                        balance: { shipId: 'nova:128', fuel: 300, ammo: {}, revision: 1 },
                        landed: 'nova:128',
                    }),
                    text: async () => '',
                } as Response;
            }) as typeof fetch;

            const storyState = createInitialPlayerState();
            storyState.gameMode = 'story';
            await combatShopTransaction(storyState, 'nova:128', 'open');

            expect(sentBodies.length).toBe(1);
            expect(sentBodies[0].token).toBe(storyToken);
        } finally {
            (globalThis as { localStorage?: Storage }).localStorage = prevLocalStorage;
            globalThis.fetch = prevFetch;
        }
    });
});

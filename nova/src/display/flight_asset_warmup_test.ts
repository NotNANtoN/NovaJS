import 'jasmine';
import { getDefaultAnimation } from 'novadatainterface/Animation';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import {
    getDefaultExplosionData,
} from 'novadatainterface/ExplosionData';
import {
    getDefaultProjectileWeaponData,
} from 'novadatainterface/WeaponData';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { Gettable } from 'novadatainterface/Gettable';
import {
    beginPriorityWarmup,
    outfitIdsFromState,
    resetWarmFlightAssetsCache,
    warmFlightAssets,
} from './flight_asset_warmup';

function animationWith(id: string) {
    const animation = getDefaultAnimation();
    animation.images.baseImage = {
        ...animation.images.baseImage,
        id,
    };
    return animation;
}

describe('warmFlightAssets', () => {
    beforeEach(() => {
        resetWarmFlightAssetsCache();
    });

    it('loads projectile, explosion, and NPC hull sheets for the system', async () => {
        const loaded: string[] = [];
        const hullsLoaded: string[] = [];
        const ships = new Map([
            ['nova:shuttle', {
                ...getDefaultShipData(),
                id: 'nova:shuttle',
                outfits: { 'nova:gun': 1 },
                animation: animationWith('sheet:shuttle'),
                initialExplosion: 'nova:boom',
                finalExplosion: null,
            }],
            ['nova:leviathan', {
                ...getDefaultShipData(),
                id: 'nova:leviathan',
                outfits: { 'nova:cannon': 1 },
                animation: animationWith('sheet:leviathan'),
                initialExplosion: null,
                finalExplosion: null,
            }],
        ]);
        const outfits = new Map([
            ['nova:gun', {
                ...getDefaultOutfitData(),
                weapons: { 'nova:blaster': 1 },
            }],
            ['nova:cannon', {
                ...getDefaultOutfitData(),
                weapons: { 'nova:heavy': 1 },
            }],
        ]);
        const weapons = new Map([
            ['nova:blaster', {
                ...getDefaultProjectileWeaponData(),
                type: 'ProjectileWeaponData' as const,
                animation: animationWith('sheet:blaster'),
                primaryExplosion: 'nova:impact',
                secondaryExplosion: null,
                submunitions: [],
            }],
            ['nova:heavy', {
                ...getDefaultProjectileWeaponData(),
                type: 'ProjectileWeaponData' as const,
                animation: animationWith('sheet:heavy'),
                primaryExplosion: null,
                secondaryExplosion: null,
                submunitions: [],
            }],
        ]);
        const explosions = new Map([
            ['nova:boom', {
                ...getDefaultExplosionData(),
                animation: animationWith('sheet:boom'),
            }],
            ['nova:impact', {
                ...getDefaultExplosionData(),
                animation: animationWith('sheet:impact'),
            }],
        ]);
        const frames = new Gettable(async (id: string) => {
            loaded.push(id);
            return {
                frames: {},
                meta: { image: `${id}.png` },
            } as never;
        });
        const weaponEntriesLoaded: string[] = [];
        const weaponEntries = new Gettable(async (id: string) => {
            weaponEntriesLoaded.push(id);
            return { id };
        });
        const gameData = {
            data: {
                Ship: { get: async (id: string) => ships.get(id) },
                Outfit: { get: async (id: string) => outfits.get(id) },
                Weapon: { get: async (id: string) => weapons.get(id) },
                Explosion: { get: async (id: string) => explosions.get(id) },
                Planet: { get: async () => undefined },
                System: {
                    get: async () => ({
                        ...getDefaultSystemData(),
                        npcs: [{
                            id: 'nova:fleet',
                            weight: 1,
                            government: -1,
                            ships: [{ id: 'nova:leviathan', weight: 1 }],
                        }],
                    }),
                },
                SpriteSheetFrames: frames,
                SpriteSheet: { get: async (id: string) => { hullsLoaded.push(id); return {}; } },
            },
        } as unknown as GameDataInterface;

        await warmFlightAssets({
            gameData,
            systemId: 'nova:130',
            playerShipId: 'nova:shuttle',
            extraOutfitIds: ['nova:gun'],
            weaponEntries,
            loadFrames: async () => undefined,
        });

        expect(loaded.sort()).toEqual([
            'sheet:blaster',
            'sheet:boom',
            'sheet:heavy',
            'sheet:impact',
            'sheet:leviathan',
            'sheet:shuttle',
        ].sort());
        expect(weaponEntriesLoaded.sort()).toEqual(['nova:blaster', 'nova:heavy']);
        expect(hullsLoaded.sort()).toEqual(loaded.sort());
    });

    it('reports incremental progress as textures and sounds load', async () => {
        const progressReports: Array<{ loaded: number, total: number, label: string }> = [];
        const ships = new Map([
            ['nova:shuttle', {
                ...getDefaultShipData(),
                id: 'nova:shuttle',
                animation: animationWith('sheet:shuttle'),
                initialExplosion: null,
                finalExplosion: null,
            }],
        ]);
        const frames = new Gettable(async (id: string) => ({ frames: {}, meta: { image: `${id}.png` } } as never));
        const gameData = {
            data: {
                Ship: { get: async (id: string) => ships.get(id) },
                Outfit: { get: async () => undefined },
                Weapon: { get: async () => undefined },
                Explosion: { get: async () => undefined },
                Planet: { get: async () => undefined },
                System: { get: async () => getDefaultSystemData() },
                SpriteSheetFrames: frames,
                SpriteSheet: { get: async () => ({}) },
            },
        } as unknown as GameDataInterface;

        await warmFlightAssets({
            gameData,
            systemId: 'nova:130',
            playerShipId: 'nova:shuttle',
            loadFrames: async () => undefined,
            onProgress: p => progressReports.push({ loaded: p.loaded, total: p.total, label: p.label }),
        });

        expect(progressReports.length).toBeGreaterThan(0);
        expect(progressReports[0].label).toContain('Scanning system catalog');
        const last = progressReports[progressReports.length - 1];
        expect(last.loaded).toBe(last.total);
        expect(last.label).toContain('Loading textures');
    });

    it('preloads all weapons and explosions when gameData.ids is available', async () => {
        const loaded: string[] = [];
        const weaponEntriesLoaded: string[] = [];
        const weapons = new Map([
            ['nova:lance', {
                ...getDefaultProjectileWeaponData(),
                type: 'ProjectileWeaponData' as const,
                animation: animationWith('sheet:lance'),
                primaryExplosion: 'nova:lance_spark',
                secondaryExplosion: null,
                submunitions: [],
            }],
        ]);
        const explosions = new Map([
            ['nova:lance_spark', {
                ...getDefaultExplosionData(),
                animation: animationWith('sheet:lance_spark'),
            }],
        ]);
        const frames = new Gettable(async (id: string) => {
            loaded.push(id);
            return {
                frames: {},
                meta: { image: `${id}.png` },
            } as never;
        });
        const weaponEntries = new Gettable(async (id: string) => {
            weaponEntriesLoaded.push(id);
            return { id };
        });
        const gameData = {
            ids: Promise.resolve({
                Weapon: ['nova:lance'],
                Explosion: ['nova:lance_spark'],
                Ship: [],
            } as never),
            data: {
                Ship: { get: async () => undefined },
                Outfit: { get: async () => undefined },
                Weapon: { get: async (id: string) => weapons.get(id) },
                Explosion: { get: async (id: string) => explosions.get(id) },
                Planet: { get: async () => undefined },
                System: {
                    get: async () => getDefaultSystemData(),
                },
                SpriteSheetFrames: frames,
            },
        } as unknown as GameDataInterface;

        await warmFlightAssets({
            gameData,
            systemId: 'nova:130',
            weaponEntries,
            loadFrames: async () => undefined,
        });

        expect(loaded.sort()).toEqual(['sheet:lance', 'sheet:lance_spark']);
        expect(weaponEntriesLoaded).toEqual(['nova:lance']);
    });

    it('waits for artwork and allows retry after an interrupted download', async () => {
        const ship = { ...getDefaultShipData(), animation: animationWith('sheet:player'), outfits: {} };
        const gameData = {
            ids: Promise.resolve({ Ship: ['player'] }),
            data: {
                Ship: { get: async () => ship },
                System: { get: async () => getDefaultSystemData() },
                SpriteSheetFrames: { get: async () => ({ frames: {}, meta: { image: 'player.png' } }) },
            },
        } as unknown as GameDataInterface;
        spyOn(console, 'warn');
        const loadFrames = jasmine.createSpy('loadFrames').and.rejectWith(new Error('network interrupted'));
        await expectAsync(warmFlightAssets({ gameData, systemId: 'system', loadFrames }))
            .toBeRejectedWithError(/sheet:player/);
        let finish!: () => void;
        let markStarted!: () => void;
        const loadStarted = new Promise<void>(resolve => { markStarted = resolve; });
        loadFrames.and.callFake(() => {
            markStarted();
            return new Promise<void>(resolve => { finish = resolve; });
        });
        let complete = false;
        const warm = warmFlightAssets({ gameData, systemId: 'system', loadFrames }).then(() => { complete = true; });
        await loadStarted;
        expect(complete).toBeFalse();
        finish();
        await warm;
        expect(complete).toBeTrue();
    });

    it('reads installed outfit ids from player state', () => {
        expect(outfitIdsFromState(new Map([
            ['nova:gun', { count: 2 }],
            ['nova:empty', { count: 0 }],
        ]))).toEqual(['nova:gun']);
    });

    it('pauses low-priority background warmups while a priority warmup is active', async () => {
        const ship = { ...getDefaultShipData(), animation: animationWith('sheet:bg'), outfits: {} };
        const loaded: string[] = [];
        const gameData = {
            ids: Promise.resolve({ Ship: ['bg'] }),
            data: {
                Ship: { get: async () => ship },
                System: { get: async () => ({ ...getDefaultSystemData(), npcs: [{ ships: [{ id: 'bg' }] }] }) },
                SpriteSheetFrames: {
                    get: async (id: string) => {
                        loaded.push(id);
                        return { frames: {}, meta: { image: `${id}.png` } };
                    },
                },
            },
        } as unknown as GameDataInterface;

        const release = beginPriorityWarmup();
        let bgFinished = false;
        const bgPromise = warmFlightAssets({
            gameData,
            systemId: 'nova:bg',
            preloadAll: false,
            priority: -10,
            concurrency: 1,
            loadFrames: async () => undefined,
        }).then(() => { bgFinished = true; });

        await new Promise(resolve => setTimeout(resolve, 20));
        expect(loaded).toEqual([]);
        expect(bgFinished).toBeFalse();

        release();
        await bgPromise;
        expect(loaded).toEqual(['sheet:bg']);
        expect(bgFinished).toBeTrue();
    });

    it('honors bestEffort and shouldAbort without throwing', async () => {
        const ship = { ...getDefaultShipData(), animation: animationWith('sheet:fail'), outfits: {} };
        const gameData = {
            ids: Promise.resolve({ Ship: ['fail'] }),
            data: {
                Ship: { get: async () => ship },
                System: { get: async () => ({ ...getDefaultSystemData(), npcs: [{ ships: [{ id: 'fail' }] }] }) },
                SpriteSheetFrames: { get: async () => ({ frames: {}, meta: { image: 'fail.png' } }) },
            },
        } as unknown as GameDataInterface;
        spyOn(console, 'warn');
        await expectAsync(warmFlightAssets({
            gameData,
            systemId: 'nova:fail',
            preloadAll: false,
            bestEffort: true,
            loadFrames: async () => { throw new Error('offline'); },
        })).toBeResolved();

        let calls = 0;
        await warmFlightAssets({
            gameData,
            systemId: 'nova:fail',
            preloadAll: false,
            shouldAbort: () => true,
            loadFrames: async () => { calls++; },
        });
        expect(calls).toBe(0);
    });
});

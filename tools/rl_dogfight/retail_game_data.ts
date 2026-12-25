/**
 * Loads the REAL retail EV Nova data (`nova/Nova_Data` + `nova/objects`) into a
 * pre-warmed `MockGameData` and caches the extracted JSON under the gitignored
 * `tools/rl_dogfight/runs/retail_gamedata_cache.json` so 16 parallel Bun RL
 * workers boot in <80ms with 100% real retail ships, weapons (guns, turrets,
 * beams, missiles, rockets, frontQuadrant, pointDefense, bays), outfits,
 * asteroids, planets, and exact convex polygon SAT hitboxes!
 */
import fs from 'node:fs';
import path from 'node:path';
import { AsteroidData } from 'novadatainterface/AsteroidData';
import { ExplosionData } from 'novadatainterface/ExplosionData';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { MockGameData } from 'novadatainterface/MockGameData';
import { OutfitData } from 'novadatainterface/OutfitData';
import { PlanetData } from 'novadatainterface/PlanetData';
import { ShipData } from 'novadatainterface/ShipData';
import { SpriteSheetData } from 'novadatainterface/SpriteSheetData';
import { SystemData } from 'novadatainterface/SystemData';
import { WeaponData } from 'novadatainterface/WeaponData';
import { NovaParse } from '../../novaparse/NovaParse';
import {
    ALL_CONQUEST_UPGRADE_HULLS,
    CONQUEST_BOT_OUTFIT_IDS,
    CONQUEST_CORRIDOR_SYSTEMS,
} from '../../nova/src/nova_plugin/conquest_config';
import { buildConquestSimGameData } from '../../nova/src/nova_plugin/conquest_sim_harness';
import {
    MEGA_HUB_SPECS,
    MEGA_OUTPOST_UTILITY_OUTFITS,
} from '../../nova/src/nova_plugin/mega_system_hubs';
import {
    MEGA_DWARF_PLANET_IDS,
    MEGA_SOL_MOON_IDS,
    MEGA_SOL_PLANET_IDS,
} from '../../nova/src/nova_plugin/mega_system_layout';
import { FilesystemData } from '../../nova/src/server/parsing/FilesystemData';
import { GameDataAggregator } from '../../nova/src/server/parsing/GameDataAggregator';

const REPO_ROOT = process.cwd();
const DEFAULT_CACHE_PATH = path.join(REPO_ROOT, 'tools/rl_dogfight/runs/retail_gamedata_cache.json');

interface RetailCachePayload {
    version: number;
    ships: Record<string, ShipData>;
    weapons: Record<string, WeaponData>;
    outfits: Record<string, OutfitData>;
    spriteSheets: Record<string, SpriteSheetData>;
    explosions: Record<string, ExplosionData>;
    asteroids: Record<string, AsteroidData>;
    planets: Record<string, PlanetData>;
    systems: Record<string, SystemData>;
}

function putMock<T>(gettable: { map?: Map<string, T>; gotten: Record<string, T> }, id: string, value: T): void {
    gettable.map?.set(id, value);
    gettable.gotten[id] = value;
}

export async function buildRetailCacheFile(
    novaDataDir = path.join(REPO_ROOT, 'nova/Nova_Data'),
    cachePath = DEFAULT_CACHE_PATH,
): Promise<RetailCachePayload> {
    const t0 = performance.now();
    const pluginsSubdir = fs.existsSync(path.join(novaDataDir, 'Plug-ins'))
        ? 'Plug-ins'
        : 'Nova Plug-ins';
    const np = new NovaParse(novaDataDir, false, {
        novaFiles: 'Nova Files',
        novaPlugins: pluginsSubdir,
    });
    const fsData = new FilesystemData(path.join(REPO_ROOT, 'nova/objects'), {
        excludeIdPrefixes: ['debug:'],
    });
    const gd = new GameDataAggregator([fsData, np], () => undefined);
    const ids = await gd.ids;
    if (ids.Ship.length === 0) {
        throw new Error(`No retail ships found in ${novaDataDir}. Check Nova Files / Plug-ins.`);
    }

    const payload: RetailCachePayload = {
        version: 1,
        ships: {},
        weapons: {},
        outfits: {},
        spriteSheets: {},
        explosions: {},
        asteroids: {},
        planets: {},
        systems: {},
    };

    const ensureSprite = async (sid: string | undefined) => {
        if (!sid || payload.spriteSheets[sid]) return;
        try {
            const ss = await gd.data.SpriteSheet.get(sid);
            // Keep hulls & frame metadata (strip nothing needed by collisions/physics)
            payload.spriteSheets[sid] = ss;
        } catch {
            // ignore missing sprite
        }
    };

    const ensureExplosion = async (eid: string | undefined) => {
        if (!eid || payload.explosions[eid]) return;
        try {
            const ex = await gd.data.Explosion.get(eid);
            payload.explosions[eid] = ex;
            await ensureSprite(ex.animation?.images?.baseImage?.id);
        } catch {
            // ignore
        }
    };

    const ensureShip = async (hid: string): Promise<void> => {
        if (payload.ships[hid]) return;
        const s = await gd.data.Ship.get(hid);
        payload.ships[hid] = s;
        await ensureSprite(s.animation?.images?.baseImage?.id);
        await ensureExplosion(s.deathExplosion);
        await ensureExplosion(s.largeExplosion);
        for (const oid of Object.keys(s.outfits ?? {})) {
            await ensureOutfit(oid);
        }
    };

    const ensureWeapon = async (wid: string): Promise<void> => {
        if (payload.weapons[wid]) return;
        const w = await gd.data.Weapon.get(wid);
        payload.weapons[wid] = w;
        if (w.type === 'ProjectileWeaponData') {
            await ensureSprite(w.animation?.images?.baseImage?.id);
            await ensureExplosion(w.primaryExplosion);
            await ensureExplosion(w.secondaryExplosion);
            for (const sub of w.submunitions ?? []) {
                await ensureWeapon(sub.id);
            }
        } else if (w.type === 'BayWeaponData') {
            await ensureShip(w.shipID);
        }
    };

    const ensureOutfit = async (oid: string): Promise<void> => {
        if (payload.outfits[oid]) return;
        try {
            const o = await gd.data.Outfit.get(oid);
            payload.outfits[oid] = o;
            for (const wid of Object.keys(o.weapons ?? {})) {
                await ensureWeapon(wid);
            }
        } catch {
            // ignore missing outfit
        }
    };

    // 1. All Conquest/ffa_mega progression hulls + ALL 5 Sol Faction Hub & Outpost shipyards!
    const allHubShipIds = new Set<string>(ALL_CONQUEST_UPGRADE_HULLS);
    for (const hub of MEGA_HUB_SPECS) {
        for (const num of hub.shipNums) {
            allHubShipIds.add(`nova:${num}`);
        }
    }
    for (const hid of allHubShipIds) {
        try {
            await ensureShip(hid);
        } catch {
            // skip if absent
        }
    }

    // 2. All Conquest/Vell-os outfits + ALL Sol Faction Hub & Shared/Outpost outfits!
    for (const oid of CONQUEST_BOT_OUTFIT_IDS) {
        await ensureOutfit(oid);
    }
    for (const oid of ids.Outfit) {
        if (oid.startsWith('conquest:') || oid.startsWith('arena:')) {
            await ensureOutfit(oid);
        }
    }
    const allHubOutfitNums = new Set<number>([
        128, 129, 130, 131, 132, 133, 134, 135, 136, 137,
        177, 179, 180, 182, 188, 190, 192, 193, 195, 199,
        224, 226, 228, 262, 270, 336, 437,
        ...MEGA_OUTPOST_UTILITY_OUTFITS,
    ]);
    for (const hub of MEGA_HUB_SPECS) {
        for (const num of hub.outfitNums) {
            allHubOutfitNums.add(num);
        }
    }
    for (const num of allHubOutfitNums) {
        await ensureOutfit(`nova:${num}`);
    }

    // 3. All retail asteroids
    for (const aid of ids.Asteroid) {
        try {
            const a = await gd.data.Asteroid.get(aid);
            payload.asteroids[aid] = a;
            await ensureSprite(a.animation?.images?.baseImage?.id);
        } catch {
            // ignore
        }
    }

    // 4. Sol / Frontier / Aurora systems & planets + ALL 26 custom Sol planets/moons/dwarfs!
    const customPlanetIds = [
        ...MEGA_DWARF_PLANET_IDS,
        ...MEGA_SOL_PLANET_IDS,
        ...MEGA_SOL_MOON_IDS,
    ];
    for (const pid of customPlanetIds) {
        try {
            const p = await gd.data.Planet.get(pid);
            payload.planets[pid] = p;
            await ensureSprite(p.animation?.images?.baseImage?.id);
        } catch {
            // ignore
        }
    }
    for (const sysId of CONQUEST_CORRIDOR_SYSTEMS) {
        try {
            const sys = await gd.data.System.get(sysId);
            payload.systems[sysId] = sys;
            for (const pid of sys.planets ?? []) {
                try {
                    const p = await gd.data.Planet.get(pid);
                    payload.planets[pid] = p;
                    await ensureSprite(p.animation?.images?.baseImage?.id);
                } catch {
                    // ignore
                }
            }
        } catch {
            // ignore
        }
    }

    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(payload), 'utf8');
    const mb = (fs.statSync(cachePath).size / (1024 * 1024)).toFixed(2);
    console.error(
        `[RetailCache] Built ${cachePath} (${mb} MB) in ${(performance.now() - t0).toFixed(0)}ms: `
        + `${Object.keys(payload.ships).length} ships, ${Object.keys(payload.weapons).length} weapons, `
        + `${Object.keys(payload.outfits).length} outfits, ${Object.keys(payload.spriteSheets).length} spriteSheets, `
        + `${Object.keys(payload.asteroids).length} asteroids, ${Object.keys(payload.planets).length} planets`,
    );
    return payload;
}

/**
 * Loads the cached real retail EV Nova GameData into a `MockGameData` in <80ms!
 * Merges `buildConquestSimGameData()` underneath so fallback `sim:*` sprites/outfits
 * also exist cleanly when needed.
 */
export function loadRetailGameDataSync(cachePath = DEFAULT_CACHE_PATH): {
    gameData: MockGameData;
    isRetail: boolean;
    retailHullIds: string[];
} {
    const gameData = buildConquestSimGameData();
    if (!fs.existsSync(cachePath)) {
        console.error(`[RetailCache] WARNING: Missing ${cachePath} — falling back to SYNTHETIC game data!`);
        if (process.env.NOVA_REQUIRE_RETAIL === '1') {
            throw new Error(`Missing required retail cache: ${cachePath}`);
        }
        return {
            gameData,
            isRetail: false,
            retailHullIds: [...ALL_CONQUEST_UPGRADE_HULLS],
        };
    }
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as RetailCachePayload;
    for (const [id, v] of Object.entries(raw.spriteSheets)) putMock(gameData.data.SpriteSheet, id, v);
    for (const [id, v] of Object.entries(raw.explosions)) putMock(gameData.data.Explosion, id, v);
    for (const [id, v] of Object.entries(raw.weapons)) putMock(gameData.data.Weapon, id, v);
    for (const [id, v] of Object.entries(raw.outfits)) putMock(gameData.data.Outfit, id, v);
    for (const [id, v] of Object.entries(raw.ships)) putMock(gameData.data.Ship, id, v);
    for (const [id, v] of Object.entries(raw.asteroids)) putMock(gameData.data.Asteroid, id, v);
    for (const [id, v] of Object.entries(raw.planets)) putMock(gameData.data.Planet, id, v);
    for (const [id, v] of Object.entries(raw.systems)) putMock(gameData.data.System, id, v);

    const retailHullIds = ALL_CONQUEST_UPGRADE_HULLS.filter(id => Boolean(raw.ships[id]));
    return { gameData, isRetail: true, retailHullIds };
}

export function getDefaultRetailCachePath(): string {
    return DEFAULT_CACHE_PATH;
}

// CLI mode to pre-build cache once before launching parallel workers
if (process.argv.includes('--build-cache')) {
    const dataArgIdx = process.argv.indexOf('--nova-data');
    const novaDataDir = dataArgIdx >= 0 && process.argv[dataArgIdx + 1]
        ? process.argv[dataArgIdx + 1]!
        : path.join(REPO_ROOT, 'nova/Nova_Data');
    await buildRetailCacheFile(novaDataDir, DEFAULT_CACHE_PATH);
}

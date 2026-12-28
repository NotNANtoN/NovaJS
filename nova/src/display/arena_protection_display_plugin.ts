import { Emit, UUID } from 'nova_ecs/arg_types';
import { wrappedDistSq } from 'nova_ecs/datatypes/position';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import type { GameDataInterface } from 'novadatainterface/GameDataInterface';
import type { SpriteSheetFramesData } from 'novadatainterface/SpriteSheetData';
import * as PIXI from 'pixi.js';
import { dataPath } from '../common/GameDataPaths';
import { sameResourceId } from '../common/resource_id';
import {
    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    ArenaProtectionComponent,
    ArenaProtectionStatus,
    isPlanetHostileToStatus,
    isPlanetWarningStatus,
} from '../nova_plugin/arena_protection';
import { isStellarInhabited } from '../nova_plugin/conquest_cargo';
import { isArenaMode } from '../nova_plugin/conquest_config';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { PlanetComponent, PlanetDataComponent } from '../nova_plugin/planet_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { isArenaRealmMode, RealmModeResource } from '../nova_plugin/realm';
import { SoundEvent } from '../nova_plugin/sound_event';
import { targetableStellars } from '../nova_plugin/stellar_visibility';
import { ObjectDrawSystem } from './animation_graphic_plugin';
import {
    COMM_COLOR_NOTICE,
    COMM_COLOR_WARNING,
    CommStatusBarResource,
} from './comm_status_bar_plugin';
import { Space } from './space_resource';
import { getTexturesFromFramesCached, texturesFromFrames } from './textures_from_frames';
import {
    isPointInViewport,
    isSegmentInViewport,
    ViewportBoundsResource,
} from './viewport_culling';

export const PORT_SENTRY_COUNT = 4;
const PORT_SENTRY_ORBIT_SPEED_RAD_PER_SEC = 0.16;
const PORT_SENTRY_DISPLAY_SIZE = 38;
const PORT_BEAM_LIFETIME_MS = 460;
const PORT_SENTRY_CULL_RADIUS = 3_200;
const PORT_SENTRY_SOUND_RANGE_SQ = 1_800 ** 2;
const ASSET_RETRY_BACKOFF_MS = 30_000;
const EMP_EXPLOSION_SPRITE_ID = 'nova:4010'; // Retail EV Nova expl nova:135 (EMP Torpedo electric starburst)
const EMP_WEAPON_SOUND_ID = 'nova:227';      // Retail EV Nova EMP Torpedo sound
const TWO_PI = Math.PI * 2;

type PortSentryAttackStyle =
    | 'fed_twin_laser'
    | 'auroran_railgun'
    | 'polaris_biorelay'
    | 'pirate_flak_rocket'
    | 'rebel_grav_lance'
    | 'venus_plasma_arc'
    | 'triton_cryo_beam';

export interface PortSentryStyleSpec {
    readonly style: PortSentryAttackStyle;
    readonly spriteUrl: string;
    readonly muzzleOffset: number;
    readonly hullColor: number;
    readonly trimColor: number;
    readonly calmColor: number;
    readonly beamOuterColor: number;
    readonly beamCoreColor: number;
    readonly projectileSpriteId?: string;
    readonly explosionSpriteId: string;
    readonly explosionTint?: number;
    readonly explosionAdd?: boolean;
    readonly soundId: string;
}

const PORT_SENTRY_STYLES: Readonly<Record<PortSentryAttackStyle, PortSentryStyleSpec>> = {
    fed_twin_laser: {
        style: 'fed_twin_laser',
        spriteUrl: '/assets/sentry_fed.webp',
        muzzleOffset: 15,
        hullColor: 0x626b76,
        trimColor: 0xb2becb,
        calmColor: 0x6cb8e6,
        beamOuterColor: 0xff3b1f,       // Authentic EV Nova Heavy Blaster / Fed Laser crimson-amber corona
        beamCoreColor: 0xfff4c8,
        projectileSpriteId: 'nova:204', // Retail EV Nova Heavy Blaster Turret bolt
        explosionSpriteId: 'nova:4000', // Retail EV Nova expl nova:128 fiery plasma detonation
        explosionAdd: true,
        soundId: 'nova:206',            // Retail EV Nova Heavy Blaster Turret sound
    },
    auroran_railgun: {
        style: 'auroran_railgun',
        spriteUrl: '/assets/sentry_auroran.webp',
        muzzleOffset: 17,
        hullColor: 0x5c4a42,
        trimColor: 0xb68b6c,
        calmColor: 0xd94848,
        beamOuterColor: 0x1d7aff,       // Authentic EV Nova 200mm Railgun cobalt-sapphire plasma wake (#1242ff)
        beamCoreColor: 0xe8f8ff,
        projectileSpriteId: 'nova:230', // Retail EV Nova Fixed Railgun (200mm) 75px streak
        explosionSpriteId: 'nova:4016', // Retail EV Nova expl nova:138 200mm Railgun shockwave flare
        explosionAdd: true,
        soundId: 'nova:215',            // Retail EV Nova 200mm Railgun crack
    },
    polaris_biorelay: {
        style: 'polaris_biorelay',
        spriteUrl: '/assets/sentry_polaris.webp',
        muzzleOffset: 15,
        hullColor: 0x4b4768,
        trimColor: 0x9aa4cf,
        calmColor: 0x9c7cff,
        beamOuterColor: 0xd946ef,       // Authentic EV Nova Polaron Cannon (#ff73e2) + Pulse Laser (#ff00ff)
        beamCoreColor: 0xffd6ff,
        projectileSpriteId: 'nova:222', // Retail EV Nova Polaron Torp magenta star-plasma
        explosionSpriteId: 'nova:4022', // Retail EV Nova expl nova:141 Polaron crystalline burst
        explosionAdd: true,
        soundId: 'nova:210',            // Retail EV Nova Polaron Cannon sound
    },
    pirate_flak_rocket: {
        style: 'pirate_flak_rocket',
        spriteUrl: '/assets/sentry_pirate.webp',
        muzzleOffset: 16,
        hullColor: 0x58534d,
        trimColor: 0xa49582,
        calmColor: 0xd67c32,
        beamOuterColor: 0xf97316,       // Authentic EV Nova Storm Chaingun + Hellhound Missile (#fa4e19)
        beamCoreColor: 0xfff0ad,
        projectileSpriteId: 'nova:242', // Retail EV Nova Hellhound Missile winged sprite
        explosionSpriteId: 'nova:4024', // Retail EV Nova expl nova:142 Hellhound ember detonation
        explosionAdd: true,
        soundId: 'nova:217',            // Retail EV Nova Raven Rocket / salvo sound
    },
    rebel_grav_lance: {
        style: 'rebel_grav_lance',
        spriteUrl: '/assets/sentry_rebel.webp',
        muzzleOffset: 14,
        hullColor: 0x45584e,
        trimColor: 0x93b8a2,
        calmColor: 0x4cc980,
        beamOuterColor: 0x00e962,       // Authentic EV Nova Thunderhead Lance (#00e962) + Graviton Beam
        beamCoreColor: 0xe6fff0,
        explosionSpriteId: 'nova:4020', // Retail EV Nova expl nova:140 energy pulse (tinted emerald)
        explosionTint: 0x4cff96,
        explosionAdd: true,
        soundId: 'nova:224',            // Retail EV Nova Thunderhead Lance sound
    },
    venus_plasma_arc: {
        style: 'venus_plasma_arc',
        spriteUrl: '/assets/sentry_venus.webp',
        muzzleOffset: 16,
        hullColor: 0x705d3f,
        trimColor: 0xcab07b,
        calmColor: 0xe2b857,
        beamOuterColor: 0xff8400,       // Authentic EV Nova Fusion Pulse (#ff7400) + Solar Lance (#ffff00)
        beamCoreColor: 0xffffd4,
        projectileSpriteId: 'nova:218', // Retail EV Nova Fusion Pulse plasma fireball
        explosionSpriteId: 'nova:4008', // Retail EV Nova expl nova:134 Fusion Pulse golden shockwave ring
        explosionAdd: true,
        soundId: 'nova:202',            // Retail EV Nova Fusion Pulse Cannon sound
    },
    triton_cryo_beam: {
        style: 'triton_cryo_beam',
        spriteUrl: '/assets/sentry_triton.webp',
        muzzleOffset: 15,
        hullColor: 0x566876,
        trimColor: 0xa8c6db,
        calmColor: 0x82d8f5,
        beamOuterColor: 0x07e8ff,       // Authentic EV Nova Winter Tempest (#07fff7) + Ion Cannon (#34c2ff)
        beamCoreColor: 0xf0ffff,
        projectileSpriteId: 'nova:238', // Retail EV Nova Enormous Ion radiant comet orb
        explosionSpriteId: 'nova:4012', // Retail EV Nova expl nova:136 icy blue-white kinetic flare
        explosionAdd: true,
        soundId: 'nova:235',            // Retail EV Nova Winter Tempest sound
    },
};

const sentryTextureCache = new Map<PortSentryAttackStyle, PIXI.Texture>();
const sentryTextureInflight = new Map<PortSentryAttackStyle, Promise<PIXI.Texture | undefined>>();
const sentryTextureRetryAfter = new Map<PortSentryAttackStyle, number>();
const retailSheetCache = new Map<string, PIXI.Texture[]>();
const retailSheetInflight = new Map<string, Promise<PIXI.Texture[] | undefined>>();
const retailSheetRetryAfter = new Map<string, number>();
let cachedSentryCoronaTexture: PIXI.Texture | undefined;
let cachedSentryGlowTexture: PIXI.Texture | undefined;

function getSentryCoronaTexture(): PIXI.Texture {
    if (cachedSentryCoronaTexture && !cachedSentryCoronaTexture.destroyed) {
        return cachedSentryCoronaTexture;
    }
    const width = 4;
    const height = 64;
    const pixels = new Uint8Array(width * height * 4);
    const half = (height - 1) / 2;
    for (let y = 0; y < height; y++) {
        const dist = Math.abs(y - half) / half;
        // Exact same smooth quadratic falloff used by EV Nova BeamDisplaySystem
        const alpha = Math.max(0, Math.min(255, Math.round(Math.pow(1 - dist, 2.2) * 255)));
        for (let x = 0; x < width; x++) {
            const idx = (y * width + x) * 4;
            pixels[idx] = 255;
            pixels[idx + 1] = 255;
            pixels[idx + 2] = 255;
            pixels[idx + 3] = alpha;
        }
    }
    const source = new PIXI.BufferImageSource({ resource: pixels, width, height });
    source.style.scaleMode = 'linear';
    cachedSentryCoronaTexture = new PIXI.Texture({ source });
    return cachedSentryCoronaTexture;
}

function getSentryGlowTexture(): PIXI.Texture {
    if (cachedSentryGlowTexture && !cachedSentryGlowTexture.destroyed) {
        return cachedSentryGlowTexture;
    }
    const size = 64;
    const pixels = new Uint8Array(size * size * 4);
    const half = (size - 1) / 2;
    for (let y = 0; y < size; y++) {
        const dy = (y - half) / half;
        for (let x = 0; x < size; x++) {
            const dx = (x - half) / half;
            const r = Math.min(1, Math.hypot(dx, dy));
            const alpha = Math.max(0, Math.min(255, Math.round(Math.pow(1 - r, 2.4) * 255)));
            const idx = (y * size + x) * 4;
            pixels[idx] = 255;
            pixels[idx + 1] = 255;
            pixels[idx + 2] = 255;
            pixels[idx + 3] = alpha;
        }
    }
    const source = new PIXI.BufferImageSource({ resource: pixels, width: size, height: size });
    source.style.scaleMode = 'linear';
    cachedSentryGlowTexture = new PIXI.Texture({ source });
    return cachedSentryGlowTexture;
}

function loadRetailSheet(
    spriteId: string,
    gameData?: GameDataInterface,
): Promise<PIXI.Texture[] | undefined> {
    const cached = retailSheetCache.get(spriteId);
    if (cached && cached.length > 0 && !cached[0]!.destroyed) {
        return Promise.resolve(cached);
    }
    const gottenFrames = (gameData?.data?.SpriteSheetFrames as unknown as {
        gotten?: Record<string, SpriteSheetFramesData>;
    })?.gotten?.[spriteId];
    if (gottenFrames) {
        const syncTex = getTexturesFromFramesCached(gottenFrames);
        if (syncTex && syncTex.length > 0 && !syncTex[0]!.destroyed) {
            retailSheetCache.set(spriteId, syncTex);
            retailSheetRetryAfter.delete(spriteId);
            return Promise.resolve(syncTex);
        }
    }
    const inflight = retailSheetInflight.get(spriteId);
    if (inflight) {
        return inflight;
    }
    const retryAfter = retailSheetRetryAfter.get(spriteId);
    if (retryAfter !== undefined && Date.now() < retryAfter) {
        return Promise.resolve(undefined);
    }
    const canUseGameData = typeof gameData?.data?.SpriteSheetFrames?.get === 'function';
    const canFetchBrowser = typeof window !== 'undefined' && typeof Image !== 'undefined';
    if (!canUseGameData && !canFetchBrowser) {
        return Promise.resolve(undefined);
    }

    const promise = (async (): Promise<PIXI.Texture[] | undefined> => {
        let framesData: SpriteSheetFramesData | undefined;
        if (canUseGameData) {
            framesData = await gameData!.data.SpriteSheetFrames.get(spriteId);
        } else {
            const cleanBase = dataPath.endsWith('/') ? dataPath.slice(0, -1) : dataPath;
            const res = await fetch(`${cleanBase}/SpriteSheetFrames/${encodeURIComponent(spriteId)}.json`);
            if (!res.ok) {
                throw new Error(`HTTP ${res.status}`);
            }
            const raw = await res.json() as { data?: SpriteSheetFramesData } | SpriteSheetFramesData;
            framesData = (raw && typeof raw === 'object' && 'data' in raw && raw.data
                ? raw.data
                : raw) as SpriteSheetFramesData;
        }
        if (!framesData || !framesData.frames) {
            throw new Error(`Missing SpriteSheetFrames for ${spriteId}`);
        }
        const textures = await texturesFromFrames(framesData);
        if (textures.length === 0 || textures[0]!.destroyed) {
            throw new Error(`Empty textures for ${spriteId}`);
        }
        retailSheetCache.set(spriteId, textures);
        retailSheetRetryAfter.delete(spriteId);
        return textures;
    })().catch(() => {
        retailSheetRetryAfter.set(spriteId, Date.now() + ASSET_RETRY_BACKOFF_MS);
        return undefined;
    }).finally(() => {
        retailSheetInflight.delete(spriteId);
    });

    retailSheetInflight.set(spriteId, promise);
    return promise;
}

function getOrLoadRetailSheet(
    spriteId: string,
    gameData?: GameDataInterface,
): PIXI.Texture[] | undefined {
    const cached = retailSheetCache.get(spriteId);
    if (cached && cached.length > 0 && !cached[0]!.destroyed) {
        return cached;
    }
    const gottenFrames = (gameData?.data?.SpriteSheetFrames as unknown as {
        gotten?: Record<string, SpriteSheetFramesData>;
    })?.gotten?.[spriteId];
    if (gottenFrames) {
        const syncTex = getTexturesFromFramesCached(gottenFrames);
        if (syncTex && syncTex.length > 0 && !syncTex[0]!.destroyed) {
            retailSheetCache.set(spriteId, syncTex);
            retailSheetRetryAfter.delete(spriteId);
            return syncTex;
        }
    }
    void loadRetailSheet(spriteId, gameData);
    return undefined;
}

function loadSentryTexture(spec: PortSentryStyleSpec): Promise<PIXI.Texture | undefined> {
    const cached = sentryTextureCache.get(spec.style);
    if (cached && !cached.destroyed) {
        return Promise.resolve(cached);
    }
    const inflight = sentryTextureInflight.get(spec.style);
    if (inflight) {
        return inflight;
    }
    const retryAfter = sentryTextureRetryAfter.get(spec.style);
    if (retryAfter !== undefined && Date.now() < retryAfter) {
        return Promise.resolve(undefined);
    }
    if (typeof window === 'undefined' || typeof Image === 'undefined') {
        return Promise.resolve(undefined);
    }

    const promise = PIXI.Assets.load<PIXI.Texture>(spec.spriteUrl).then(tex => {
        if (!tex || tex.destroyed) {
            throw new Error(`Invalid sentry texture ${spec.spriteUrl}`);
        }
        sentryTextureCache.set(spec.style, tex);
        sentryTextureRetryAfter.delete(spec.style);
        return tex;
    }).catch(() => {
        sentryTextureRetryAfter.set(spec.style, Date.now() + ASSET_RETRY_BACKOFF_MS);
        return undefined;
    }).finally(() => {
        sentryTextureInflight.delete(spec.style);
    });

    sentryTextureInflight.set(spec.style, promise);
    return promise;
}

function getOrLoadSentryTexture(spec: PortSentryStyleSpec): PIXI.Texture | undefined {
    const cached = sentryTextureCache.get(spec.style);
    if (cached && !cached.destroyed) {
        return cached;
    }
    void loadSentryTexture(spec);
    return undefined;
}

/** Warms all 7 pre-rendered EV Nova orbital sentry sprites plus retail weapon/explosion sheets. */
async function preloadPortSentryTextures(gameData?: GameDataInterface): Promise<void> {
    if (typeof window === 'undefined' || typeof Image === 'undefined') {
        return;
    }
    const sheetIds = new Set<string>([EMP_EXPLOSION_SPRITE_ID]);
    for (const spec of Object.values(PORT_SENTRY_STYLES)) {
        if (spec.projectileSpriteId) sheetIds.add(spec.projectileSpriteId);
        sheetIds.add(spec.explosionSpriteId);
    }
    await Promise.all([
        ...Object.values(PORT_SENTRY_STYLES).map(spec => loadSentryTexture(spec)),
        ...[...sheetIds].map(spriteId => loadRetailSheet(spriteId, gameData)),
    ]);
}

export function resolvePortSentryStyle(
    planetId: string | undefined,
    planetName?: string,
    government?: number,
): PortSentryStyleSpec {
    const id = planetId?.trim().toLowerCase() ?? '';
    const name = planetName?.trim().toLowerCase() ?? '';

    if (sameResourceId(id, 'nova:128') || name === 'earth') {
        return PORT_SENTRY_STYLES.fed_twin_laser;
    }
    if (sameResourceId(id, 'nova:158') || sameResourceId(id, 'conquest:sol_mars') || name === 'mars') {
        return PORT_SENTRY_STYLES.auroran_railgun;
    }
    if (sameResourceId(id, 'nova:160') || name === 'europa') {
        return PORT_SENTRY_STYLES.polaris_biorelay;
    }
    if (sameResourceId(id, 'conquest:dwarf_ceres') || name === 'ceres') {
        return PORT_SENTRY_STYLES.pirate_flak_rocket;
    }
    if (sameResourceId(id, 'conquest:moon_titan') || name === 'titan') {
        return PORT_SENTRY_STYLES.rebel_grav_lance;
    }
    if (sameResourceId(id, 'conquest:sol_venus') || name === 'venus') {
        return PORT_SENTRY_STYLES.venus_plasma_arc;
    }
    if (sameResourceId(id, 'conquest:moon_triton') || name === 'triton') {
        return PORT_SENTRY_STYLES.triton_cryo_beam;
    }

    switch (government) {
        case 129:
            return PORT_SENTRY_STYLES.auroran_railgun;
        case 130:
        case 135:
            return PORT_SENTRY_STYLES.pirate_flak_rocket;
        case 131:
            return PORT_SENTRY_STYLES.polaris_biorelay;
        case 132:
            return PORT_SENTRY_STYLES.rebel_grav_lance;
        default:
            return PORT_SENTRY_STYLES.fed_twin_laser;
    }
}

function hashPlanetPhase(planetId: string): number {
    let h = 2166136261;
    for (let i = 0; i < planetId.length; i++) {
        h ^= planetId.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return ((h >>> 0) % 6283) / 1000;
}

export interface PortSentryPose {
    readonly index: number;
    readonly x: number;
    readonly y: number;
    readonly orbitAngle: number;
    readonly tangentAngle: number;
}

export function computePortSentryPose(
    planetX: number,
    planetY: number,
    planetId: string,
    sentryIndex: number,
    nowMs: number,
): PortSentryPose {
    const basePhase = hashPlanetPhase(planetId);
    const orbitAngle = basePhase
        + (nowMs * 0.001) * PORT_SENTRY_ORBIT_SPEED_RAD_PER_SEC
        + sentryIndex * ((Math.PI * 2) / PORT_SENTRY_COUNT);
    const x = planetX + Math.cos(orbitAngle) * ARENA_PORT_DEFENSE_ORBIT_RADIUS;
    const y = planetY + Math.sin(orbitAngle) * ARENA_PORT_DEFENSE_ORBIT_RADIUS;
    return {
        index: sentryIndex,
        x,
        y,
        orbitAngle,
        tangentAngle: orbitAngle + Math.PI * 0.5,
    };
}

export function pickNearestPortSentry(
    planetX: number,
    planetY: number,
    planetId: string,
    targetX: number,
    targetY: number,
    nowMs: number,
): PortSentryPose {
    let best = computePortSentryPose(planetX, planetY, planetId, 0, nowMs);
    let bestDistSq = wrappedDistSq(best.x, best.y, targetX, targetY);
    for (let i = 1; i < PORT_SENTRY_COUNT; i++) {
        const candidate = computePortSentryPose(planetX, planetY, planetId, i, nowMs);
        const distSq = wrappedDistSq(candidate.x, candidate.y, targetX, targetY);
        if (distSq < bestDistSq) {
            bestDistSq = distSq;
            best = candidate;
        }
    }
    return best;
}

type PortSentryAlertLevel = 'calm' | 'warning' | 'hostile';

export interface ResolvedPortSentryAlert {
    readonly alert: PortSentryAlertLevel;
    readonly localHostile: boolean;
    readonly localWarning: boolean;
    readonly targetX?: number;
    readonly targetY?: number;
    readonly targetInsidePerimeter: boolean;
}

export function resolvePortSentryAlertState(params: {
    planetId: string;
    planetX: number;
    planetY: number;
    ships: ReadonlyArray<{
        readonly uuid: string;
        readonly x: number;
        readonly y: number;
        readonly isLocal: boolean;
        readonly prot: ArenaProtectionStatus;
    }>;
}): ResolvedPortSentryAlert {
    const { planetId, planetX, planetY, ships } = params;
    const innerSq = (ARENA_PORT_DEFENSE_ORBIT_RADIUS + 40) ** 2;
    const warnTrackSq = (ARENA_PORT_DEFENSE_ORBIT_RADIUS + 180) ** 2;

    let localHostile = false;
    let localWarning = false;
    let localPos: { x: number; y: number } | undefined;

    let bestHostileInPerimeter: { x: number; y: number; distSq: number } | undefined;
    let bestWarningTarget: { x: number; y: number; distSq: number; inside: boolean } | undefined;

    for (let i = 0; i < ships.length; i++) {
        const ship = ships[i]!;
        const distSq = wrappedDistSq(ship.x, ship.y, planetX, planetY);
        if (ship.isLocal) {
            localPos = { x: ship.x, y: ship.y };
        }
        if (isPlanetHostileToStatus(ship.prot, planetId)) {
            if (ship.isLocal) {
                localHostile = true;
            }
            if (distSq <= innerSq) {
                if (!bestHostileInPerimeter || distSq < bestHostileInPerimeter.distSq) {
                    bestHostileInPerimeter = { x: ship.x, y: ship.y, distSq };
                }
            }
        } else if (isPlanetWarningStatus(ship.prot, planetId)) {
            if (ship.isLocal) {
                localWarning = true;
            }
            if (distSq <= warnTrackSq || ship.isLocal) {
                const inside = distSq <= innerSq;
                if (!bestWarningTarget || distSq < bestWarningTarget.distSq) {
                    bestWarningTarget = { x: ship.x, y: ship.y, distSq, inside };
                }
            }
        }
    }

    if (bestHostileInPerimeter) {
        return {
            alert: 'hostile',
            localHostile,
            localWarning,
            targetX: bestHostileInPerimeter.x,
            targetY: bestHostileInPerimeter.y,
            targetInsidePerimeter: true,
        };
    }
    if (localHostile) {
        const trackLocal = localPos
            && wrappedDistSq(localPos.x, localPos.y, planetX, planetY) <= 1_400 ** 2;
        return {
            alert: 'hostile',
            localHostile: true,
            localWarning,
            ...(trackLocal && localPos ? { targetX: localPos.x, targetY: localPos.y } : {}),
            targetInsidePerimeter: false,
        };
    }
    if (bestWarningTarget) {
        return {
            alert: 'warning',
            localHostile: false,
            localWarning,
            targetX: bestWarningTarget.x,
            targetY: bestWarningTarget.y,
            targetInsidePerimeter: bestWarningTarget.inside,
        };
    }
    return {
        alert: 'calm',
        localHostile: false,
        localWarning: false,
        targetInsidePerimeter: false,
    };
}

interface ActivePortBeam {
    planetId: string;
    sentryIndex: number;
    style: PortSentryStyleSpec;
    targetUuid: string;
    fromX: number;
    fromY: number;
    toX: number;
    toY: number;
    emp: boolean;
    startedAt: number;
    expiresAt: number;
    seed: number;
}

class FxSpritePool {
    readonly container: PIXI.Container;
    private readonly sprites: PIXI.Sprite[] = [];
    private activeCount = 0;
    private prevActiveCount = 0;

    constructor(label: string, zIndex: number) {
        this.container = new PIXI.Container();
        this.container.label = label;
        this.container.zIndex = zIndex;
    }

    beginFrame(): void {
        for (let i = 0; i < this.prevActiveCount; i++) {
            const s = this.sprites[i];
            if (s && !s.destroyed) {
                s.visible = false;
            }
        }
        this.prevActiveCount = 0;
        this.activeCount = 0;
    }

    acquire(texture: PIXI.Texture): PIXI.Sprite {
        const index = this.activeCount++;
        let sprite = this.sprites[index];
        if (!sprite || sprite.destroyed) {
            sprite = new PIXI.Sprite(texture);
            this.sprites[index] = sprite;
            this.container.addChild(sprite);
        } else if (sprite.texture !== texture) {
            sprite.texture = texture;
        }
        sprite.visible = true;
        sprite.scale.set(1, 1);
        sprite.rotation = 0;
        sprite.tint = 0xffffff;
        sprite.alpha = 1;
        sprite.blendMode = 'normal';
        sprite.anchor.set(0.5, 0.5);
        if (this.activeCount > this.prevActiveCount) {
            this.prevActiveCount = this.activeCount;
        }
        return sprite;
    }

    destroy(): void {
        this.sprites.length = 0;
        if (!this.container.destroyed) {
            this.container.destroy({ children: true });
        }
    }
}

interface CachedInhabitedPortEntry {
    id: string;
    name: string;
    x: number;
    y: number;
    govt?: number;
    style: PortSentryStyleSpec;
}

interface CachedProtectedShipEntry {
    uuid: string;
    x: number;
    y: number;
    isLocal: boolean;
    prot: ArenaProtectionStatus;
}

interface PortDefenseDisplayState {
    perimeterGraphics?: PIXI.Graphics;
    sentrySpriteContainer?: PIXI.Container;
    sentrySprites: Map<string, PIXI.Sprite>;
    activeSpriteKeys: Set<string>;
    sentryGraphics?: PIXI.Graphics;
    beamSpritePool?: FxSpritePool;
    beamGraphics?: PIXI.Graphics;
    lastSeqByUuid: Map<string, number>;
    seenUuids: Set<string>;
    beams: ActivePortBeam[];
    lastLocalSafeOrbit?: boolean;
    hadVisiblePorts: boolean;
    scratchInhabitedPorts: CachedInhabitedPortEntry[];
    scratchShipEntries: CachedProtectedShipEntry[];
    scratchShipPosByUuid: Map<string, { x: number; y: number }>;
    scratchJammedShips: Array<{ x: number; y: number; seed: number }>;
}

const PortDefenseDisplayResource =
    new Resource<PortDefenseDisplayState>('PortDefenseDisplayResource');

const ProtectedShipsQuery = new Query([
    UUID,
    ArenaProtectionComponent,
    MovementStateComponent,
] as const, 'PortDefenseBeamShips');

const LocalPlayerQuery = new Query([
    UUID,
    PlayerShipSelector,
    Optional(PlayerStateComponent),
    Optional(ArenaProtectionComponent),
    Optional(MovementStateComponent),
] as const, 'PortDefenseLocalPlayer');

const ArenaDisplayPlanetsQuery = new Query([
    UUID,
    PlanetComponent,
    MovementStateComponent,
    Optional(PlanetDataComponent),
] as const, 'PortDefenseDisplayPlanets');

function transformPoly(
    cx: number,
    cy: number,
    cos: number,
    sin: number,
    pts: readonly number[],
): number[] {
    const out = new Array<number>(pts.length);
    for (let i = 0; i < pts.length; i += 2) {
        const lx = pts[i]!;
        const ly = pts[i + 1]!;
        out[i] = cx + lx * cos - ly * sin;
        out[i + 1] = cy + lx * sin + ly * cos;
    }
    return out;
}

function drawSentryChassis(
    g: PIXI.Graphics,
    sx: number,
    sy: number,
    angle: number,
    spec: PortSentryStyleSpec,
    beaconColor: number,
    alert: PortSentryAlertLevel,
    pulse: number,
): void {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const px = (lx: number, ly: number) => sx + lx * cos - ly * sin;
    const py = (lx: number, ly: number) => sy + lx * sin + ly * cos;

    switch (spec.style) {
        case 'fed_twin_laser': {
            // Angular Federation brushed-gunmetal turret pod + twin dorsal fins + twin barrels
            g.poly(transformPoly(sx, sy, cos, sin, [-7, -5.5, 4, -4, 7.5, -2.5, 7.5, 2.5, 4, 4, -7, 5.5, -5.5, 0]))
                .fill({ color: spec.hullColor, alpha: 0.96 })
                .stroke({ width: 1, color: spec.trimColor, alpha: 0.85 });
            // Twin parallel barrels
            g.moveTo(px(4, -3.2), py(4, -3.2)).lineTo(px(11.5, -3.2), py(11.5, -3.2))
                .stroke({ width: 1.6, color: spec.trimColor, alpha: 0.95 });
            g.moveTo(px(4, 3.2), py(4, 3.2)).lineTo(px(11.5, 3.2), py(11.5, 3.2))
                .stroke({ width: 1.6, color: spec.trimColor, alpha: 0.95 });
            break;
        }
        case 'auroran_railgun': {
            // Heavy armored Auroran iron/bronze hexagonal railgun bastion with elongated rails
            g.poly(transformPoly(sx, sy, cos, sin, [-8, -5.5, 2, -6.5, 6.5, -3, 6.5, 3, 2, 6.5, -8, 5.5]))
                .fill({ color: spec.hullColor, alpha: 0.97 })
                .stroke({ width: 1.1, color: spec.trimColor, alpha: 0.88 });
            g.moveTo(px(5, -2.2), py(5, -2.2)).lineTo(px(13.5, -1.6), py(13.5, -1.6))
                .stroke({ width: 1.5, color: spec.trimColor, alpha: 0.95 });
            g.moveTo(px(5, 2.2), py(5, 2.2)).lineTo(px(13.5, 1.6), py(13.5, 1.6))
                .stroke({ width: 1.5, color: spec.trimColor, alpha: 0.95 });
            break;
        }
        case 'polaris_biorelay': {
            // Curved iridescent organic crescent bio-node with swept fronds
            g.poly(transformPoly(sx, sy, cos, sin, [-6, -7.5, 1.5, -5, 8.5, -1.5, 6, 0, 8.5, 1.5, 1.5, 5, -6, 7.5, -3.5, 0]))
                .fill({ color: spec.hullColor, alpha: 0.96 })
                .stroke({ width: 1, color: spec.trimColor, alpha: 0.85 });
            g.circle(px(1, 0), py(1, 0), 2.5).fill({ color: beaconColor, alpha: 0.72 });
            break;
        }
        case 'pirate_flak_rocket': {
            // Asymmetric welded raider turret with offset gun + side rocket pod
            g.poly(transformPoly(sx, sy, cos, sin, [-7, -5, 3, -5.5, 6, -2, 6, 3.5, -1, 6, -7.5, 4]))
                .fill({ color: spec.hullColor, alpha: 0.96 })
                .stroke({ width: 1, color: spec.trimColor, alpha: 0.82 });
            g.moveTo(px(5, -2.5), py(5, -2.5)).lineTo(px(11.5, -2.5), py(11.5, -2.5))
                .stroke({ width: 1.7, color: spec.trimColor, alpha: 0.92 });
            g.poly(transformPoly(sx, sy, cos, sin, [0, 3.2, 7.5, 3.2, 7.5, 6.2, 0, 6.2]))
                .fill({ color: 0x3b3733, alpha: 0.96 })
                .stroke({ width: 0.9, color: spec.trimColor, alpha: 0.75 });
            break;
        }
        case 'rebel_grav_lance': {
            // Sleek chevron stealth winglet turret with split forward emitter fork
            g.poly(transformPoly(sx, sy, cos, sin, [-7.5, -7, 3, -3.5, 9.5, -2.2, 5, 0, 9.5, 2.2, 3, 3.5, -7.5, 7, -4.5, 0]))
                .fill({ color: spec.hullColor, alpha: 0.96 })
                .stroke({ width: 1, color: spec.trimColor, alpha: 0.88 });
            break;
        }
        case 'venus_plasma_arc': {
            // Pressurized brass-gold aerostat octagon buoy + thermal radiator vanes
            g.poly(transformPoly(sx, sy, cos, sin, [-5.5, -4, 0, -6, 6, -3.5, 8.5, 0, 6, 3.5, 0, 6, -5.5, 4]))
                .fill({ color: spec.hullColor, alpha: 0.96 })
                .stroke({ width: 1, color: spec.trimColor, alpha: 0.9 });
            g.moveTo(px(-3, -6.5), py(-3, -6.5)).lineTo(px(2, -6.5), py(2, -6.5))
                .stroke({ width: 1.2, color: spec.trimColor, alpha: 0.8 });
            g.moveTo(px(-3, 6.5), py(-3, 6.5)).lineTo(px(2, 6.5), py(2, 6.5))
                .stroke({ width: 1.2, color: spec.trimColor, alpha: 0.8 });
            break;
        }
        case 'triton_cryo_beam': {
            // Crystalline pale-slate needle turret with tri-fin cryo emitter
            g.poly(transformPoly(sx, sy, cos, sin, [-7.5, -4.5, 0, -5.5, 11, 0, 0, 5.5, -7.5, 4.5, -5, 0]))
                .fill({ color: spec.hullColor, alpha: 0.96 })
                .stroke({ width: 1, color: spec.trimColor, alpha: 0.9 });
            break;
        }
    }

    // Core sensor / status lamp (calm faction light, amber warning, crimson hostile)
    const lampAlpha = alert === 'calm' ? 0.78 : (0.72 + 0.28 * pulse);
    const lampRadius = alert === 'calm' ? 1.8 : 2.3;
    g.circle(px(0.5, 0), py(0.5, 0), lampRadius).fill({ color: beaconColor, alpha: lampAlpha });
    if (alert !== 'calm') {
        g.circle(px(0.5, 0), py(0.5, 0), lampRadius + 2.4)
            .stroke({ width: 1.1, color: beaconColor, alpha: (0.35 + 0.35 * pulse) });
    }
}

function drawSentrySpriteAlertBeacon(
    g: PIXI.Graphics,
    sx: number,
    sy: number,
    angle: number,
    beaconColor: number,
    alert: PortSentryAlertLevel,
    pulse: number,
): void {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const bx = sx + 2 * cos;
    const by = sy + 2 * sin;
    if (alert === 'calm') {
        // Subtle calm navigation pinpoint so the pre-rendered EV Nova hull art reads cleanly
        g.circle(bx, by, 1.4).fill({ color: beaconColor, alpha: 0.42 + 0.18 * pulse });
        return;
    }
    // Crisp pulsing yellow caution / crimson hostile sensor beacon over the sprite's turret hub
    g.circle(bx, by, 4.4 + 1.1 * pulse).fill({ color: beaconColor, alpha: 0.24 + 0.16 * pulse });
    g.circle(bx, by, 2.1).fill({ color: beaconColor, alpha: 0.82 + 0.18 * pulse });
    g.circle(bx, by, 1.0).fill({ color: 0xfff8e6, alpha: 0.85 });
}

function drawSentryCone(
    g: PIXI.Graphics,
    sx: number,
    sy: number,
    aimAngle: number,
    length: number,
    halfSpreadRad: number,
    color: number,
    fillAlpha: number,
    sightlineLen = 0,
    sightlineAlpha = 0,
): void {
    // 8-step seamless volumetric searchlight taper: smooth continuous falloff with zero harsh cutoff or banding.
    const steps = 8;
    for (let i = 0; i < steps; i++) {
        const frac = 1 - i / steps;
        const r = length * frac;
        const spread = halfSpreadRad * (0.82 + 0.18 * frac);
        const lx = sx + Math.cos(aimAngle - spread) * r;
        const ly = sy + Math.sin(aimAngle - spread) * r;
        const rx = sx + Math.cos(aimAngle + spread) * r;
        const ry = sy + Math.sin(aimAngle + spread) * r;
        // Weight stronger near turret nozzle, smoothly vanishing toward tip
        const weight = 0.065 + 0.095 * (1 - frac);
        g.poly([sx, sy, lx, ly, rx, ry]).fill({ color, alpha: fillAlpha * weight });
    }
    if (sightlineLen > 0 && sightlineAlpha > 0) {
        const tipX = sx + Math.cos(aimAngle) * sightlineLen;
        const tipY = sy + Math.sin(aimAngle) * sightlineLen;
        g.moveTo(sx, sy).lineTo(tipX, tipY).stroke({ width: 0.8, color, alpha: sightlineAlpha });
    }
}

/**
 * True when the line segment from sentry `(sx, sy)` to target `(tx, ty)` clears
 * the planet's central body disk `(px, py)` so laser designators never poke
 * awkwardly through the planet from a far-side sentry.
 */
function sentryHasClearLineOfSight(
    sx: number,
    sy: number,
    tx: number,
    ty: number,
    px: number,
    py: number,
    bodyClearRadius = 72,
): boolean {
    const vx = tx - sx;
    const vy = ty - sy;
    const lenSq = vx * vx + vy * vy;
    if (lenSq < 1) return true;
    const t = Math.max(0, Math.min(1, ((px - sx) * vx + (py - sy) * vy) / lenSq));
    const closestX = sx + vx * t;
    const closestY = sy + vy * t;
    const dx = closestX - px;
    const dy = closestY - py;
    return dx * dx + dy * dy >= bodyClearRadius * bodyClearRadius;
}

function drawDashedArc(
    g: PIXI.Graphics,
    cx: number,
    cy: number,
    radius: number,
    startAngle: number,
    endAngle: number,
    segments: number,
    duty: number,
    width: number,
    color: number,
    alpha: number,
): void {
    const total = endAngle - startAngle;
    const step = total / Math.max(1, segments);
    for (let i = 0; i < segments; i++) {
        const a0 = startAngle + i * step;
        const a1 = a0 + step * duty;
        const x0 = cx + Math.cos(a0) * radius;
        const y0 = cy + Math.sin(a0) * radius;
        const x1 = cx + Math.cos(a1) * radius;
        const y1 = cy + Math.sin(a1) * radius;
        g.moveTo(x0, y0).lineTo(x1, y1).stroke({ width, color, alpha });
    }
}

function drawCoronaBeam(
    pool: FxSpritePool,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    coronaWidth: number,
    coreWidth: number,
    coronaColor: number,
    coreColor: number,
    alpha: number,
): void {
    const dx = toX - fromX;
    const dy = toY - fromY;
    const len = Math.hypot(dx, dy);
    if (len < 1) return;
    const angle = Math.atan2(dy, dx);

    const corona = pool.acquire(getSentryCoronaTexture());
    corona.anchor.set(0, 0.5);
    corona.position.set(fromX, fromY);
    corona.rotation = angle;
    corona.width = len;
    corona.height = Math.max(2, coronaWidth);
    corona.tint = coronaColor;
    corona.alpha = Math.min(1, alpha * 0.92);
    corona.blendMode = 'add';

    if (coreWidth > 0) {
        const core = pool.acquire(PIXI.Texture.WHITE);
        core.anchor.set(0, 0.5);
        core.position.set(fromX, fromY);
        core.rotation = angle;
        core.width = len;
        core.height = Math.max(1, coreWidth);
        core.tint = coreColor;
        core.alpha = Math.min(1, alpha);
        core.blendMode = 'add';
    }
}

function drawRadialGlow(
    pool: FxSpritePool,
    x: number,
    y: number,
    diameter: number,
    color: number,
    alpha: number,
): void {
    if (diameter <= 1 || alpha <= 0.01) return;
    const glow = pool.acquire(getSentryGlowTexture());
    glow.position.set(x, y);
    glow.width = diameter;
    glow.height = diameter;
    glow.tint = color;
    glow.alpha = Math.min(1, alpha);
    glow.blendMode = 'add';
}

function drawRetailDirectionalSprite(
    pool: FxSpritePool,
    frames: PIXI.Texture[] | undefined,
    x: number,
    y: number,
    travelAngleRad: number,
    scale: number,
    alpha: number,
    blendMode: 'normal' | 'add' = 'add',
    tint = 0xffffff,
): boolean {
    if (!frames || frames.length === 0) return false;
    // EV Nova 36/64-frame weapon sheets have frame 0 pointing North (-Y), rotating clockwise.
    const evnAngle = travelAngleRad + Math.PI * 0.5;
    const wrapped = ((evnAngle % TWO_PI) + TWO_PI) % TWO_PI;
    const step = TWO_PI / frames.length;
    const shifted = wrapped + step * 0.5;
    const rawFrame = Math.floor(shifted / step);
    const frameIndex = ((rawFrame % frames.length) + frames.length) % frames.length;
    const residual = (shifted - rawFrame * step) - step * 0.5;
    const tex = frames[frameIndex];
    if (!tex || tex.destroyed) return false;
    const sprite = pool.acquire(tex);
    sprite.position.set(x, y);
    sprite.scale.set(scale, scale);
    sprite.rotation = residual;
    sprite.alpha = Math.min(1, Math.max(0, alpha));
    sprite.blendMode = blendMode;
    sprite.tint = tint;
    return true;
}

function drawRetailExplosion(
    pool: FxSpritePool,
    frames: PIXI.Texture[] | undefined,
    x: number,
    y: number,
    progress01: number,
    scale: number,
    alpha = 1,
    blendMode: 'normal' | 'add' = 'add',
    tint = 0xffffff,
): boolean {
    if (!frames || frames.length === 0 || progress01 < 0 || progress01 >= 1) return false;
    const frameIndex = Math.min(frames.length - 1, Math.max(0, Math.floor(progress01 * frames.length)));
    const tex = frames[frameIndex];
    if (!tex || tex.destroyed) return false;
    const sprite = pool.acquire(tex);
    sprite.position.set(x, y);
    sprite.scale.set(scale, scale);
    sprite.alpha = Math.min(1, Math.max(0, alpha));
    sprite.blendMode = blendMode;
    sprite.tint = tint;
    return true;
}

function drawPixelSparkBurst(
    g: PIXI.Graphics,
    x: number,
    y: number,
    count: number,
    radius: number,
    progress: number,
    seed: number,
    primaryColor: number,
    secondaryColor: number,
    alpha: number,
): void {
    const spread = 0.25 + progress * 0.95;
    for (let i = 0; i < count; i++) {
        const a = seed * 1.9 + i * (TWO_PI / count) + Math.sin(seed + i * 3.7) * 0.35;
        const speedMul = 0.45 + ((Math.sin(seed * 2.3 + i * 5.1) + 1) * 0.5) * 0.7;
        const dist = radius * spread * speedMul;
        const px = x + Math.cos(a) * dist;
        const py = y + Math.sin(a) * dist;
        const size = i % 3 === 0 ? 2.4 : 1.7;
        g.rect(px - size * 0.5, py - size * 0.5, size, size)
            .fill({ color: i % 2 === 0 ? primaryColor : secondaryColor, alpha });
    }
}

function drawLightningPolyline(
    g: PIXI.Graphics,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    density: number,
    amplitude: number,
    phase: number,
    width: number,
    color: number,
    alpha: number,
): void {
    const dx = toX - fromX;
    const dy = toY - fromY;
    const len = Math.max(1, Math.hypot(dx, dy));
    const nx = -dy / len;
    const ny = dx / len;
    g.moveTo(fromX, fromY);
    for (let s = 1; s <= density; s++) {
        const t = s / (density + 1);
        const env = Math.sin(t * Math.PI);
        const jitter = Math.sin(phase * 3.1 + s * 2.71) * amplitude * env;
        const jitter2 = Math.cos(phase * 1.9 - s * 4.13) * (amplitude * 0.42) * env;
        g.lineTo(fromX + dx * t + nx * (jitter + jitter2), fromY + dy * t + ny * (jitter + jitter2));
    }
    g.lineTo(toX, toY);
    g.stroke({ width, color, alpha });
}

function drawEmpLightningBeam(
    pool: FxSpritePool,
    g: PIXI.Graphics,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    life: number,
    seed: number,
    nowMs: number,
    gameData?: GameDataInterface,
): void {
    const progress = 1 - life;
    const phase = Math.floor(nowMs / 45) * 1.7 + seed;

    // 1. Authentic EV Nova TripHammer / Ion soft additive electric-cyan GPU corona channel
    drawCoronaBeam(pool, fromX, fromY, toX, toY, 20 * (0.65 + 0.35 * life), 0, 0x34c2ff, 0xeaf8ff, 0.72 * life);
    drawRadialGlow(pool, fromX, fromY, 24 * life, 0x60d8ff, 0.9 * life);
    drawRadialGlow(pool, fromX, fromY, 11 * life, 0xffffff, 0.95 * life);

    // 2. Dual intertwined TripHammer high-frequency lightning arcs (lDens=10)
    drawLightningPolyline(g, fromX, fromY, toX, toY, 10, 9.5, phase, 3.6 * life, 0x34c2ff, 0.52 * life);
    drawLightningPolyline(g, fromX, fromY, toX, toY, 10, 9.5, phase, 1.6 * life, 0xf2fbff, 0.98 * life);
    drawLightningPolyline(g, fromX, fromY, toX, toY, 8, 6.2, phase + 4.2, 1.1 * life, 0xa8e8ff, 0.78 * life);

    // 3. REAL retail EV Nova EMP Torpedo starburst shockwave explosion (expl nova:135 -> nova:4010)
    const empExplFrames = getOrLoadRetailSheet(EMP_EXPLOSION_SPRITE_ID, gameData);
    const explProg = (progress - 0.04) / 0.92;
    const drewExpl = drawRetailExplosion(pool, empExplFrames, toX, toY, explProg, 0.85, Math.min(1, life * 1.25), 'add');
    drawRadialGlow(pool, toX, toY, 34 * (0.5 + 0.5 * life), 0x38bdf8, (drewExpl ? 0.55 : 0.85) * life);
    drawPixelSparkBurst(g, toX, toY, 12, 26, progress, seed, 0xd4ffff, 0x60d0ff, 0.9 * life);
}

function drawFactionAttackBeam(
    pool: FxSpritePool,
    g: PIXI.Graphics,
    beam: ActivePortBeam,
    life: number,
    nowMs: number,
    gameData?: GameDataInterface,
): void {
    const { fromX, fromY, toX, toY, style, seed } = beam;
    const dx = toX - fromX;
    const dy = toY - fromY;
    const len = Math.max(1, Math.hypot(dx, dy));
    const angle = Math.atan2(dy, dx);
    const ux = dx / len;
    const uy = dy / len;
    const nx = -uy;
    const ny = ux;
    const progress = 1 - life;

    const projFrames = style.projectileSpriteId
        ? getOrLoadRetailSheet(style.projectileSpriteId, gameData)
        : undefined;
    const explFrames = getOrLoadRetailSheet(style.explosionSpriteId, gameData);

    switch (style.style) {
        case 'fed_twin_laser': {
            // Twin parallel EV Nova GPU-corona Federation heavy lasers + Heavy Blaster bolts (nova:204)
            for (const side of [-4.4, 4.4]) {
                const fx = fromX + nx * side;
                const fy = fromY + ny * side;
                const tx = toX + nx * (side * 0.45);
                const ty = toY + ny * (side * 0.45);
                drawCoronaBeam(
                    pool,
                    fx,
                    fy,
                    tx,
                    ty,
                    12 * (0.6 + 0.4 * life),
                    2.2 * (0.65 + 0.35 * life),
                    style.beamOuterColor,
                    style.beamCoreColor,
                    life,
                );
                drawRadialGlow(pool, fx, fy, 16 * life, 0xffaa44, 0.85 * life);
                // Real retail Heavy Blaster bolt streaking cleanly down each barrel's beam channel
                const boltT = Math.min(1, progress * 1.9);
                if (boltT < 0.98) {
                    const bx = fx + (tx - fx) * boltT;
                    const by = fy + (ty - fy) * boltT;
                    drawRetailDirectionalSprite(pool, projFrames, bx, by, angle, 0.65, Math.min(1, life * 1.3), 'add');
                }
            }
            // Real retail EV Nova fiery plasma detonation (expl nova:128 -> nova:4000) + #ffbf00 hit sparks
            const explProg = (progress - 0.08) / 0.88;
            drawRetailExplosion(pool, explFrames, toX, toY, explProg, 0.95, Math.min(1, life * 1.3), 'add');
            drawRadialGlow(pool, toX, toY, 28 * life, 0xff5522, 0.72 * life);
            drawPixelSparkBurst(g, toX, toY, 10, 22, progress, seed, 0xffdd66, 0xff6622, 0.9 * life);
            break;
        }
        case 'auroran_railgun': {
            // AUTHENTIC EV NOVA 200mm RAILGUN (nova:158): cobalt-sapphire plasma wake (#1242ff) +
            // icy blue-white 75px slug sprite (nova:230) + supersonic shockwave flare (expl nova:138 -> nova:4016)
            drawCoronaBeam(
                pool,
                fromX,
                fromY,
                toX,
                toY,
                19 * (0.5 + 0.5 * life),
                2.8 * (0.6 + 0.4 * life),
                0x1d7aff,
                0xe8f8ff,
                life,
            );
            // Blinding cobalt-white muzzle flash + supersonic shock bloom
            drawRadialGlow(pool, fromX, fromY, 26 * life, 0x38a8ff, 0.92 * life);
            drawRadialGlow(pool, fromX, fromY, 11 * life, 0xffffff, life);
            // Real retail 200mm Railgun slug streak (nova:230, 64 directional frames)
            const slugT = Math.min(0.95, 0.14 + progress * 1.65);
            if (progress < 0.72) {
                drawRetailDirectionalSprite(
                    pool,
                    projFrames,
                    fromX + dx * slugT,
                    fromY + dy * slugT,
                    angle,
                    0.95,
                    Math.min(1, life * 1.35),
                    'add',
                );
            }
            // Authentic EV Nova railgun ionized blue pixel trail particles (trail color #1242ff)
            for (let e = 1; e <= 11; e++) {
                const frac = e / 12;
                const drift = Math.sin(seed * 1.7 + e * 2.4) * (3 + progress * 11);
                const ex = fromX + dx * frac + nx * drift;
                const ey = fromY + dy * frac + ny * drift;
                const sz = e % 3 === 0 ? 2.5 : 1.7;
                g.rect(ex - sz * 0.5, ey - sz * 0.5, sz, sz)
                    .fill({ color: e % 2 === 0 ? 0x7dd3fc : 0x1d7aff, alpha: 0.88 * life });
            }
            // Real retail EV Nova 200mm Railgun blue-white vertical shockwave flare (nova:4016)
            const explProg = (progress - 0.1) / 0.85;
            drawRetailExplosion(pool, explFrames, toX, toY, explProg, 1.35, Math.min(1, life * 1.35), 'add');
            drawRadialGlow(pool, toX, toY, 34 * life, 0x38a8ff, 0.82 * life);
            drawRadialGlow(pool, toX, toY, 14 * life, 0xffffff, 0.95 * life);
            drawPixelSparkBurst(g, toX, toY, 12, 26, progress, seed, 0xd8f4ff, 0x2575ff, 0.92 * life);
            break;
        }
        case 'polaris_biorelay': {
            // AUTHENTIC EV NOVA POLARIS POLARON CANNON (nova:141) + PULSE LASER (nova:146) + POLARON TORP (nova:222)
            const phase = Math.floor(nowMs / 48) * 1.6 + seed;
            // Broad lavender-magenta additive GPU Pulse Laser corona
            drawCoronaBeam(
                pool,
                fromX,
                fromY,
                toX,
                toY,
                21 * (0.55 + 0.45 * life),
                2.0 * life,
                0xd946ef,
                0xffdcff,
                0.9 * life,
            );
            // Authentic Polaron Cannon crackling magenta-violet lightning arc (#ff73e2 + #aeacff)
            drawLightningPolyline(g, fromX, fromY, toX, toY, 7, 7.5, phase, 3.0 * life, 0xaeacff, 0.65 * life);
            drawLightningPolyline(g, fromX, fromY, toX, toY, 7, 7.5, phase, 1.3 * life, 0xffa8f5, 0.95 * life);
            drawRadialGlow(pool, fromX, fromY, 22 * life, 0xd946ef, 0.85 * life);
            // Real retail Polaron star-plasma projectile pulsing down the beam toward target
            const orbT = Math.min(0.92, 0.12 + progress * 1.35);
            if (progress < 0.78) {
                const ox = fromX + dx * orbT;
                const oy = fromY + dy * orbT;
                drawRetailDirectionalSprite(pool, projFrames, ox, oy, angle, 0.72, Math.min(1, life * 1.3), 'add');
                drawRadialGlow(pool, ox, oy, 18 * life, 0xff66ff, 0.65 * life);
            }
            // Real retail EV Nova Polaron Torp crystalline magenta burst (expl nova:141 -> nova:4022)
            const explProg = (progress - 0.1) / 0.86;
            drawRetailExplosion(pool, explFrames, toX, toY, explProg, 0.72, Math.min(1, life * 1.3), 'add');
            drawRadialGlow(pool, toX, toY, 30 * life, 0xd946ef, 0.72 * life);
            drawPixelSparkBurst(g, toX, toY, 12, 24, progress, seed, 0xff99ff, 0x5ef5e2, 0.9 * life);
            break;
        }
        case 'pirate_flak_rocket': {
            // AUTHENTIC EV NOVA STORM CHAINGUN (nova:161) + HELLHOUND MISSILE SALVO (nova:242 + expl nova:142)
            // 1. Rapid Storm Chaingun kinetic tracer burst from upper rotary flak barrel
            drawRadialGlow(pool, fromX + nx * -4, fromY + ny * -4, 18 * life, 0xff9933, 0.85 * life);
            const dashes = 6;
            for (let d = 0; d < dashes; d++) {
                const t0 = ((d / dashes) + progress * 0.45) % 0.95;
                const t1 = Math.min(0.99, t0 + 0.085);
                const jitter = Math.sin(seed + d * 4.3) * 3.0;
                const x0 = fromX + nx * -3 + dx * t0 + nx * jitter;
                const y0 = fromY + ny * -3 + dy * t0 + ny * jitter;
                const x1 = fromX + nx * -3 + dx * t1 + nx * jitter;
                const y1 = fromY + ny * -3 + dy * t1 + ny * jitter;
                g.moveTo(x0, y0).lineTo(x1, y1)
                    .stroke({ width: 2.2 * life, color: 0xff9a3c, alpha: 0.78 * life });
                g.moveTo(x0, y0).lineTo(x1, y1)
                    .stroke({ width: 1.0 * life, color: 0xfff5cc, alpha: 0.96 * life });
            }
            // 2. Twin REAL retail EV Nova Hellhound Missiles (nova:242) curving aggressively with smoky trails
            const rocketT = Math.min(1, 0.14 + progress * 1.25);
            for (const side of [-1, 1]) {
                const bow = Math.sin(rocketT * Math.PI) * 20 * side;
                const rx = fromX + dx * rocketT + nx * bow;
                const ry = fromY + dy * rocketT + ny * bow;
                // Tangent angle along the curved missile arc so the winged Hellhound nose points accurately!
                const dBowDt = Math.cos(rocketT * Math.PI) * Math.PI * 20 * side;
                const rAngle = Math.atan2(dy + ny * dBowDt, dx + nx * dBowDt);

                // Authentic EV Nova Hellhound pixel-smoke exhaust plume (#b8a08a)
                for (let k = 1; k <= 7; k++) {
                    const tailT = Math.max(0, rocketT - k * 0.048);
                    const tailBow = Math.sin(tailT * Math.PI) * 20 * side;
                    const sx = fromX + dx * tailT + nx * tailBow + Math.sin(seed + k * 2.1 + side) * 1.8;
                    const sy = fromY + dy * tailT + ny * tailBow + Math.cos(seed + k * 1.7 - side) * 1.8;
                    const rSmoke = (2.6 - k * 0.22) * (0.65 + 0.35 * life);
                    g.circle(sx, sy, Math.max(1, rSmoke))
                        .fill({ color: k <= 2 ? 0xff9a3c : 0xb8a08a, alpha: (0.72 - k * 0.08) * life });
                }
                if (rocketT < 0.96) {
                    drawRadialGlow(pool, rx - Math.cos(rAngle) * 7, ry - Math.sin(rAngle) * 7, 13 * life, 0xff6a1a, 0.85 * life);
                    const drewMissile = drawRetailDirectionalSprite(
                        pool,
                        projFrames,
                        rx,
                        ry,
                        rAngle,
                        0.88,
                        Math.min(1, life * 1.35),
                        'normal',
                    );
                    if (!drewMissile) {
                        g.circle(rx, ry, 2.5 * life).fill({ color: 0xfff0ad, alpha: 0.96 * life });
                    }
                }
            }
            // Real retail EV Nova Hellhound fiery ember detonation (expl nova:142 -> nova:4024) + shrapnel sparks
            const explProg = (progress - 0.14) / 0.84;
            drawRetailExplosion(pool, explFrames, toX, toY, explProg, 0.72, Math.min(1, life * 1.3), 'add');
            drawRadialGlow(pool, toX, toY, 26 * life, 0xfa4e19, 0.68 * life);
            drawPixelSparkBurst(g, toX, toY, 11, 24, progress, seed, 0xffaa44, 0x9ca3af, 0.9 * life);
            break;
        }
        case 'rebel_grav_lance': {
            // AUTHENTIC EV NOVA THUNDERHEAD LANCE (nova:166, #00e962) + WRAITH GRAVITON BEAM (nova:165)
            const phase = Math.floor(nowMs / 50) * 1.5 + seed;
            drawCoronaBeam(
                pool,
                fromX,
                fromY,
                toX,
                toY,
                20 * (0.55 + 0.45 * life),
                2.5 * (0.65 + 0.35 * life),
                0x00e962,
                0xebfff2,
                life,
            );
            // Crackling Wraith Graviton lightning tendrils hugging the emerald lance
            drawLightningPolyline(g, fromX, fromY, toX, toY, 6, 8.2, phase, 2.0 * life, 0x34f58c, 0.68 * life);
            drawLightningPolyline(g, fromX, fromY, toX, toY, 6, 5.0, phase + 3.1, 1.0 * life, 0xe6fff0, 0.9 * life);
            drawRadialGlow(pool, fromX, fromY, 20 * life, 0x00e962, 0.85 * life);
            // Traveling gravimetric compression glow nodes
            for (let r = 0; r < 3; r++) {
                const rt = (progress * 1.15 + r * 0.3) % 0.96;
                const rx = fromX + dx * rt;
                const ry = fromY + dy * rt;
                drawRadialGlow(pool, rx, ry, 14 * life, 0x4cff96, 0.62 * life);
                g.circle(rx, ry, 3.2 + rt * 5.2)
                    .stroke({ width: 1.1 * life, color: 0x7affb2, alpha: 0.55 * life });
            }
            // Real retail energy burst (expl nova:140 -> nova:4020, emerald tinted) + crisp emerald hit sparks
            const explProg = (progress - 0.08) / 0.88;
            drawRetailExplosion(pool, explFrames, toX, toY, explProg, 0.95, Math.min(1, life * 1.3), 'add', 0x4cff96);
            drawRadialGlow(pool, toX, toY, 30 * life, 0x00e962, 0.72 * life);
            drawPixelSparkBurst(g, toX, toY, 10, 22, progress, seed, 0xd9ffe6, 0x00e962, 0.9 * life);
            break;
        }
        case 'venus_plasma_arc': {
            // AUTHENTIC EV NOVA FUSION PULSE CANNON (nova:143, sprite nova:218 + expl nova:134 golden ring) + SOLAR LANCE (nova:164)
            const phase = Math.floor(nowMs / 55) * 1.4 + seed;
            drawCoronaBeam(
                pool,
                fromX,
                fromY,
                toX,
                toY,
                18 * (0.55 + 0.45 * life),
                2.2 * life,
                0xff8400,
                0xffffd4,
                0.9 * life,
            );
            drawLightningPolyline(g, fromX, fromY, toX, toY, 6, 5.2, phase, 2.2 * life, 0xffb020, 0.65 * life);
            drawLightningPolyline(g, fromX, fromY, toX, toY, 6, 5.2, phase, 1.1 * life, 0xffffe0, 0.95 * life);
            drawRadialGlow(pool, fromX, fromY, 22 * life, 0xff8400, 0.88 * life);
            // Twin real retail Fusion Pulse plasma fireballs (nova:218) racing down the thermal arc
            for (const offset of [0.0, 0.24]) {
                const ft = Math.min(0.96, 0.1 + progress * 1.35 + offset);
                if (ft < 0.95) {
                    const fx = fromX + dx * ft;
                    const fy = fromY + dy * ft;
                    drawRetailDirectionalSprite(pool, projFrames, fx, fy, angle, 1.15, Math.min(1, life * 1.35), 'add');
                    drawRadialGlow(pool, fx, fy, 18 * life, 0xff7400, 0.65 * life);
                }
            }
            // Real retail EV Nova Fusion Pulse golden shockwave ring explosion (expl nova:134 -> nova:4008)
            const explProg = (progress - 0.08) / 0.88;
            drawRetailExplosion(pool, explFrames, toX, toY, explProg, 1.05, Math.min(1, life * 1.35), 'add');
            drawRadialGlow(pool, toX, toY, 30 * life, 0xff8800, 0.72 * life);
            drawPixelSparkBurst(g, toX, toY, 11, 24, progress, seed, 0xffee88, 0xff6b00, 0.9 * life);
            break;
        }
        case 'triton_cryo_beam': {
            // AUTHENTIC EV NOVA WINTER TEMPEST (nova:174, lDens=10 lAmp=2 #07fff7) + ION CANNON (nova:142) + ENORMOUS ION (nova:238)
            const phase = Math.floor(nowMs / 44) * 1.8 + seed;
            drawCoronaBeam(
                pool,
                fromX,
                fromY,
                toX,
                toY,
                19 * (0.55 + 0.45 * life),
                2.2 * (0.65 + 0.35 * life),
                0x07e8ff,
                0xf5ffff,
                life,
            );
            // Signature Winter Tempest tight high-frequency cryo-lightning crackle (lDens=10, lAmp=2.8)
            drawLightningPolyline(g, fromX, fromY, toX, toY, 10, 3.0, phase, 1.4 * life, 0x9ef8ff, 0.92 * life);
            drawRadialGlow(pool, fromX, fromY, 20 * life, 0x07fff7, 0.85 * life);
            // Real retail Enormous Ion glowing icy comet bolt (nova:238) streaking along the lance
            const ionT = Math.min(0.95, 0.14 + progress * 1.45);
            if (progress < 0.78) {
                const ix = fromX + dx * ionT;
                const iy = fromY + dy * ionT;
                drawRetailDirectionalSprite(pool, projFrames, ix, iy, angle, 0.85, Math.min(1, life * 1.3), 'add');
                drawRadialGlow(pool, ix, iy, 18 * life, 0x38bdf8, 0.6 * life);
            }
            // Real retail EV Nova icy blue-white kinetic flare (expl nova:136 -> nova:4012) + frost pixel burst
            const explProg = (progress - 0.1) / 0.86;
            drawRetailExplosion(pool, explFrames, toX, toY, explProg, 1.2, Math.min(1, life * 1.35), 'add');
            drawRadialGlow(pool, toX, toY, 30 * life, 0x07e8ff, 0.72 * life);
            drawPixelSparkBurst(g, toX, toY, 12, 24, progress, seed, 0xf0ffff, 0x34c2ff, 0.92 * life);
            break;
        }
    }
}

function drawEmpHullStatic(
    pool: FxSpritePool,
    g: PIXI.Graphics,
    x: number,
    y: number,
    nowMs: number,
    seed: number,
): void {
    const tick = Math.floor(nowMs / 55);
    // Soft additive electric-cyan ionization halo + EV Nova ionized spark crackle around the jammed hull
    drawRadialGlow(pool, x, y, 42, 0x34c2ff, 0.28 + 0.12 * Math.sin(nowMs * 0.025 + seed));
    for (let arc = 0; arc < 4; arc++) {
        const a0 = seed + tick * 1.25 + arc * 1.57;
        const a1 = a0 + 0.85;
        const r = 15 + ((tick + arc) % 3) * 2.5;
        const x0 = x + Math.cos(a0) * r;
        const y0 = y + Math.sin(a0) * r;
        const xm = x + Math.cos((a0 + a1) * 0.5) * (r + 5.5);
        const ym = y + Math.sin((a0 + a1) * 0.5) * (r + 5.5);
        const x1 = x + Math.cos(a1) * r;
        const y1 = y + Math.sin(a1) * r;
        g.moveTo(x0, y0).lineTo(xm, ym).lineTo(x1, y1)
            .stroke({ width: 1.35, color: arc % 2 === 0 ? 0x9ef0ff : 0xc084fc, alpha: 0.88 });
    }
    // Crisp 2px ionized pixel sparks matching particles_plugin.ts IONIZED/DISABLED tints
    for (let sp = 0; sp < 6; sp++) {
        const a = seed * 2.1 + tick * 0.9 + sp * 1.05;
        const r = 14 + ((tick * 7 + sp * 5) % 13);
        const sx = x + Math.cos(a) * r;
        const sy = y + Math.sin(a) * r;
        g.rect(sx - 1, sy - 1, 2, 2)
            .fill({ color: sp % 3 === 0 ? 0xffffff : sp % 3 === 1 ? 0x60d0ff : 0xb060ff, alpha: 0.9 });
    }
}

/**
 * Renders Option 3 Orbital Sentry Defense Turrets patrolling the exact 220u
 * perimeter around every inhabited landable Arena port, with:
 * - Calm tangential orbit + subtle faction sweep cones (zero glowing neon fog spheres);
 * - Yellow caution tracking lights & cones after a first discharge/offense;
 * - Crimson hostile tracking cones + local perimeter warning arc during 15s aggro;
 * - Universal crackling 1s EMP warning beam + 7 distinct EV Nova planet weapon animations
 *   launching directly from the closest orbiting sentry turret's barrel.
 */
const PortDefenseBeamDisplaySystem = new System({
    name: 'PortDefenseBeamDisplaySystem',
    after: [ObjectDrawSystem],
    args: [
        SingletonComponent,
        Space,
        TimeResource,
        ProtectedShipsQuery,
        LocalPlayerQuery,
        ArenaDisplayPlanetsQuery,
        Emit,
        Optional(RealmModeResource),
        Optional(PortDefenseDisplayResource),
        Optional(CommStatusBarResource),
        Optional(GameDataResource),
        Optional(ViewportBoundsResource),
    ] as const,
    step(_singleton, space, time, ships, localPlayers, planets, emit, realmMode, state, commBar, gameData, viewport) {
        if (!state) return;
        const now = time.time;
        const playerRow = localPlayers[0];
        const localUuid = playerRow?.[0];
        const localPos = playerRow?.[4]?.position;
        const inArena = isArenaRealmMode(realmMode)
            || Boolean(playerRow && isArenaMode(playerRow[2]));

        // 1. Announce safe-orbit entry/exit cleanly via the unified bottom comm line
        if (inArena && playerRow) {
            const safeOrbit = Boolean(playerRow[3]?.safeOrbit);
            if (state.lastLocalSafeOrbit !== undefined && state.lastLocalSafeOrbit !== safeOrbit) {
                commBar?.showNotice(
                    safeOrbit
                        ? 'Entering port sentry perimeter — hold fire'
                        : 'Leaving port sentry perimeter',
                    now,
                    3_000,
                    safeOrbit ? COMM_COLOR_NOTICE : COMM_COLOR_WARNING,
                );
            }
            state.lastLocalSafeOrbit = safeOrbit;
        } else {
            state.lastLocalSafeOrbit = undefined;
        }

        // Collect inhabited landable planets for sentry rendering & beam origin resolution
        const inhabitedPorts = state.scratchInhabitedPorts;
        inhabitedPorts.length = 0;
        if (inArena) {
            const visiblePlanets = targetableStellars(planets, row => row[1].id, playerRow?.[2]);
            for (let i = 0; i < visiblePlanets.length; i++) {
                const [, planet, mov, planetData] = visiblePlanets[i]!;
                if (planet.canLand === false || !isStellarInhabited(planet)) {
                    continue;
                }
                const name = planet.name || planetData?.name || planet.id;
                const govt = planetData?.government;
                inhabitedPorts.push({
                    id: planet.id,
                    name,
                    x: mov.position.x,
                    y: mov.position.y,
                    govt,
                    style: resolvePortSentryStyle(planet.id, name, govt),
                });
            }
        }

        // Snapshot visible ships with ArenaProtectionComponent once for sentry tracking + beam spawns
        const shipEntries = state.scratchShipEntries;
        shipEntries.length = 0;
        const shipPosByUuid = state.scratchShipPosByUuid;
        shipPosByUuid.clear();
        const seen = state.seenUuids;
        seen.clear();
        for (let i = 0; i < ships.length; i++) {
            const [uuid, prot, mov] = ships[i]!;
            seen.add(uuid);
            shipPosByUuid.set(uuid, mov.position);
            shipEntries.push({
                uuid,
                x: mov.position.x,
                y: mov.position.y,
                isLocal: uuid === localUuid,
                prot,
            });

            // 2. Spawn new port defense / EMP beams from the nearest orbiting sentry's barrel
            const seq = prot.portBeamSeq;
            const prevSeq = state.lastSeqByUuid.get(uuid);
            if (
                seq !== undefined
                && prot.portBeamPx !== undefined
                && prot.portBeamPy !== undefined
            ) {
                if (prevSeq !== undefined && seq !== prevSeq && seq > 0) {
                    let matchedPort = prot.portBeamPlanetId
                        ? inhabitedPorts.find(p => sameResourceId(p.id, prot.portBeamPlanetId!))
                        : undefined;
                    if (!matchedPort && inhabitedPorts.length > 0) {
                        let bestDistSq = Infinity;
                        for (let p = 0; p < inhabitedPorts.length; p++) {
                            const cand = inhabitedPorts[p]!;
                            const dSq = wrappedDistSq(cand.x, cand.y, prot.portBeamPx, prot.portBeamPy);
                            if (dSq < bestDistSq) {
                                bestDistSq = dSq;
                                matchedPort = cand;
                            }
                        }
                    }
                    const portId = matchedPort?.id ?? prot.portBeamPlanetId ?? 'nova:128';
                    const portX = matchedPort?.x ?? prot.portBeamPx;
                    const portY = matchedPort?.y ?? prot.portBeamPy;
                    const style = matchedPort?.style ?? resolvePortSentryStyle(portId);
                    const nearestSentry = pickNearestPortSentry(
                        portX,
                        portY,
                        portId,
                        mov.position.x,
                        mov.position.y,
                        now,
                    );
                    const aimAngle = Math.atan2(
                        mov.position.y - nearestSentry.y,
                        mov.position.x - nearestSentry.x,
                    );
                    const fromX = nearestSentry.x + Math.cos(aimAngle) * style.muzzleOffset;
                    const fromY = nearestSentry.y + Math.sin(aimAngle) * style.muzzleOffset;
                    const isEmp = Boolean(prot.portBeamEmp);
                    state.beams.push({
                        planetId: portId,
                        sentryIndex: nearestSentry.index,
                        style,
                        targetUuid: uuid,
                        fromX,
                        fromY,
                        toX: mov.position.x,
                        toY: mov.position.y,
                        emp: isEmp,
                        startedAt: now,
                        expiresAt: now + PORT_BEAM_LIFETIME_MS,
                        seed: seq * 1.618 + nearestSentry.index * 0.73,
                    });
                    // Play authentic retail EV Nova faction weapon audio at the sentry's world position
                    if (
                        !localPos
                        || wrappedDistSq(fromX, fromY, localPos.x, localPos.y) <= PORT_SENTRY_SOUND_RANGE_SQ
                    ) {
                        SoundEvent.emit(emit, {
                            id: isEmp ? EMP_WEAPON_SOUND_ID : style.soundId,
                            position: { x: fromX, y: fromY },
                        });
                    }
                }
                state.lastSeqByUuid.set(uuid, seq);
            } else if (prevSeq === undefined) {
                state.lastSeqByUuid.set(uuid, 0);
            }
        }
        for (const uuid of state.lastSeqByUuid.keys()) {
            if (!seen.has(uuid)) {
                state.lastSeqByUuid.delete(uuid);
            }
        }

        // 3. Draw orbiting sentry platforms & perimeter sweeps/cones for nearby visible inhabited Arena ports
        state.activeSpriteKeys.clear();
        const cullSq = PORT_SENTRY_CULL_RADIUS ** 2;
        const portViewportPad = ARENA_PORT_DEFENSE_ORBIT_RADIUS + 200;
        let hasUnculledPort = false;
        for (let p = 0; p < inhabitedPorts.length; p++) {
            const port = inhabitedPorts[p]!;
            if (
                (!localPos || wrappedDistSq(port.x, port.y, localPos.x, localPos.y) <= cullSq)
                && isPointInViewport(viewport, port.x, port.y, portViewportPad)
            ) {
                hasUnculledPort = true;
                break;
            }
        }
        if (hasUnculledPort) {
            if (!state.perimeterGraphics) {
                const pg = new PIXI.Graphics();
                pg.label = 'PortSentryPerimeters';
                pg.zIndex = 6;
                space.addChild(pg);
                state.perimeterGraphics = pg;
            }
            if (!state.sentrySpriteContainer) {
                const sc = new PIXI.Container();
                sc.label = 'PortSentrySprites';
                sc.zIndex = 7.4;
                space.addChild(sc);
                state.sentrySpriteContainer = sc;
            }
            if (!state.sentryGraphics) {
                const sg = new PIXI.Graphics();
                sg.label = 'PortSentryTurrets';
                sg.zIndex = 7.6;
                space.addChild(sg);
                state.sentryGraphics = sg;
            }
            const pg = state.perimeterGraphics;
            const sc = state.sentrySpriteContainer;
            const sg = state.sentryGraphics;
            pg.clear();
            sg.clear();
            pg.visible = true;
            sc.visible = true;
            sg.visible = true;
            state.hadVisiblePorts = true;

            const pulse = 0.5 + 0.5 * Math.sin(now * 0.01);

            for (let p = 0; p < inhabitedPorts.length; p++) {
                const port = inhabitedPorts[p]!;
                if (
                    (localPos && wrappedDistSq(port.x, port.y, localPos.x, localPos.y) > cullSq)
                    || !isPointInViewport(viewport, port.x, port.y, portViewportPad)
                ) {
                    continue;
                }
                const resolved = resolvePortSentryAlertState({
                    planetId: port.id,
                    planetX: port.x,
                    planetY: port.y,
                    ships: shipEntries,
                });

                const beaconColor = resolved.alert === 'hostile'
                    ? 0xef4444
                    : resolved.alert === 'warning'
                        ? 0xf5b82e
                        : port.style.calmColor;

                // Subtle perimeter bracket cues when hostile to the local player (even outside 220u!)
                if (resolved.localHostile) {
                    const facingAngle = localPos
                        ? Math.atan2(localPos.y - port.y, localPos.x - port.x)
                        : 0;
                    drawDashedArc(
                        pg,
                        port.x,
                        port.y,
                        ARENA_PORT_DEFENSE_ORBIT_RADIUS,
                        facingAngle - 0.85,
                        facingAngle + 0.85,
                        10,
                        0.56,
                        1.6,
                        0xef4444,
                        0.48 + 0.3 * pulse,
                    );
                } else if (resolved.localWarning) {
                    const facingAngle = localPos
                        ? Math.atan2(localPos.y - port.y, localPos.x - port.x)
                        : 0;
                    drawDashedArc(
                        pg,
                        port.x,
                        port.y,
                        ARENA_PORT_DEFENSE_ORBIT_RADIUS,
                        facingAngle - 0.55,
                        facingAngle + 0.55,
                        6,
                        0.48,
                        1.2,
                        0xf5b82e,
                        0.36 + 0.24 * pulse,
                    );
                }

                const sentryTex = getOrLoadSentryTexture(port.style);
                const coneOriginOffset = Math.max(8, port.style.muzzleOffset - 3);

                for (let s = 0; s < PORT_SENTRY_COUNT; s++) {
                    const pose = computePortSentryPose(port.x, port.y, port.id, s, now);
                    const hasTrackTarget = resolved.targetX !== undefined && resolved.targetY !== undefined;
                    const aimAngle = hasTrackTarget
                        ? Math.atan2(resolved.targetY! - pose.y, resolved.targetX! - pose.x)
                        : pose.tangentAngle;

                    // Crisp localized arc tick right behind/ahead of each sentry along the exact 220u circle
                    drawDashedArc(
                        pg,
                        port.x,
                        port.y,
                        ARENA_PORT_DEFENSE_ORBIT_RADIUS,
                        pose.orbitAngle - 0.22,
                        pose.orbitAngle + 0.22,
                        3,
                        0.52,
                        resolved.alert === 'hostile' ? 1.3 : 0.9,
                        beaconColor,
                        resolved.alert === 'calm' ? 0.16 : (0.34 + 0.18 * pulse),
                    );

                    const coneX = pose.x + Math.cos(aimAngle) * coneOriginOffset;
                    const coneY = pose.y + Math.sin(aimAngle) * coneOriginOffset;

                    // Soft layered directional searchlight cone + clean line-of-sight target designator
                    if (resolved.alert === 'hostile' && hasTrackTarget) {
                        const distToTarget = Math.max(
                            0,
                            Math.hypot(resolved.targetX! - coneX, resolved.targetY! - coneY),
                        );
                        const clearLos = sentryHasClearLineOfSight(
                            pose.x,
                            pose.y,
                            resolved.targetX!,
                            resolved.targetY!,
                            port.x,
                            port.y,
                        );
                        const coneLen = resolved.targetInsidePerimeter && clearLos
                            ? Math.min(distToTarget, 150)
                            : 86;
                        drawSentryCone(
                            pg,
                            coneX,
                            coneY,
                            aimAngle,
                            coneLen,
                            clearLos ? 0.14 : 0.17,
                            0xef4444,
                            resolved.targetInsidePerimeter
                                ? (clearLos ? (0.34 + 0.12 * pulse) : 0.22)
                                : 0.20,
                            resolved.targetInsidePerimeter && clearLos ? distToTarget : 0,
                            0.36 + 0.14 * pulse,
                        );
                    } else if (resolved.alert === 'warning' && hasTrackTarget) {
                        const distToTarget = Math.max(
                            0,
                            Math.hypot(resolved.targetX! - coneX, resolved.targetY! - coneY),
                        );
                        const clearLos = sentryHasClearLineOfSight(
                            pose.x,
                            pose.y,
                            resolved.targetX!,
                            resolved.targetY!,
                            port.x,
                            port.y,
                        );
                        const coneLen = clearLos ? Math.min(distToTarget, 140) : 82;
                        drawSentryCone(
                            pg,
                            coneX,
                            coneY,
                            aimAngle,
                            coneLen,
                            0.15,
                            0xf5b82e,
                            clearLos ? (0.28 + 0.10 * pulse) : 0.18,
                            clearLos ? distToTarget : 0,
                            0.28 + 0.10 * pulse,
                        );
                    } else {
                        // Whisper-faint calm forward patrol sweep along orbital tangent
                        drawSentryCone(
                            pg,
                            coneX,
                            coneY,
                            pose.tangentAngle,
                            56,
                            0.20,
                            port.style.calmColor,
                            0.18,
                        );
                    }

                    if (sentryTex) {
                        const key = `${port.id}:${s}`;
                        state.activeSpriteKeys.add(key);
                        let sprite = state.sentrySprites.get(key);
                        if (!sprite || sprite.destroyed) {
                            sprite = new PIXI.Sprite(sentryTex);
                            sprite.anchor.set(0.5, 0.5);
                            sprite.width = PORT_SENTRY_DISPLAY_SIZE;
                            sprite.height = PORT_SENTRY_DISPLAY_SIZE;
                            sc.addChild(sprite);
                            state.sentrySprites.set(key, sprite);
                        } else if (sprite.texture !== sentryTex) {
                            sprite.texture = sentryTex;
                            sprite.width = PORT_SENTRY_DISPLAY_SIZE;
                            sprite.height = PORT_SENTRY_DISPLAY_SIZE;
                        }
                        sprite.position.set(pose.x, pose.y);
                        sprite.rotation = aimAngle;
                        sprite.tint = resolved.alert === 'hostile'
                            ? 0xffd0d0
                            : resolved.alert === 'warning'
                                ? 0xfff0c8
                                : 0xffffff;
                        sprite.visible = true;
                        drawSentrySpriteAlertBeacon(
                            sg,
                            pose.x,
                            pose.y,
                            aimAngle,
                            beaconColor,
                            resolved.alert,
                            pulse,
                        );
                    } else {
                        drawSentryChassis(
                            sg,
                            pose.x,
                            pose.y,
                            aimAngle,
                            port.style,
                            beaconColor,
                            resolved.alert,
                            pulse,
                        );
                    }
                }
            }

            // Hide any pooled sprites for culled or removed ports
            for (const [key, sprite] of state.sentrySprites) {
                if (!state.activeSpriteKeys.has(key)) {
                    if (sprite.destroyed) {
                        state.sentrySprites.delete(key);
                    } else {
                        sprite.visible = false;
                    }
                }
            }
        } else if (state.hadVisiblePorts) {
            state.hadVisiblePorts = false;
            for (const [key, sprite] of state.sentrySprites) {
                if (sprite.destroyed) {
                    state.sentrySprites.delete(key);
                } else {
                    sprite.visible = false;
                }
            }
            if (state.perimeterGraphics?.visible) {
                state.perimeterGraphics.clear();
                state.perimeterGraphics.visible = false;
            }
            if (state.sentrySpriteContainer?.visible) {
                state.sentrySpriteContainer.visible = false;
            }
            if (state.sentryGraphics?.visible) {
                state.sentryGraphics.clear();
                state.sentryGraphics.visible = false;
            }
        }

        // 4. Render active faction attack beams, EMP bolts, and 1s hull EMP static overlay
        const jammedShips = state.scratchJammedShips;
        jammedShips.length = 0;
        for (let i = 0; i < shipEntries.length; i++) {
            const ship = shipEntries[i]!;
            if (
                (ship.prot.weaponsJammedSec ?? 0) > 0
                && isPointInViewport(viewport, ship.x, ship.y, 100)
            ) {
                jammedShips.push({ x: ship.x, y: ship.y, seed: i * 1.9 + 0.4 });
            }
        }

        // Advance active beams and check if any beam is visible within viewport
        let write = 0;
        let hasVisibleBeam = false;
        for (let i = 0; i < state.beams.length; i++) {
            const beam = state.beams[i]!;
            if (now >= beam.expiresAt) {
                continue;
            }
            state.beams[write++] = beam;
            const liveTargetPos = shipPosByUuid.get(beam.targetUuid);
            if (liveTargetPos) {
                const jumpDx = liveTargetPos.x - beam.toX;
                const jumpDy = liveTargetPos.y - beam.toY;
                if (jumpDx * jumpDx + jumpDy * jumpDy <= 250 * 250) {
                    beam.toX = liveTargetPos.x;
                    beam.toY = liveTargetPos.y;
                }
            }
            if (!hasVisibleBeam && isSegmentInViewport(viewport, beam.fromX, beam.fromY, beam.toX, beam.toY, 120)) {
                hasVisibleBeam = true;
            }
        }
        state.beams.length = write;

        if (!hasVisibleBeam && jammedShips.length === 0) {
            if (state.beamSpritePool && state.beamSpritePool.container.visible) {
                state.beamSpritePool.beginFrame();
                state.beamSpritePool.container.visible = false;
            }
            if (state.beamGraphics?.visible) {
                state.beamGraphics.clear();
                state.beamGraphics.visible = false;
            }
            return;
        }
        if (!state.beamSpritePool) {
            const pool = new FxSpritePool('PortDefenseBeamSprites', 11.2);
            space.addChild(pool.container);
            state.beamSpritePool = pool;
        }
        if (!state.beamGraphics) {
            const bg = new PIXI.Graphics();
            bg.label = 'PortDefenseBeams';
            bg.zIndex = 11.6;
            space.addChild(bg);
            state.beamGraphics = bg;
        }
        const fxPool = state.beamSpritePool;
        fxPool.beginFrame();
        fxPool.container.visible = true;
        const bg = state.beamGraphics;
        bg.clear();
        bg.visible = true;

        for (let i = 0; i < state.beams.length; i++) {
            const beam = state.beams[i]!;
            if (!isSegmentInViewport(viewport, beam.fromX, beam.fromY, beam.toX, beam.toY, 120)) {
                continue;
            }
            const life = 1 - Math.max(0, Math.min(1, (now - beam.startedAt) / PORT_BEAM_LIFETIME_MS));
            if (beam.emp) {
                drawEmpLightningBeam(fxPool, bg, beam.fromX, beam.fromY, beam.toX, beam.toY, life, beam.seed, now, gameData);
            } else {
                drawFactionAttackBeam(fxPool, bg, beam, life, now, gameData);
            }
        }

        for (let i = 0; i < jammedShips.length; i++) {
            const j = jammedShips[i]!;
            drawEmpHullStatic(fxPool, bg, j.x, j.y, now, j.seed);
        }
    },
});

export const ArenaProtectionDisplayPlugin: Plugin = {
    name: 'ArenaProtectionDisplayPlugin',
    build(world) {
        world.resources.set(PortDefenseDisplayResource, {
            sentrySprites: new Map<string, PIXI.Sprite>(),
            activeSpriteKeys: new Set<string>(),
            lastSeqByUuid: new Map<string, number>(),
            seenUuids: new Set<string>(),
            beams: [],
            hadVisiblePorts: false,
            scratchInhabitedPorts: [],
            scratchShipEntries: [],
            scratchShipPosByUuid: new Map<string, { x: number; y: number }>(),
            scratchJammedShips: [],
        });
        world.addSystem(PortDefenseBeamDisplaySystem);
        if (
            typeof window !== 'undefined'
            && typeof Image !== 'undefined'
            && isArenaRealmMode(world.resources.get(RealmModeResource))
        ) {
            void preloadPortSentryTextures(world.resources.get(GameDataResource));
        }
    },
    remove(world) {
        world.removeSystem(PortDefenseBeamDisplaySystem);
        const state = world.resources.get(PortDefenseDisplayResource);
        if (state?.perimeterGraphics && !state.perimeterGraphics.destroyed) {
            state.perimeterGraphics.destroy();
        }
        if (state?.sentrySpriteContainer && !state.sentrySpriteContainer.destroyed) {
            state.sentrySpriteContainer.destroy({ children: true });
        }
        state?.sentrySprites.clear();
        state?.activeSpriteKeys.clear();
        if (state?.sentryGraphics && !state.sentryGraphics.destroyed) {
            state.sentryGraphics.destroy();
        }
        if (state?.beamSpritePool) {
            state.beamSpritePool.destroy();
        }
        if (state?.beamGraphics && !state.beamGraphics.destroyed) {
            state.beamGraphics.destroy();
        }
        world.resources.delete(PortDefenseDisplayResource);
    },
};

import { UUID } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import * as PIXI from 'pixi.js';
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
import { PlanetComponent, PlanetDataComponent } from '../nova_plugin/planet_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { isArenaRealmMode, RealmModeResource } from '../nova_plugin/realm';
import { targetableStellars } from '../nova_plugin/stellar_visibility';
import {
    COMM_COLOR_NOTICE,
    COMM_COLOR_WARNING,
    CommStatusBarResource,
} from './comm_status_bar_plugin';
import { Space } from './space_resource';

export const PORT_SENTRY_COUNT = 4;
export const PORT_SENTRY_ORBIT_SPEED_RAD_PER_SEC = 0.16;
const PORT_BEAM_LIFETIME_MS = 380;
const PORT_SENTRY_MUZZLE_OFFSET = 10;
const PORT_SENTRY_CULL_RADIUS = 3_200;

export type PortSentryAttackStyle =
    | 'fed_twin_laser'
    | 'auroran_railgun'
    | 'polaris_biorelay'
    | 'pirate_flak_rocket'
    | 'rebel_grav_lance'
    | 'venus_plasma_arc'
    | 'triton_cryo_beam';

export interface PortSentryStyleSpec {
    readonly style: PortSentryAttackStyle;
    readonly hullColor: number;
    readonly trimColor: number;
    readonly calmColor: number;
    readonly beamOuterColor: number;
    readonly beamCoreColor: number;
}

export const PORT_SENTRY_STYLES: Readonly<Record<PortSentryAttackStyle, PortSentryStyleSpec>> = {
    fed_twin_laser: {
        style: 'fed_twin_laser',
        hullColor: 0x626b76,
        trimColor: 0xb2becb,
        calmColor: 0x6cb8e6,
        beamOuterColor: 0xd63838,
        beamCoreColor: 0xfff0b8,
    },
    auroran_railgun: {
        style: 'auroran_railgun',
        hullColor: 0x5c4a42,
        trimColor: 0xb68b6c,
        calmColor: 0xd98a36,
        beamOuterColor: 0xff7b24,
        beamCoreColor: 0xfff7dc,
    },
    polaris_biorelay: {
        style: 'polaris_biorelay',
        hullColor: 0x4b4768,
        trimColor: 0x9aa4cf,
        calmColor: 0x66d4c8,
        beamOuterColor: 0xa855f7,
        beamCoreColor: 0x5ef5e2,
    },
    pirate_flak_rocket: {
        style: 'pirate_flak_rocket',
        hullColor: 0x58534d,
        trimColor: 0xa49582,
        calmColor: 0xd67c32,
        beamOuterColor: 0xf97316,
        beamCoreColor: 0xfff0ad,
    },
    rebel_grav_lance: {
        style: 'rebel_grav_lance',
        hullColor: 0x45584e,
        trimColor: 0x93b8a2,
        calmColor: 0x4cc980,
        beamOuterColor: 0x22c55e,
        beamCoreColor: 0xd9ffe6,
    },
    venus_plasma_arc: {
        style: 'venus_plasma_arc',
        hullColor: 0x705d3f,
        trimColor: 0xcab07b,
        calmColor: 0xe2b857,
        beamOuterColor: 0xf59e0b,
        beamCoreColor: 0xfff8cc,
    },
    triton_cryo_beam: {
        style: 'triton_cryo_beam',
        hullColor: 0x566876,
        trimColor: 0xa8c6db,
        calmColor: 0x82d8f5,
        beamOuterColor: 0x38bdf8,
        beamCoreColor: 0xf0fbff,
    },
};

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
    let bestDistSq = (best.x - targetX) ** 2 + (best.y - targetY) ** 2;
    for (let i = 1; i < PORT_SENTRY_COUNT; i++) {
        const candidate = computePortSentryPose(planetX, planetY, planetId, i, nowMs);
        const distSq = (candidate.x - targetX) ** 2 + (candidate.y - targetY) ** 2;
        if (distSq < bestDistSq) {
            bestDistSq = distSq;
            best = candidate;
        }
    }
    return best;
}

export type PortSentryAlertLevel = 'calm' | 'warning' | 'hostile';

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
        const dx = ship.x - planetX;
        const dy = ship.y - planetY;
        const distSq = dx * dx + dy * dy;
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
            && ((localPos.x - planetX) ** 2 + (localPos.y - planetY) ** 2) <= 1_400 ** 2;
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

interface PortDefenseDisplayState {
    perimeterGraphics?: PIXI.Graphics;
    sentryGraphics?: PIXI.Graphics;
    beamGraphics?: PIXI.Graphics;
    lastSeqByUuid: Map<string, number>;
    seenUuids: Set<string>;
    beams: ActivePortBeam[];
    lastLocalSafeOrbit?: boolean;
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

function drawSentryCone(
    g: PIXI.Graphics,
    sx: number,
    sy: number,
    aimAngle: number,
    length: number,
    halfSpreadRad: number,
    color: number,
    fillAlpha: number,
    edgeAlpha: number,
    drawCenterSightline = false,
): void {
    const lx = sx + Math.cos(aimAngle - halfSpreadRad) * length;
    const ly = sy + Math.sin(aimAngle - halfSpreadRad) * length;
    const rx = sx + Math.cos(aimAngle + halfSpreadRad) * length;
    const ry = sy + Math.sin(aimAngle + halfSpreadRad) * length;
    g.poly([sx, sy, lx, ly, rx, ry]).fill({ color, alpha: fillAlpha });
    if (edgeAlpha > 0) {
        g.moveTo(sx, sy).lineTo(lx, ly).stroke({ width: 0.8, color, alpha: edgeAlpha });
        g.moveTo(sx, sy).lineTo(rx, ry).stroke({ width: 0.8, color, alpha: edgeAlpha });
    }
    if (drawCenterSightline) {
        const tipX = sx + Math.cos(aimAngle) * length;
        const tipY = sy + Math.sin(aimAngle) * length;
        g.moveTo(sx, sy).lineTo(tipX, tipY).stroke({ width: 1, color, alpha: Math.min(0.65, edgeAlpha * 1.4) });
    }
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

function drawEmpLightningBeam(
    g: PIXI.Graphics,
    fromX: number,
    fromY: number,
    toX: number,
    toY: number,
    life: number,
    seed: number,
    nowMs: number,
): void {
    const dx = toX - fromX;
    const dy = toY - fromY;
    const len = Math.max(1, Math.hypot(dx, dy));
    const nx = -dy / len;
    const ny = dx / len;
    const steps = 8;
    const phase = Math.floor(nowMs / 45) * 1.7 + seed;

    const ptsX = new Array<number>(steps + 1);
    const ptsY = new Array<number>(steps + 1);
    ptsX[0] = fromX;
    ptsY[0] = fromY;
    ptsX[steps] = toX;
    ptsY[steps] = toY;
    for (let s = 1; s < steps; s++) {
        const t = s / steps;
        const jitter = Math.sin(phase * 3.1 + s * 2.37) * 9.5 * Math.sin(t * Math.PI);
        ptsX[s] = fromX + dx * t + nx * jitter;
        ptsY[s] = fromY + dy * t + ny * jitter;
    }

    // Outer electric cyan glow
    g.moveTo(ptsX[0]!, ptsY[0]!);
    for (let s = 1; s <= steps; s++) {
        g.lineTo(ptsX[s]!, ptsY[s]!);
    }
    g.stroke({ width: 4.2 * (0.5 + 0.5 * life), color: 0x38bdf8, alpha: 0.42 * life });

    // Bright crackling core
    g.moveTo(ptsX[0]!, ptsY[0]!);
    for (let s = 1; s <= steps; s++) {
        g.lineTo(ptsX[s]!, ptsY[s]!);
    }
    g.stroke({ width: 1.5 * (0.65 + 0.35 * life), color: 0xeaf8ff, alpha: 0.96 * life });

    // Muzzle & impact EMP rings
    g.circle(fromX, fromY, 4.5 * life).fill({ color: 0xeaf8ff, alpha: 0.78 * life });
    g.circle(toX, toY, 8 + (1 - life) * 14).stroke({ width: 1.4, color: 0x60d8ff, alpha: 0.72 * life });
    g.circle(toX, toY, 4 * life).fill({ color: 0xeaf8ff, alpha: 0.9 * life });
}

function drawFactionAttackBeam(
    g: PIXI.Graphics,
    beam: ActivePortBeam,
    life: number,
    nowMs: number,
): void {
    const { fromX, fromY, toX, toY, style, seed } = beam;
    const dx = toX - fromX;
    const dy = toY - fromY;
    const len = Math.max(1, Math.hypot(dx, dy));
    const ux = dx / len;
    const uy = dy / len;
    const nx = -uy;
    const ny = ux;
    const progress = 1 - life;

    switch (style.style) {
        case 'fed_twin_laser': {
            // Parallel twin Federation crimson-white heavy lasers from left & right turret barrels
            for (const side of [-3.4, 3.4]) {
                const fx = fromX + nx * side;
                const fy = fromY + ny * side;
                const tx = toX + nx * (side * 0.55);
                const ty = toY + ny * (side * 0.55);
                g.moveTo(fx, fy).lineTo(tx, ty)
                    .stroke({ width: 3.4 * (0.55 + 0.45 * life), color: style.beamOuterColor, alpha: 0.42 * life });
                g.moveTo(fx, fy).lineTo(tx, ty)
                    .stroke({ width: 1.3 * (0.65 + 0.35 * life), color: style.beamCoreColor, alpha: 0.96 * life });
                g.circle(fx, fy, 3.2 * life).fill({ color: style.beamCoreColor, alpha: 0.82 * life });
                g.circle(tx, ty, 4.2 * life).fill({ color: style.beamOuterColor, alpha: 0.55 * life });
            }
            g.circle(toX, toY, 3.4 * life).fill({ color: style.beamCoreColor, alpha: 0.92 * life });
            break;
        }
        case 'auroran_railgun': {
            // Supersonic white-gold 200mm railgun streak + muzzle shock ring + drifting copper embers
            g.moveTo(fromX, fromY).lineTo(toX, toY)
                .stroke({ width: 5.0 * (0.45 + 0.55 * life), color: style.beamOuterColor, alpha: 0.38 * life });
            g.moveTo(fromX, fromY).lineTo(toX, toY)
                .stroke({ width: 1.9 * (0.6 + 0.4 * life), color: style.beamCoreColor, alpha: 0.98 * life });
            // Muzzle shockwave ring
            const muzzleR = 4 + progress * 12;
            g.circle(fromX + ux * 4, fromY + uy * 4, muzzleR)
                .stroke({ width: 1.4 * life, color: style.beamOuterColor, alpha: 0.72 * life });
            // Glowing ember wake along the slug path
            for (let e = 1; e <= 7; e++) {
                const frac = e / 8;
                const drift = Math.sin(seed + e * 2.1) * (4 + progress * 11);
                const ex = fromX + dx * frac + nx * drift;
                const ey = fromY + dy * frac + ny * drift;
                g.circle(ex, ey, (1.8 - frac * 0.6) * life)
                    .fill({ color: e % 2 === 0 ? style.beamCoreColor : style.beamOuterColor, alpha: 0.85 * life });
            }
            // Heavy kinetic impact flare
            g.circle(toX, toY, 9 * life).fill({ color: style.beamOuterColor, alpha: 0.45 * life });
            g.circle(toX, toY, 4.2 * life).fill({ color: style.beamCoreColor, alpha: 0.96 * life });
            break;
        }
        case 'polaris_biorelay': {
            // Dual sinuous oscillating BioRelay filaments (violet aura + bio-teal core)
            const steps = 14;
            const wavePhase = nowMs * 0.028 + seed;
            const drawWave = (amp: number, phaseOffset: number, width: number, color: number, alpha: number) => {
                g.moveTo(fromX, fromY);
                for (let s = 1; s <= steps; s++) {
                    const t = s / steps;
                    const env = Math.sin(t * Math.PI);
                    const off = Math.sin(t * Math.PI * 3.5 - wavePhase + phaseOffset) * amp * env;
                    g.lineTo(fromX + dx * t + nx * off, fromY + dy * t + ny * off);
                }
                g.stroke({ width, color, alpha });
            };
            drawWave(7.5, 0, 3.6 * life, style.beamOuterColor, 0.48 * life);
            drawWave(5.5, Math.PI, 2.8 * life, 0x38d9c8, 0.56 * life);
            drawWave(4.5, 0, 1.3 * life, style.beamCoreColor, 0.95 * life);
            // Bioluminescent energy nodes pulsing along the filament
            for (let n = 1; n <= 3; n++) {
                const nt = ((n * 0.28 + progress * 0.7) % 0.92) + 0.04;
                const nxPos = fromX + dx * nt;
                const nyPos = fromY + dy * nt;
                g.circle(nxPos, nyPos, 2.8 * life).fill({ color: style.beamCoreColor, alpha: 0.82 * life });
            }
            g.circle(toX, toY, 7.5 * life).fill({ color: style.beamOuterColor, alpha: 0.45 * life });
            g.circle(toX, toY, 3.5 * life).fill({ color: style.beamCoreColor, alpha: 0.92 * life });
            break;
        }
        case 'pirate_flak_rocket': {
            // Jagged amber autocannon flak tracer stream + 2 curved-arc Hellhound micro-rockets
            const dashes = 6;
            for (let d = 0; d < dashes; d++) {
                const t0 = d / dashes;
                const t1 = Math.min(1, t0 + 0.11);
                const jitter = Math.sin(seed + d * 4.3) * 3.2;
                const x0 = fromX + dx * t0 + nx * jitter;
                const y0 = fromY + dy * t0 + ny * jitter;
                const x1 = fromX + dx * t1 + nx * jitter;
                const y1 = fromY + dy * t1 + ny * jitter;
                g.moveTo(x0, y0).lineTo(x1, y1)
                    .stroke({ width: 2.2 * life, color: style.beamOuterColor, alpha: 0.72 * life });
                g.moveTo(x0, y0).lineTo(x1, y1)
                    .stroke({ width: 1.0 * life, color: style.beamCoreColor, alpha: 0.95 * life });
            }
            // 2 curved-trajectory micro-rockets with smoky tails
            const rocketT = Math.min(1, progress * 1.45);
            for (const side of [-1, 1]) {
                const bow = Math.sin(rocketT * Math.PI) * 16 * side;
                const rx = fromX + dx * rocketT + nx * bow;
                const ry = fromY + dy * rocketT + ny * bow;
                for (let k = 1; k <= 3; k++) {
                    const tailT = Math.max(0, rocketT - k * 0.08);
                    const tailBow = Math.sin(tailT * Math.PI) * 16 * side;
                    g.circle(
                        fromX + dx * tailT + nx * tailBow,
                        fromY + dy * tailT + ny * tailBow,
                        (2.4 - k * 0.45) * life,
                    ).fill({ color: k === 1 ? style.beamOuterColor : 0x9ca3af, alpha: (0.65 - k * 0.15) * life });
                }
                g.circle(rx, ry, 2.4 * life).fill({ color: style.beamCoreColor, alpha: 0.96 * life });
            }
            if (rocketT > 0.72) {
                const boom = (rocketT - 0.72) / 0.28;
                g.circle(toX, toY, 5 + boom * 9).fill({ color: style.beamOuterColor, alpha: 0.52 * life });
                g.circle(toX, toY, 3.8 * life).fill({ color: style.beamCoreColor, alpha: 0.95 * life });
            }
            break;
        }
        case 'rebel_grav_lance': {
            // Emerald-jade gravimetric disruptor lance + 3 expanding compression rings traveling toward target
            g.moveTo(fromX, fromY).lineTo(toX, toY)
                .stroke({ width: 4.0 * (0.5 + 0.5 * life), color: style.beamOuterColor, alpha: 0.44 * life });
            g.moveTo(fromX, fromY).lineTo(toX, toY)
                .stroke({ width: 1.4 * (0.65 + 0.35 * life), color: style.beamCoreColor, alpha: 0.96 * life });
            for (let r = 0; r < 3; r++) {
                const rt = Math.min(1, progress * 1.25 + r * 0.22);
                if (rt >= 1) continue;
                const rx = fromX + dx * rt;
                const ry = fromY + dy * rt;
                const ringR = 3.5 + rt * 7.5;
                g.circle(rx, ry, ringR).stroke({ width: 1.3 * life, color: style.beamOuterColor, alpha: 0.75 * life });
            }
            g.circle(fromX, fromY, 3.8 * life).fill({ color: style.beamCoreColor, alpha: 0.8 * life });
            g.circle(toX, toY, 8 * life).stroke({ width: 1.5, color: style.beamOuterColor, alpha: 0.65 * life });
            g.circle(toX, toY, 3.6 * life).fill({ color: style.beamCoreColor, alpha: 0.94 * life });
            break;
        }
        case 'venus_plasma_arc': {
            // Crackling superheated amber-gold plasma-arc cutter with slight thermal jitter
            const steps = 6;
            const ptsX = new Array<number>(steps + 1);
            const ptsY = new Array<number>(steps + 1);
            ptsX[0] = fromX;
            ptsY[0] = fromY;
            ptsX[steps] = toX;
            ptsY[steps] = toY;
            const phase = Math.floor(nowMs / 55) + seed;
            for (let s = 1; s < steps; s++) {
                const t = s / steps;
                const off = Math.sin(phase * 2.7 + s * 3.1) * 5.2 * Math.sin(t * Math.PI);
                ptsX[s] = fromX + dx * t + nx * off;
                ptsY[s] = fromY + dy * t + ny * off;
            }
            g.moveTo(ptsX[0]!, ptsY[0]!);
            for (let s = 1; s <= steps; s++) g.lineTo(ptsX[s]!, ptsY[s]!);
            g.stroke({ width: 4.4 * life, color: style.beamOuterColor, alpha: 0.45 * life });
            g.moveTo(ptsX[0]!, ptsY[0]!);
            for (let s = 1; s <= steps; s++) g.lineTo(ptsX[s]!, ptsY[s]!);
            g.stroke({ width: 1.5 * life, color: style.beamCoreColor, alpha: 0.96 * life });
            // Molten plasma spatter droplets at impact
            for (let sp = 0; sp < 4; sp++) {
                const a = seed + sp * 1.57 + progress * 1.8;
                const d = 4 + progress * 11;
                g.circle(toX + Math.cos(a) * d, toY + Math.sin(a) * d, 1.6 * life)
                    .fill({ color: style.beamOuterColor, alpha: 0.85 * life });
            }
            g.circle(toX, toY, 4.2 * life).fill({ color: style.beamCoreColor, alpha: 0.94 * life });
            break;
        }
        case 'triton_cryo_beam': {
            // Razor-sharp glacial cyan-white particle lance + shimmering diamond frost shards
            g.moveTo(fromX, fromY).lineTo(toX, toY)
                .stroke({ width: 3.6 * (0.55 + 0.45 * life), color: style.beamOuterColor, alpha: 0.44 * life });
            g.moveTo(fromX, fromY).lineTo(toX, toY)
                .stroke({ width: 1.25 * (0.65 + 0.35 * life), color: style.beamCoreColor, alpha: 0.98 * life });
            for (let c = 1; c <= 6; c++) {
                const frac = c / 7;
                const off = Math.sin(seed + c * 2.9) * (5 + progress * 4);
                const cx = fromX + dx * frac + nx * off;
                const cy = fromY + dy * frac + ny * off;
                const r = 2.6 * life;
                g.poly([cx, cy - r, cx + r * 0.7, cy, cx, cy + r, cx - r * 0.7, cy])
                    .fill({ color: c % 2 === 0 ? style.beamCoreColor : style.beamOuterColor, alpha: 0.85 * life });
            }
            // Frost star burst at impact
            const rHit = 7.5 * life;
            g.moveTo(toX - rHit, toY).lineTo(toX + rHit, toY)
                .stroke({ width: 1.2, color: style.beamCoreColor, alpha: 0.88 * life });
            g.moveTo(toX, toY - rHit).lineTo(toX, toY + rHit)
                .stroke({ width: 1.2, color: style.beamCoreColor, alpha: 0.88 * life });
            g.circle(toX, toY, 3.6 * life).fill({ color: style.beamOuterColor, alpha: 0.65 * life });
            break;
        }
    }
}

function drawEmpHullStatic(
    g: PIXI.Graphics,
    x: number,
    y: number,
    nowMs: number,
    seed: number,
): void {
    const tick = Math.floor(nowMs / 60);
    for (let arc = 0; arc < 3; arc++) {
        const a0 = seed + tick * 1.15 + arc * 2.09;
        const a1 = a0 + 0.95;
        const r = 15 + ((tick + arc) % 3) * 2.5;
        const x0 = x + Math.cos(a0) * r;
        const y0 = y + Math.sin(a0) * r;
        const xm = x + Math.cos((a0 + a1) * 0.5) * (r + 5);
        const ym = y + Math.sin((a0 + a1) * 0.5) * (r + 5);
        const x1 = x + Math.cos(a1) * r;
        const y1 = y + Math.sin(a1) * r;
        g.moveTo(x0, y0).lineTo(xm, ym).lineTo(x1, y1)
            .stroke({ width: 1.3, color: 0x7dd3fc, alpha: 0.82 });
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
    args: [
        SingletonComponent,
        Space,
        TimeResource,
        ProtectedShipsQuery,
        LocalPlayerQuery,
        ArenaDisplayPlanetsQuery,
        Optional(RealmModeResource),
        Optional(PortDefenseDisplayResource),
        Optional(CommStatusBarResource),
    ] as const,
    step(_singleton, space, time, ships, localPlayers, planets, realmMode, state, commBar) {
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
        const inhabitedPorts: Array<{
            id: string;
            name: string;
            x: number;
            y: number;
            govt?: number;
            style: PortSentryStyleSpec;
        }> = [];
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
        const shipEntries: Array<{
            uuid: string;
            x: number;
            y: number;
            isLocal: boolean;
            prot: ArenaProtectionStatus;
        }> = [];
        const shipPosByUuid = new Map<string, { x: number; y: number }>();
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
                            const dSq = (cand.x - prot.portBeamPx) ** 2 + (cand.y - prot.portBeamPy) ** 2;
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
                    const fromX = nearestSentry.x + Math.cos(aimAngle) * PORT_SENTRY_MUZZLE_OFFSET;
                    const fromY = nearestSentry.y + Math.sin(aimAngle) * PORT_SENTRY_MUZZLE_OFFSET;
                    state.beams.push({
                        planetId: portId,
                        sentryIndex: nearestSentry.index,
                        style,
                        targetUuid: uuid,
                        fromX,
                        fromY,
                        toX: mov.position.x,
                        toY: mov.position.y,
                        emp: Boolean(prot.portBeamEmp),
                        startedAt: now,
                        expiresAt: now + PORT_BEAM_LIFETIME_MS,
                        seed: seq * 1.618 + nearestSentry.index * 0.73,
                    });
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

        // 3. Draw orbiting sentry platforms & perimeter sweeps/cones for nearby inhabited Arena ports
        if (inhabitedPorts.length > 0) {
            if (!state.perimeterGraphics) {
                const pg = new PIXI.Graphics();
                pg.label = 'PortSentryPerimeters';
                pg.zIndex = 6;
                space.addChild(pg);
                state.perimeterGraphics = pg;
            }
            if (!state.sentryGraphics) {
                const sg = new PIXI.Graphics();
                sg.label = 'PortSentryTurrets';
                sg.zIndex = 7.5;
                space.addChild(sg);
                state.sentryGraphics = sg;
            }
            const pg = state.perimeterGraphics;
            const sg = state.sentryGraphics;
            pg.clear();
            sg.clear();
            pg.visible = true;
            sg.visible = true;

            const pulse = 0.5 + 0.5 * Math.sin(now * 0.01);
            const cullSq = PORT_SENTRY_CULL_RADIUS ** 2;

            for (let p = 0; p < inhabitedPorts.length; p++) {
                const port = inhabitedPorts[p]!;
                if (localPos) {
                    const pdx = port.x - localPos.x;
                    const pdy = port.y - localPos.y;
                    if (pdx * pdx + pdy * pdy > cullSq) {
                        continue;
                    }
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

                    // Directional light / lock cone
                    if (resolved.alert === 'hostile' && hasTrackTarget) {
                        const distToTarget = Math.hypot(
                            resolved.targetX! - pose.x,
                            resolved.targetY! - pose.y,
                        );
                        const coneLen = resolved.targetInsidePerimeter
                            ? Math.min(distToTarget, 260)
                            : Math.min(distToTarget, 110);
                        drawSentryCone(
                            pg,
                            pose.x,
                            pose.y,
                            aimAngle,
                            coneLen,
                            resolved.targetInsidePerimeter ? 0.12 : 0.16,
                            0xef4444,
                            resolved.targetInsidePerimeter ? (0.16 + 0.08 * pulse) : 0.11,
                            resolved.targetInsidePerimeter ? 0.42 : 0.24,
                            resolved.targetInsidePerimeter,
                        );
                    } else if (resolved.alert === 'warning' && hasTrackTarget) {
                        const distToTarget = Math.hypot(
                            resolved.targetX! - pose.x,
                            resolved.targetY! - pose.y,
                        );
                        const coneLen = Math.min(distToTarget, 240);
                        drawSentryCone(
                            pg,
                            pose.x,
                            pose.y,
                            aimAngle,
                            coneLen,
                            0.14,
                            0xf5b82e,
                            0.13 + 0.06 * pulse,
                            0.32,
                            true,
                        );
                    } else {
                        // Whisper-faint calm forward patrol sweep along orbital tangent
                        drawSentryCone(
                            pg,
                            pose.x,
                            pose.y,
                            pose.tangentAngle,
                            56,
                            0.22,
                            port.style.calmColor,
                            0.065,
                            0.13,
                            false,
                        );
                    }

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
        } else {
            if (state.perimeterGraphics?.visible) {
                state.perimeterGraphics.clear();
                state.perimeterGraphics.visible = false;
            }
            if (state.sentryGraphics?.visible) {
                state.sentryGraphics.clear();
                state.sentryGraphics.visible = false;
            }
        }

        // 4. Render active faction attack beams, EMP bolts, and 1s hull EMP static overlay
        const jammedShips: Array<{ x: number; y: number; seed: number }> = [];
        for (let i = 0; i < shipEntries.length; i++) {
            const ship = shipEntries[i]!;
            if ((ship.prot.weaponsJammedSec ?? 0) > 0) {
                jammedShips.push({ x: ship.x, y: ship.y, seed: i * 1.9 + 0.4 });
            }
        }

        if (state.beams.length === 0 && jammedShips.length === 0) {
            if (state.beamGraphics?.visible) {
                state.beamGraphics.clear();
                state.beamGraphics.visible = false;
            }
            return;
        }
        if (!state.beamGraphics) {
            const bg = new PIXI.Graphics();
            bg.label = 'PortDefenseBeams';
            bg.zIndex = 11;
            space.addChild(bg);
            state.beamGraphics = bg;
        }
        const bg = state.beamGraphics;
        bg.clear();
        bg.visible = true;

        let write = 0;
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
            const life = 1 - Math.max(0, Math.min(1, (now - beam.startedAt) / PORT_BEAM_LIFETIME_MS));
            if (beam.emp) {
                drawEmpLightningBeam(bg, beam.fromX, beam.fromY, beam.toX, beam.toY, life, beam.seed, now);
            } else {
                drawFactionAttackBeam(bg, beam, life, now);
            }
        }
        state.beams.length = write;

        for (let i = 0; i < jammedShips.length; i++) {
            const j = jammedShips[i]!;
            drawEmpHullStatic(bg, j.x, j.y, now, j.seed);
        }
    },
});

export const ArenaProtectionDisplayPlugin: Plugin = {
    name: 'ArenaProtectionDisplayPlugin',
    build(world) {
        world.resources.set(PortDefenseDisplayResource, {
            lastSeqByUuid: new Map<string, number>(),
            seenUuids: new Set<string>(),
            beams: [],
        });
        world.addSystem(PortDefenseBeamDisplaySystem);
    },
    remove(world) {
        world.removeSystem(PortDefenseBeamDisplaySystem);
        const state = world.resources.get(PortDefenseDisplayResource);
        if (state?.perimeterGraphics && !state.perimeterGraphics.destroyed) {
            state.perimeterGraphics.destroy();
        }
        if (state?.sentryGraphics && !state.sentryGraphics.destroyed) {
            state.sentryGraphics.destroy();
        }
        if (state?.beamGraphics && !state.beamGraphics.destroyed) {
            state.beamGraphics.destroy();
        }
        world.resources.delete(PortDefenseDisplayResource);
    },
};

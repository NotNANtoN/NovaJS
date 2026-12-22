import { UUID } from 'nova_ecs/arg_types';
import { DeleteEvent } from 'nova_ecs/events';
import { Plugin } from 'nova_ecs/plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import * as PIXI from 'pixi.js';
import { OreComponent } from '../nova_plugin/asteroid_plugin';
import { ConquestCargoRarity, conquestCargoRarity } from '../nova_plugin/conquest_cargo';
import { AnimationGraphicComponent, ObjectDrawSystem } from './animation_graphic_plugin';

export type OreShapeKind =
    | 'ice_shard'
    | 'ore_nugget'
    | 'alloy_crate'
    | 'fuel_cell'
    | 'crystal_cluster'
    | 'salvage_core';

export interface OreVisualSpec {
    readonly rarity: ConquestCargoRarity;
    readonly shape: OreShapeKind;
    readonly displaySize: number;
    readonly tint: number;
    readonly primaryColor: number;
    readonly secondaryColor: number;
    readonly highlightColor: number;
    readonly shadowColor: number;
    readonly glowColor: number;
    readonly ringColor: number;
    readonly scale: number;
    readonly haloRadius: number;
    readonly maxGlowAlpha: number;
    readonly hasGlow: boolean;
    readonly hasShimmer: boolean;
    readonly hasSparkleRing: boolean;
}

const SUPERSAMPLED_TEXTURE_SIZE = 64;

/**
 * Pure visual style lookup per Conquest rarity tier & commodity so floating
 * pickups have compact, distinct 3D silhouettes and refined, understated glints
 * for rare/jackpot tiers without oversized blurry neon halos.
 */
export function oreVisualSpec(
    commodity: string,
    explicitRarity?: ConquestCargoRarity,
): OreVisualSpec {
    const rarity = explicitRarity ?? conquestCargoRarity(commodity);
    const lower = commodity.trim().toLowerCase();

    if (rarity === 'jackpot') {
        const isRelic = lower.includes('relic') || lower.includes('artifact');
        return {
            rarity,
            shape: 'salvage_core',
            displaySize: 19,
            tint: isRelic ? 0xf5d469 : 0xffcc42,
            primaryColor: isRelic ? 0xf5cb5c : 0xffc838,
            secondaryColor: isRelic ? 0x626b78 : 0x4f5a69,
            highlightColor: 0xfff6cf,
            shadowColor: 0x1e242d,
            glowColor: isRelic ? 0xf5bd36 : 0xffc62e,
            ringColor: 0xfff2ba,
            scale: 1,
            haloRadius: 12,
            maxGlowAlpha: 0.28,
            hasGlow: true,
            hasShimmer: true,
            hasSparkleRing: false,
        };
    }

    if (rarity === 'rare') {
        if (lower.includes('quantum') || lower.includes('dust')) {
            return {
                rarity,
                shape: 'crystal_cluster',
                displaySize: 17,
                tint: 0xde66ff,
                primaryColor: 0xd45cff,
                secondaryColor: 0x8d2bc7,
                highlightColor: 0xfad6ff,
                shadowColor: 0x3f105e,
                glowColor: 0xd948ff,
                ringColor: 0xf6c2ff,
                scale: 1,
                haloRadius: 10,
                maxGlowAlpha: 0.24,
                hasGlow: true,
                hasShimmer: false,
                hasSparkleRing: false,
            };
        }
        if (lower.includes('exotic') || lower.includes('mineral')) {
            return {
                rarity,
                shape: 'crystal_cluster',
                displaySize: 17,
                tint: 0x45e89a,
                primaryColor: 0x3ce092,
                secondaryColor: 0x18965c,
                highlightColor: 0xd4ffea,
                shadowColor: 0x0b4228,
                glowColor: 0x2de08a,
                ringColor: 0xbfffe0,
                scale: 1,
                haloRadius: 10,
                maxGlowAlpha: 0.24,
                hasGlow: true,
                hasShimmer: false,
                hasSparkleRing: false,
            };
        }
        return {
            rarity,
            shape: 'crystal_cluster',
            displaySize: 17,
            tint: 0x48e0ff,
            primaryColor: 0x38d8ff,
            secondaryColor: 0x1684b5,
            highlightColor: 0xdafaff,
            shadowColor: 0x0b3c57,
            glowColor: 0x2ad6ff,
            ringColor: 0xc2f6ff,
            scale: 1,
            haloRadius: 10,
            maxGlowAlpha: 0.24,
            hasGlow: true,
            hasShimmer: false,
            hasSparkleRing: false,
        };
    }

    if (rarity === 'industrial') {
        if (lower.includes('fuel') || lower.includes('isotope')) {
            return {
                rarity,
                shape: 'fuel_cell',
                displaySize: 15,
                tint: 0x5cd8c8,
                primaryColor: 0x44cbb8,
                secondaryColor: 0xb6c4d2,
                highlightColor: 0xdcfff9,
                shadowColor: 0x1d4d4a,
                glowColor: 0x48c9b8,
                ringColor: 0xb8f4ec,
                scale: 1,
                haloRadius: 0,
                maxGlowAlpha: 0,
                hasGlow: false,
                hasShimmer: false,
                hasSparkleRing: false,
            };
        }
        const isAlloy = lower.includes('alloy');
        return {
            rarity,
            shape: 'alloy_crate',
            displaySize: 15,
            tint: isAlloy ? 0xe5a55d : 0xc8b08a,
            primaryColor: isAlloy ? 0xd4924c : 0x8f9aa8,
            secondaryColor: isAlloy ? 0x7c8694 : 0xdca04e,
            highlightColor: isAlloy ? 0xffe2be : 0xe8eff7,
            shadowColor: isAlloy ? 0x4d3116 : 0x303740,
            glowColor: isAlloy ? 0xe09440 : 0xd4a458,
            ringColor: isAlloy ? 0xffd7a4 : 0xf4dfb4,
            scale: 1,
            haloRadius: 0,
            maxGlowAlpha: 0,
            hasGlow: false,
            hasShimmer: false,
            hasSparkleRing: false,
        };
    }

    // common
    const isWaterIce = lower.includes('water') || lower.includes('ice');
    if (isWaterIce) {
        return {
            rarity: 'common',
            shape: 'ice_shard',
            displaySize: 13,
            tint: 0x9cd3f2,
            primaryColor: 0x95d0f2,
            secondaryColor: 0x579cd1,
            highlightColor: 0xe8f8ff,
            shadowColor: 0x255178,
            glowColor: 0x8cc4eb,
            ringColor: 0xd8eefc,
            scale: 1,
            haloRadius: 0,
            maxGlowAlpha: 0,
            hasGlow: false,
            hasShimmer: false,
            hasSparkleRing: false,
        };
    }
    return {
        rarity: 'common',
        shape: 'ore_nugget',
        displaySize: 13,
        tint: 0xa4aebc,
        primaryColor: 0x99a4b3,
        secondaryColor: 0x677282,
        highlightColor: 0xdbe2ec,
        shadowColor: 0x303844,
        glowColor: 0x9aa5b2,
        ringColor: 0xd4dce6,
        scale: 1,
        haloRadius: 0,
        maxGlowAlpha: 0,
        hasGlow: false,
        hasShimmer: false,
        hasSparkleRing: false,
    };
}

function hexCss(color: number, alpha = 1): string {
    const r = (color >> 16) & 0xff;
    const g = (color >> 8) & 0xff;
    const b = color & 0xff;
    return alpha >= 1 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${alpha})`;
}

function fillPoly(
    ctx: CanvasRenderingContext2D,
    points: readonly (readonly [number, number])[],
    fill: string | CanvasGradient,
    stroke?: string,
    lineWidth = 1.2,
): void {
    if (points.length < 3) return;
    ctx.beginPath();
    ctx.moveTo(points[0]![0], points[0]![1]);
    for (let i = 1; i < points.length; i++) {
        ctx.lineTo(points[i]![0], points[i]![1]);
    }
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    if (stroke) {
        ctx.strokeStyle = stroke;
        ctx.lineWidth = lineWidth;
        ctx.lineJoin = 'round';
        ctx.stroke();
    }
}

function drawRoundedRectPath(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
): void {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
}

function renderIceShard3D(ctx: CanvasRenderingContext2D, spec: OreVisualSpec): void {
    // 3D faceted glacial prism tilted gently with crisp directional top-left lighting
    const topFacet: [number, number][] = [[30, 8], [46, 17], [34, 29], [16, 22]];
    const leftFacet: [number, number][] = [[16, 22], [34, 29], [28, 54], [14, 42]];
    const rightFacet: [number, number][] = [[46, 17], [51, 36], [35, 55], [28, 54], [34, 29]];
    const tipShadow: [number, number][] = [[51, 36], [42, 52], [35, 55]];

    const topGrad = ctx.createLinearGradient(16, 8, 46, 29);
    topGrad.addColorStop(0, hexCss(spec.highlightColor));
    topGrad.addColorStop(1, hexCss(spec.primaryColor));
    fillPoly(ctx, topFacet, topGrad, hexCss(spec.shadowColor, 0.85), 1.4);

    const leftGrad = ctx.createLinearGradient(14, 22, 34, 54);
    leftGrad.addColorStop(0, hexCss(spec.primaryColor));
    leftGrad.addColorStop(1, hexCss(spec.secondaryColor));
    fillPoly(ctx, leftFacet, leftGrad, hexCss(spec.shadowColor, 0.9), 1.4);

    const rightGrad = ctx.createLinearGradient(34, 24, 51, 55);
    rightGrad.addColorStop(0, hexCss(spec.secondaryColor));
    rightGrad.addColorStop(1, hexCss(spec.shadowColor));
    fillPoly(ctx, rightFacet, rightGrad, hexCss(spec.shadowColor, 0.95), 1.4);

    fillPoly(ctx, tipShadow, hexCss(spec.shadowColor, 0.92));

    // Crisp specular ridge lines
    ctx.strokeStyle = hexCss(0xffffff, 0.85);
    ctx.lineWidth = 1.6;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(30, 9);
    ctx.lineTo(17, 22);
    ctx.lineTo(34, 29);
    ctx.stroke();

    ctx.strokeStyle = hexCss(spec.highlightColor, 0.65);
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(34, 29);
    ctx.lineTo(29, 51);
    ctx.stroke();
}

function renderOreNugget3D(ctx: CanvasRenderingContext2D, spec: OreVisualSpec): void {
    // Chunky beveled angular mineral chunk with top plateau and directional side facets
    const outer: [number, number][] = [
        [22, 11], [41, 13], [53, 25], [49, 44], [34, 53], [16, 48], [11, 30],
    ];
    const plateau: [number, number][] = [
        [24, 19], [39, 20], [43, 30], [34, 39], [21, 35], [19, 26],
    ];

    // Base shadow silhouette
    fillPoly(ctx, outer, hexCss(spec.shadowColor), hexCss(0x14181f), 1.8);

    // Upper-left lit bevels
    fillPoly(ctx, [[22, 11], [41, 13], [39, 20], [24, 19]], hexCss(spec.highlightColor, 0.92));
    fillPoly(ctx, [[11, 30], [22, 11], [24, 19], [19, 26]], hexCss(spec.primaryColor));
    fillPoly(ctx, [[11, 30], [19, 26], [21, 35], [16, 48]], hexCss(spec.secondaryColor));

    // Mid-right and lower-right shaded bevels
    fillPoly(ctx, [[41, 13], [53, 25], [43, 30], [39, 20]], hexCss(spec.secondaryColor));
    fillPoly(ctx, [[53, 25], [49, 44], [34, 39], [43, 30]], hexCss(spec.shadowColor, 0.92));
    fillPoly(ctx, [[16, 48], [21, 35], [34, 39], [49, 44], [34, 53]], hexCss(spec.shadowColor));

    // Lit top mineral plateau
    const topGrad = ctx.createLinearGradient(19, 19, 43, 39);
    topGrad.addColorStop(0, hexCss(spec.highlightColor));
    topGrad.addColorStop(0.55, hexCss(spec.primaryColor));
    topGrad.addColorStop(1, hexCss(spec.secondaryColor));
    fillPoly(ctx, plateau, topGrad, hexCss(spec.shadowColor, 0.7), 1.1);

    // Metallic ore vein glints
    ctx.strokeStyle = hexCss(0xffffff, 0.78);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(24, 19);
    ctx.lineTo(38, 20);
    ctx.stroke();

    ctx.fillStyle = hexCss(0xffffff, 0.75);
    ctx.beginPath();
    ctx.arc(28, 26, 1.8, 0, Math.PI * 2);
    ctx.arc(36, 32, 1.3, 0, Math.PI * 2);
    ctx.fill();
}

function renderAlloyCrate3D(ctx: CanvasRenderingContext2D, spec: OreVisualSpec): void {
    // 3D beveled metallic cargo ingot crate with structural strapping bands & dark seam
    ctx.save();
    ctx.translate(32, 32);
    ctx.rotate(-0.22);

    // Drop shadow / underside bevel
    drawRoundedRectPath(ctx, -21, -17, 42, 34, 6);
    ctx.fillStyle = hexCss(spec.shadowColor);
    ctx.fill();
    ctx.strokeStyle = hexCss(0x11151c);
    ctx.lineWidth = 1.8;
    ctx.stroke();

    // Main 3D metallic top-lit face
    const bodyGrad = ctx.createLinearGradient(-20, -16, 20, 16);
    bodyGrad.addColorStop(0, hexCss(spec.highlightColor));
    bodyGrad.addColorStop(0.32, hexCss(spec.primaryColor));
    bodyGrad.addColorStop(0.78, hexCss(spec.secondaryColor));
    bodyGrad.addColorStop(1, hexCss(spec.shadowColor));
    drawRoundedRectPath(ctx, -19, -15, 38, 30, 5);
    ctx.fillStyle = bodyGrad;
    ctx.fill();

    // Recessed inner metallic panel
    drawRoundedRectPath(ctx, -15, -10, 30, 20, 3);
    const panelGrad = ctx.createLinearGradient(-15, -10, 15, 10);
    panelGrad.addColorStop(0, hexCss(spec.shadowColor, 0.78));
    panelGrad.addColorStop(0.5, hexCss(spec.primaryColor, 0.9));
    panelGrad.addColorStop(1, hexCss(spec.highlightColor, 0.65));
    ctx.fillStyle = panelGrad;
    ctx.fill();
    ctx.strokeStyle = hexCss(spec.shadowColor, 0.9);
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // Two forged metallic strapping bands wrapping across the crate
    for (const bx of [-10, 5]) {
        const bandGrad = ctx.createLinearGradient(bx, -16, bx + 5, 16);
        bandGrad.addColorStop(0, hexCss(spec.highlightColor));
        bandGrad.addColorStop(0.45, hexCss(spec.secondaryColor));
        bandGrad.addColorStop(1, hexCss(spec.shadowColor));
        ctx.fillStyle = bandGrad;
        ctx.fillRect(bx, -15.5, 5, 31);
        ctx.strokeStyle = hexCss(spec.shadowColor, 0.85);
        ctx.lineWidth = 1;
        ctx.strokeRect(bx, -15.5, 5, 31);
    }

    // Center recessed seam & corner rivets
    ctx.strokeStyle = hexCss(spec.shadowColor, 0.85);
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.moveTo(-15, 0);
    ctx.lineTo(15, 0);
    ctx.stroke();

    // Crisp top-left specular bevel edge
    ctx.strokeStyle = hexCss(0xffffff, 0.8);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(-16, -14.5);
    ctx.lineTo(14, -14.5);
    ctx.moveTo(-18.5, -11);
    ctx.lineTo(-18.5, 9);
    ctx.stroke();

    ctx.restore();
}

function renderFuelCell3D(ctx: CanvasRenderingContext2D, spec: OreVisualSpec): void {
    // 3D cylindrical pressurized fuel canister with metallic dome end-caps & teal sight-glass core
    ctx.save();
    ctx.translate(32, 32);
    ctx.rotate(-0.48);

    // Outer dark metallic contour
    drawRoundedRectPath(ctx, -23, -12, 46, 24, 11);
    ctx.fillStyle = hexCss(spec.shadowColor);
    ctx.fill();
    ctx.strokeStyle = hexCss(0x101820);
    ctx.lineWidth = 1.8;
    ctx.stroke();

    // Metallic silver end-caps (cylindrical shading top-to-bottom)
    const capGrad = ctx.createLinearGradient(0, -11, 0, 11);
    capGrad.addColorStop(0, hexCss(0xf2f7fc));
    capGrad.addColorStop(0.32, hexCss(spec.secondaryColor));
    capGrad.addColorStop(0.72, hexCss(0x616f7d));
    capGrad.addColorStop(1, hexCss(0x28323c));
    drawRoundedRectPath(ctx, -21, -10.5, 42, 21, 9.5);
    ctx.fillStyle = capGrad;
    ctx.fill();

    // Recessed pressurized teal core chamber in center
    const coreGrad = ctx.createLinearGradient(0, -9, 0, 9);
    coreGrad.addColorStop(0, hexCss(spec.highlightColor));
    coreGrad.addColorStop(0.28, hexCss(spec.primaryColor));
    coreGrad.addColorStop(0.75, hexCss(0x1d8c7d));
    coreGrad.addColorStop(1, hexCss(spec.shadowColor));
    ctx.fillStyle = coreGrad;
    ctx.fillRect(-11, -9.5, 22, 19);

    // Brushed steel collar rings flanking the fuel core
    for (const rx of [-12.5, 9.5]) {
        const ringGrad = ctx.createLinearGradient(0, -11, 0, 11);
        ringGrad.addColorStop(0, hexCss(0xffffff));
        ringGrad.addColorStop(0.4, hexCss(0x9aa8b6));
        ringGrad.addColorStop(1, hexCss(0x2d3742));
        ctx.fillStyle = ringGrad;
        ctx.fillRect(rx, -10.5, 3.2, 21);
        ctx.strokeStyle = hexCss(0x182028, 0.8);
        ctx.lineWidth = 0.9;
        ctx.strokeRect(rx, -10.5, 3.2, 21);
    }

    // Specular glass highlight strip along top cylinder ridge
    ctx.strokeStyle = hexCss(0xffffff, 0.85);
    ctx.lineWidth = 2.0;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-16, -6.2);
    ctx.lineTo(15, -6.2);
    ctx.stroke();

    ctx.restore();
}

function renderCrystalCluster3D(ctx: CanvasRenderingContext2D, spec: OreVisualSpec): void {
    // 3D multi-faceted twin crystal cluster emerging from a dark rocky mineral base
    // 1. Secondary angled side spire (behind right)
    const sideLeft: [number, number][] = [[34, 42], [44, 16], [50, 21], [42, 46]];
    const sideRight: [number, number][] = [[50, 21], [54, 29], [46, 48], [42, 46]];
    fillPoly(ctx, sideLeft, hexCss(spec.primaryColor), hexCss(spec.shadowColor, 0.9), 1.3);
    fillPoly(ctx, sideRight, hexCss(spec.shadowColor, 0.92), hexCss(spec.shadowColor), 1.2);

    // 2. Small left accent shard
    const smallLeft: [number, number][] = [[13, 27], [20, 23], [24, 46], [16, 45]];
    const smallRight: [number, number][] = [[20, 23], [27, 29], [27, 47], [24, 46]];
    fillPoly(ctx, smallLeft, hexCss(spec.highlightColor, 0.95), hexCss(spec.shadowColor, 0.85), 1.2);
    fillPoly(ctx, smallRight, hexCss(spec.secondaryColor), hexCss(spec.shadowColor, 0.85), 1.2);

    // 3. Main central tall hexagonal crystal spire with pyramidal tip
    const tipLeft: [number, number][] = [[30, 6], [21, 18], [30, 22]];
    const tipRight: [number, number][] = [[30, 6], [30, 22], [40, 17]];
    const shaftLeft: [number, number][] = [[21, 18], [30, 22], [30, 48], [21, 46]];
    const shaftRight: [number, number][] = [[30, 22], [40, 17], [39, 46], [30, 48]];

    fillPoly(ctx, tipLeft, hexCss(spec.highlightColor), hexCss(spec.shadowColor, 0.8), 1.2);
    fillPoly(ctx, tipRight, hexCss(spec.primaryColor), hexCss(spec.shadowColor, 0.85), 1.2);

    const leftGrad = ctx.createLinearGradient(21, 18, 30, 48);
    leftGrad.addColorStop(0, hexCss(spec.highlightColor));
    leftGrad.addColorStop(0.45, hexCss(spec.primaryColor));
    leftGrad.addColorStop(1, hexCss(spec.secondaryColor));
    fillPoly(ctx, shaftLeft, leftGrad, hexCss(spec.shadowColor, 0.85), 1.3);

    const rightGrad = ctx.createLinearGradient(30, 17, 40, 48);
    rightGrad.addColorStop(0, hexCss(spec.secondaryColor));
    rightGrad.addColorStop(1, hexCss(spec.shadowColor));
    fillPoly(ctx, shaftRight, rightGrad, hexCss(spec.shadowColor, 0.95), 1.3);

    // 4. Dark faceted mineral matrix base grounding the cluster
    const baseRock: [number, number][] = [
        [15, 44], [25, 41], [41, 42], [49, 46], [43, 55], [22, 55],
    ];
    const baseGrad = ctx.createLinearGradient(15, 42, 49, 55);
    baseGrad.addColorStop(0, hexCss(0x4e5866));
    baseGrad.addColorStop(1, hexCss(0x1b2028));
    fillPoly(ctx, baseRock, baseGrad, hexCss(0x0f1218), 1.4);

    // 5. Crisp white specular ridge highlights
    ctx.strokeStyle = hexCss(0xffffff, 0.9);
    ctx.lineWidth = 1.6;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(30, 7);
    ctx.lineTo(30, 42);
    ctx.moveTo(44, 17);
    ctx.lineTo(42, 36);
    ctx.stroke();
}

function renderSalvageCore3D(ctx: CanvasRenderingContext2D, spec: OreVisualSpec): void {
    // 3D beveled octagonal metallic reactor core / gilded relic housing
    const cx = 32;
    const cy = 32;
    const oct = (radius: number): [number, number][] => {
        const pts: [number, number][] = [];
        for (let i = 0; i < 8; i++) {
            const a = (i * Math.PI) / 4 + Math.PI / 8;
            pts.push([cx + Math.cos(a) * radius, cy + Math.sin(a) * radius]);
        }
        return pts;
    };

    const outerPts = oct(24);
    const bevelPts = oct(19);
    const goldPts = oct(15.5);

    // Outer gunmetal beveled armor housing (8 individually lit bevel segments)
    fillPoly(ctx, outerPts, hexCss(spec.shadowColor), hexCss(0x0d1016), 2.0);
    for (let i = 0; i < 8; i++) {
        const next = (i + 1) % 8;
        const midAngle = ((i + 0.5) * Math.PI) / 4 + Math.PI / 8;
        // Directional top-left key light dot product
        const light = -(Math.cos(midAngle) * 0.72 + Math.sin(midAngle) * 0.72);
        const facetColor = light > 0.35
            ? hexCss(0x9aa6b5)
            : light > -0.15
                ? hexCss(spec.secondaryColor)
                : hexCss(spec.shadowColor);
        fillPoly(
            ctx,
            [outerPts[i]!, outerPts[next]!, bevelPts[next]!, bevelPts[i]!],
            facetColor,
            hexCss(0x141922, 0.8),
            1.0,
        );
    }

    // Gilded gold beveled trim frame
    const goldGrad = ctx.createLinearGradient(14, 14, 50, 50);
    goldGrad.addColorStop(0, hexCss(spec.highlightColor));
    goldGrad.addColorStop(0.45, hexCss(spec.primaryColor));
    goldGrad.addColorStop(1, hexCss(0x8c6216));
    fillPoly(ctx, bevelPts, goldGrad, hexCss(0x2b1e08), 1.3);

    // Recessed dark inner reactor chamber
    fillPoly(ctx, goldPts, hexCss(0x171d26), hexCss(0x0b0e14), 1.2);

    // 4 bolted metallic corner lugs
    for (let i = 0; i < 4; i++) {
        const a = (i * Math.PI) / 2 + Math.PI / 4;
        const lx = cx + Math.cos(a) * 18.5;
        const ly = cy + Math.sin(a) * 18.5;
        ctx.beginPath();
        ctx.arc(lx, ly, 2.2, 0, Math.PI * 2);
        ctx.fillStyle = hexCss(spec.highlightColor, 0.9);
        ctx.fill();
        ctx.strokeStyle = hexCss(0x1f252e);
        ctx.lineWidth = 0.9;
        ctx.stroke();
    }

    // 3D spherical glowing reactor core eye
    const coreGrad = ctx.createRadialGradient(cx - 3.5, cy - 3.5, 1.5, cx, cy, 10.5);
    coreGrad.addColorStop(0, hexCss(0xffffff));
    coreGrad.addColorStop(0.32, hexCss(spec.highlightColor));
    coreGrad.addColorStop(0.72, hexCss(spec.primaryColor));
    coreGrad.addColorStop(1, hexCss(0x6e4208));
    ctx.beginPath();
    ctx.arc(cx, cy, 10, 0, Math.PI * 2);
    ctx.fillStyle = coreGrad;
    ctx.fill();
    ctx.strokeStyle = hexCss(spec.highlightColor, 0.75);
    ctx.lineWidth = 1.1;
    ctx.stroke();

    // Crisp off-center specular lens glint
    ctx.beginPath();
    ctx.arc(cx - 3.5, cy - 3.8, 2.4, 0, Math.PI * 2);
    ctx.fillStyle = hexCss(0xffffff, 0.95);
    ctx.fill();
}

const cachedOreTextures = new Map<string, PIXI.Texture>();

function oreTextureCacheKey(spec: OreVisualSpec): string {
    return `${spec.shape}:${spec.primaryColor.toString(16)}:${spec.secondaryColor.toString(16)}:${spec.highlightColor.toString(16)}:${spec.shadowColor.toString(16)}`;
}

function getOrCreateOre3DTexture(spec: OreVisualSpec): PIXI.Texture | undefined {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        return undefined;
    }
    const key = oreTextureCacheKey(spec);
    const existing = cachedOreTextures.get(key);
    if (existing && !existing.destroyed) {
        return existing;
    }

    const canvas = document.createElement('canvas');
    canvas.width = SUPERSAMPLED_TEXTURE_SIZE;
    canvas.height = SUPERSAMPLED_TEXTURE_SIZE;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        return undefined;
    }
    ctx.clearRect(0, 0, SUPERSAMPLED_TEXTURE_SIZE, SUPERSAMPLED_TEXTURE_SIZE);

    switch (spec.shape) {
        case 'ice_shard':
            renderIceShard3D(ctx, spec);
            break;
        case 'ore_nugget':
            renderOreNugget3D(ctx, spec);
            break;
        case 'alloy_crate':
            renderAlloyCrate3D(ctx, spec);
            break;
        case 'fuel_cell':
            renderFuelCell3D(ctx, spec);
            break;
        case 'crystal_cluster':
            renderCrystalCluster3D(ctx, spec);
            break;
        case 'salvage_core':
            renderSalvageCore3D(ctx, spec);
            break;
    }

    const texture = PIXI.Texture.from(canvas);
    cachedOreTextures.set(key, texture);
    return texture;
}

/**
 * Clean headless fallback (`PIXI.Graphics` faceted polygon) with a distinct
 * silhouette per `OreShapeKind` when running in Node unit tests without DOM.
 */
function createHeadlessOreGraphic(spec: OreVisualSpec): PIXI.Graphics {
    const g = new PIXI.Graphics();
    g.label = `Ore3DFallback:${spec.shape}`;
    const r = spec.displaySize * 0.5;
    switch (spec.shape) {
        case 'ice_shard':
            g.poly([0, -r, r * 0.72, -r * 0.25, r * 0.45, r, -r * 0.65, r * 0.55, -r * 0.7, -r * 0.35])
                .fill({ color: spec.primaryColor })
                .stroke({ width: 1, color: spec.highlightColor });
            break;
        case 'ore_nugget':
            g.poly([-r * 0.5, -r * 0.85, r * 0.55, -r * 0.75, r, -r * 0.1, r * 0.7, r * 0.8, -r * 0.25, r * 0.9, -r * 0.95, r * 0.2])
                .fill({ color: spec.primaryColor })
                .stroke({ width: 1, color: spec.shadowColor });
            break;
        case 'alloy_crate':
            g.roundRect(-r * 0.92, -r * 0.74, r * 1.84, r * 1.48, 2)
                .fill({ color: spec.primaryColor })
                .stroke({ width: 1.2, color: spec.secondaryColor });
            break;
        case 'fuel_cell':
            g.roundRect(-r, -r * 0.52, r * 2, r * 1.04, r * 0.45)
                .fill({ color: spec.secondaryColor })
                .rect(-r * 0.48, -r * 0.45, r * 0.96, r * 0.9)
                .fill({ color: spec.primaryColor });
            break;
        case 'crystal_cluster':
            g.poly([0, -r, r * 0.5, -r * 0.2, r * 0.42, r * 0.85, -r * 0.42, r * 0.85, -r * 0.5, -r * 0.2])
                .fill({ color: spec.primaryColor })
                .poly([r * 0.2, r * 0.5, r * 0.85, -r * 0.55, r, -r * 0.1, r * 0.65, r * 0.8])
                .fill({ color: spec.secondaryColor });
            break;
        case 'salvage_core': {
            const oct: number[] = [];
            for (let i = 0; i < 8; i++) {
                const a = (i * Math.PI) / 4 + Math.PI / 8;
                oct.push(Math.cos(a) * r, Math.sin(a) * r);
            }
            g.poly(oct)
                .fill({ color: spec.secondaryColor })
                .stroke({ width: 1.2, color: spec.primaryColor })
                .circle(0, 0, r * 0.45)
                .fill({ color: spec.highlightColor });
            break;
        }
    }
    return g;
}

interface OreVisualEntry {
    readonly container: PIXI.Container;
    readonly spec: OreVisualSpec;
    readonly phase: number;
    readonly body: PIXI.Sprite | PIXI.Graphics;
    readonly managedObjects: ReadonlySet<PIXI.ContainerChild>;
    readonly glint?: PIXI.Graphics;
    readonly shimmer?: PIXI.Graphics;
    hiddenChildCount: number;
}

const OreVisualStoreResource =
    new Resource<Map<string, OreVisualEntry>>('OreVisualStore');

function createOreVisualEntry(
    spec: OreVisualSpec,
    container: PIXI.Container,
    seed: number,
): OreVisualEntry {
    let glint: PIXI.Graphics | undefined;
    let shimmer: PIXI.Graphics | undefined;
    const managedObjects = new Set<PIXI.ContainerChild>();

    // Refined, tight specular glint/rim ONLY for rare & jackpot tiers (alpha <= 0.28)
    if (spec.hasGlow && spec.haloRadius > 0) {
        glint = new PIXI.Graphics();
        glint.label = `OreGlint:${spec.rarity}`;
        const r = Math.min(spec.haloRadius, spec.displaySize * 0.65);
        glint.circle(0, 0, r).fill({ color: spec.glowColor, alpha: 0.16 });
        glint.circle(0, 0, r * 0.74).stroke({ width: 1, color: spec.ringColor, alpha: 0.24 });
        glint.alpha = spec.maxGlowAlpha;
        container.addChild(glint);
        managedObjects.add(glint);
    }

    const texture = getOrCreateOre3DTexture(spec);
    let body: PIXI.Sprite | PIXI.Graphics;
    if (texture) {
        const sprite = new PIXI.Sprite(texture);
        sprite.label = `Ore3DSprite:${spec.shape}`;
        sprite.anchor.set(0.5, 0.5);
        sprite.width = spec.displaySize;
        sprite.height = spec.displaySize;
        body = sprite;
    } else {
        body = createHeadlessOreGraphic(spec);
    }
    container.addChild(body);
    managedObjects.add(body);

    // Compact specular star glint for jackpot relics/cores (no giant orbital ring!)
    if (spec.hasShimmer) {
        shimmer = new PIXI.Graphics();
        shimmer.label = `OreSpecularGlint:${spec.rarity}`;
        const arm = Math.min(spec.displaySize * 0.45, 8.5);
        const inner = 1.6;
        shimmer.poly([
            0, -arm,
            inner, -inner,
            arm, 0,
            inner, inner,
            0, arm,
            -inner, inner,
            -arm, 0,
            -inner, -inner,
        ]).fill({ color: spec.ringColor, alpha: 0.9 });
        shimmer.alpha = 0.22;
        container.addChild(shimmer);
        managedObjects.add(shimmer);
    }

    return {
        container,
        spec,
        phase: seed,
        body,
        managedObjects,
        glint,
        shimmer,
        hiddenChildCount: -1,
    };
}

function hideRetailAsteroidChildren(
    entry: OreVisualEntry,
    graphic: { container: PIXI.Container; sprites: Map<string, { pixiSprite: PIXI.Sprite }> },
): void {
    const childCount = graphic.container.children.length;
    if (entry.hiddenChildCount === childCount) {
        return;
    }
    for (let i = 0; i < childCount; i++) {
        const child = graphic.container.children[i]!;
        if (!entry.managedObjects.has(child)) {
            child.visible = false;
        }
    }
    for (const sprite of graphic.sprites.values()) {
        sprite.pixiSprite.visible = false;
    }
    entry.hiddenChildCount = childCount;
}

function disposeOreVisualEntry(entry: OreVisualEntry): void {
    if (!entry.body.destroyed) {
        entry.body.removeFromParent();
        if (entry.body instanceof PIXI.Sprite) {
            // Never destroy shared cached 3D textures on per-entity disposal
            entry.body.destroy({ texture: false });
        } else {
            entry.body.destroy();
        }
    }
    if (entry.glint && !entry.glint.destroyed) {
        entry.glint.removeFromParent();
        entry.glint.destroy();
    }
    if (entry.shimmer && !entry.shimmer.destroyed) {
        entry.shimmer.removeFromParent();
        entry.shimmer.destroy();
    }
}

const OreDisplayUpdateSystem = new System({
    name: 'OreDisplayUpdate',
    after: [ObjectDrawSystem],
    args: [
        OreComponent,
        AnimationGraphicComponent,
        TimeResource,
        UUID,
        OreVisualStoreResource,
    ] as const,
    step(ore, graphic, time, entityUuid, store) {
        if (graphic.managed.disposed) {
            return;
        }
        let entry = store.get(entityUuid);
        if (entry && entry.container !== graphic.container) {
            disposeOreVisualEntry(entry);
            store.delete(entityUuid);
            entry = undefined;
        }
        if (!entry) {
            const spec = oreVisualSpec(ore.commodity, ore.rarity);
            const seed = ((entityUuid.charCodeAt(0) || 0) * 0.37) % (Math.PI * 2);
            entry = createOreVisualEntry(spec, graphic.container, seed);
            graphic.container.scale.set(1);
            graphic.container.zIndex = 6;
            store.set(entityUuid, entry);
        }

        // Keep oversized retail asteroid sprites hidden even if async sprites attach later
        hideRetailAsteroidChildren(entry, graphic);

        const tSec = time.time * 0.001;
        const spec = entry.spec;

        if (entry.glint && !entry.glint.destroyed) {
            const maxAlpha = Math.min(0.28, spec.maxGlowAlpha);
            const minAlpha = maxAlpha * 0.55;
            const wave = 0.5 + 0.5 * Math.sin(tSec * (spec.rarity === 'jackpot' ? 3.8 : 2.8) + entry.phase);
            entry.glint.alpha = minAlpha + (maxAlpha - minAlpha) * wave;
            const s = 0.94 + 0.08 * wave;
            entry.glint.scale.set(s);
        }

        if (entry.shimmer && !entry.shimmer.destroyed) {
            entry.shimmer.rotation = tSec * -1.4 + entry.phase;
            const wave = 0.5 + 0.5 * Math.sin(tSec * 4.0 + entry.phase);
            entry.shimmer.alpha = 0.12 + 0.16 * wave;
            entry.shimmer.scale.set(0.85 + 0.18 * wave);
        }
    },
});

const OreDisplayCleanupSystem = new System({
    name: 'OreDisplayCleanup',
    events: [DeleteEvent],
    args: [UUID, OreVisualStoreResource] as const,
    step(entityUuid, store) {
        const entry = store.get(entityUuid);
        if (!entry) {
            return;
        }
        disposeOreVisualEntry(entry);
        store.delete(entityUuid);
    },
});

export const OreDisplayPlugin: Plugin = {
    name: 'OreDisplayPlugin',
    build(world) {
        world.resources.set(OreVisualStoreResource, new Map());
        world.addSystem(OreDisplayUpdateSystem);
        world.addSystem(OreDisplayCleanupSystem);
    },
    remove(world) {
        const store = world.resources.get(OreVisualStoreResource);
        if (store) {
            for (const entry of store.values()) {
                disposeOreVisualEntry(entry);
            }
            store.clear();
        }
        world.removeSystem(OreDisplayUpdateSystem);
        world.removeSystem(OreDisplayCleanupSystem);
        world.resources.delete(OreVisualStoreResource);
    },
};

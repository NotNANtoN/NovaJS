import { Entities, RunQuery, UUID } from "nova_ecs/arg_types";
import { Optional } from "nova_ecs/optional";
import { Plugin } from 'nova_ecs/plugin';
import { MovementStateComponent } from "nova_ecs/plugins/movement_plugin";
import { TimeResource } from "nova_ecs/plugins/time_plugin";
import { Resource } from "nova_ecs/resource";
import { System } from "nova_ecs/system";
import { Query } from "nova_ecs/query";
import * as PIXI from "pixi.js";
import { GameData } from "../client/gamedata/GameData";
import { GameDataResource } from "../nova_plugin/game_data_resource";
import { PlayerShipSelector } from "../nova_plugin/player_ship_plugin";
import { TargetComponent } from "../nova_plugin/target_component";
import { AsteroidComponent, OreComponent } from "../nova_plugin/asteroid_plugin";
import { DisabledComponent } from "../nova_plugin/disabled_plugin";
import { GovtComponent } from "../nova_plugin/npc_components";
import { ConquestBotComponent, isConquestMode, isFfaMode, playerConquestFaction } from "../nova_plugin/conquest_config";
import { PlayerStateComponent } from "../nova_plugin/player_state";
import { areWingmates } from "../nova_plugin/wing";
import { HiredEscortComponent } from "../nova_plugin/escort_plugin";
import { GovernmentRelationResource, relation } from "../nova_plugin/govt_relations";
import { ArenaProtectionComponent } from "../nova_plugin/arena_protection_component";
import { CLASSIC_HUD_FONT, isDebugMode } from "./classic_hud_theme";
import { ScreenSize } from "./screen_size_plugin";
import { AnimationGraphicComponent, ObjectDrawSystem } from "./animation_graphic_plugin";
import { StatusBarResource } from "./status_bar";
import { Space } from "./space_resource";
import { createGraphicHandle, ManagedGraphic } from './managed_graphic';
import { formatDebugAiModelTag } from "./target_label";

const NUM_CORNERS = 4;
const TIME_TO_TARGET = 100; // milliseconds

const STYLE_COLORS: Readonly<Record<string, number>> = {
    hostile: 0xe05050,
    neutral: 0xe8df7a,
    friendly: 0x62d982,
    disabled: 0x8c8c94,
    player: 0xd4d4d8,
    escort: 0x62d982,
};

function createFallbackCornerTexture(color: number): PIXI.Texture {
    if (typeof document === 'undefined') {
        return PIXI.Texture.EMPTY;
    }
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 16;
    const ctx = canvas.getContext('2d');
    if (ctx) {
        const hex = '#' + color.toString(16).padStart(6, '0');
        ctx.fillStyle = hex;
        ctx.fillRect(0, 0, 14, 2);
        ctx.fillRect(0, 0, 2, 14);
    }
    return PIXI.Texture.from(canvas);
}

/**
 * Pure helper computing the optional floating space callsign above a targeted
 * ship. Keeps deep space pure EV Nova black: NPC/bot callsigns and `[RL-*]`
 * tags are hidden during normal gameplay (their name/hull live in the Target
 * CRT) and shown only under `?debug`. Human players get a subtle 9px silver
 * callsign.
 */
export function resolveSpaceTargetCallsign(params: {
    targetPlayer?: { pilotName?: string };
    conquestBot?: {
        callsign: string;
        tier: number;
        personality?: string;
        garrison?: boolean;
        mode?: string;
        squadId?: string;
        aiModel?: string;
    };
    isWingmate: boolean;
    inFfa: boolean;
    isConquest: boolean;
    sameConquestFaction?: boolean;
    conquestTag?: string;
    spawnProtected?: boolean;
    debugEnabled?: boolean;
}): { text?: string; fill: number } {
    const debug = params.debugEnabled ?? isDebugMode();
    if (params.isWingmate) {
        const name = params.targetPlayer?.pilotName?.trim();
        return { text: name ? `WING ${name}` : 'WINGMATE', fill: 0xe8df7a };
    }
    if (params.targetPlayer) {
        const name = params.targetPlayer.pilotName?.trim() || 'Pilot';
        const base = params.isConquest && params.conquestTag
            ? `[${params.conquestTag}] ${name}`
            : name;
        const text = params.spawnProtected ? `${base} [PROT]` : base;
        return { text, fill: 0xc8ccd2 };
    }
    if (params.conquestBot && debug) {
        const aiTag = formatDebugAiModelTag(params.conquestBot.aiModel, true);
        const aiSuffix = aiTag ? ` · ${aiTag}` : '';
        const roleTag = params.inFfa
            ? (params.conquestBot.personality ?? 'raider').toUpperCase()
            : params.conquestBot.garrison
                ? 'FLEET'
                : params.conquestBot.mode === 'gather'
                    ? 'MINER'
                    : params.conquestBot.squadId
                        ? 'SQUAD'
                        : 'RAIDER';
        const base = `${params.conquestBot.callsign} [T${params.conquestBot.tier + 1} ${roleTag}${aiSuffix}]`;
        return {
            text: params.spawnProtected ? `${base} [PROT]` : base,
            fill: 0xc8ccd2,
        };
    }
    return { text: undefined, fill: 0xc8ccd2 };
}

export class TargetCorners {
    readonly id: string;
    private targetTime = 0;
    targetUuid?: string;
    container = new PIXI.Container();
    readonly managed: ManagedGraphic = createGraphicHandle(this.container);
    private sprites: PIXI.Sprite[] = [];
    private textures = new Map<string, PIXI.Texture>();
    private fallbackTextures: PIXI.Texture[] = [];
    private currentStyle = 'neutral';
    private appliedStyle?: string;
    private appliedTexture?: PIXI.Texture;
    private lastCallsign = '';
    private lastCallsignColor = 0xc8ccd2;
    private lastOffscreenText = '';
    private lastOffscreenColor = -1;
    private spritesVisible = true;
    private callsignText = new PIXI.Text({
        text: '',
        style: {
            fontFamily: CLASSIC_HUD_FONT,
            fontSize: 9,
            fill: 0xc8ccd2,
            align: 'center',
            dropShadow: {
                alpha: 0.9,
                angle: Math.PI / 4,
                blur: 0,
                color: 0x000000,
                distance: 1,
            },
        },
    });
    private readonly offscreenContainer = new PIXI.Container();
    private readonly chevron = new PIXI.Graphics();
    private readonly offscreenText = new PIXI.Text({
        text: '',
        style: {
            fontFamily: CLASSIC_HUD_FONT,
            fontSize: 9,
            fontWeight: 'bold',
            fill: 0xd4d4d8,
            align: 'center',
            dropShadow: {
                alpha: 0.9,
                angle: Math.PI / 4,
                blur: 0,
                color: 0x000000,
                distance: 1,
            },
        },
    });
    built: Promise<void>;

    constructor(gameData: GameData, id = 'targetCorners') {
        this.id = id;
        this.visible = false;
        this.container.zIndex = 1000;

        const cornerRotations = [
            0,
            Math.PI / 2,
            Math.PI,
            (3 * Math.PI) / 2,
        ];

        for (let i = 0; i < NUM_CORNERS; i++) {
            const sprite = new PIXI.Sprite();
            sprite.anchor.set(0, 0);
            sprite.rotation = cornerRotations[i]!;
            this.container.addChild(sprite);
            this.sprites.push(sprite);
        }

        this.callsignText.anchor.set(0.5, 1);
        this.callsignText.visible = false;
        this.container.addChild(this.callsignText);

        // Off-screen directional chevron pointing along +X; rotated and tinted per frame.
        const wingAngle = Math.PI * 0.75;
        this.chevron
            .poly([
                10, 0,
                Math.cos(wingAngle) * 8, Math.sin(wingAngle) * 8,
                -2, 0,
                Math.cos(-wingAngle) * 8, Math.sin(-wingAngle) * 8,
            ])
            .fill(0xffffff);

        this.offscreenContainer.visible = false;
        this.offscreenText.anchor.set(0.5, 0.5);
        this.offscreenContainer.addChild(this.chevron);
        this.offscreenContainer.addChild(this.offscreenText);
        this.container.addChild(this.offscreenContainer);

        this.built = this.build(gameData, id);
    }

    private async build(gameData: GameData, id: string) {
        if (this.managed.disposed) return;
        const isPlanet = id === 'planetCorners';
        const registerFallback = (name: string, color: number) => {
            const tex = createFallbackCornerTexture(color);
            this.textures.set(name, tex);
            if (tex !== PIXI.Texture.EMPTY) {
                this.fallbackTextures.push(tex);
            }
        };
        registerFallback('neutral', isPlanet ? 0xd4d4d8 : 0xe8df7a);
        registerFallback('hostile', 0xe05050);
        registerFallback('friendly', 0x62d982);
        registerFallback('disabled', 0x8c8c94);
        registerFallback('player', 0xd4d4d8);
        registerFallback('escort', 0x62d982);
        this.appliedTexture = undefined;
        this.setStyle(this.currentStyle);

        try {
            const targetCornersData = await gameData.data.TargetCorners.get(id);
            if (this.managed.disposed) return;
            if (targetCornersData?.images) {
                for (const [cornerName, imageId] of Object.entries(targetCornersData.images)) {
                    try {
                        const texture = await gameData.textureFromCicn(imageId);
                        if (this.managed.disposed) return;
                        if (texture && texture !== PIXI.Texture.EMPTY) {
                            this.textures.set(cornerName, texture);
                        }
                    } catch (e) {
                        console.warn(`Failed to load corner texture ${imageId}`, e);
                    }
                }
            }
        } catch (e) {
            console.warn(`Failed to load target corners data ${id}`, e);
        }
        if (this.managed.disposed) return;
        this.appliedTexture = undefined;
        this.setStyle(this.currentStyle);
    }

    setPosition({ x, y }: { x: number, y: number }) {
        this.container.position.x = x;
        this.container.position.y = y;
    }

    setStyle(style: string) {
        this.currentStyle = style;
        const texture = this.textures.get(style);
        if (texture && (style !== this.appliedStyle || texture !== this.appliedTexture)) {
            this.appliedStyle = style;
            this.appliedTexture = texture;
            for (let i = 0; i < NUM_CORNERS; i++) {
                this.sprites[i]!.texture = texture;
            }
        }
    }

    attachTo(parent: PIXI.Container): void {
        if (!this.managed.disposed && this.container.parent !== parent) {
            parent.addChild(this.container);
        }
    }

    dispose(): void {
        for (let i = 0; i < this.sprites.length; i++) {
            const sprite = this.sprites[i];
            if (sprite && !sprite.destroyed) {
                sprite.texture = PIXI.Texture.EMPTY;
            }
        }
        for (const tex of this.fallbackTextures) {
            if (!tex.destroyed) {
                tex.destroy(true);
            }
        }
        this.fallbackTextures = [];
        this.textures.clear();
        this.appliedTexture = undefined;
        this.managed.dispose();
    }

    get visible(): boolean {
        return this.container.visible;
    }

    set visible(value: boolean) {
        this.container.visible = value;
        if (!value) {
            this.offscreenContainer.visible = false;
        }
    }

    private setSpritesVisible(visible: boolean) {
        if (this.spritesVisible === visible) return;
        this.spritesVisible = visible;
        for (let i = 0; i < NUM_CORNERS; i++) {
            this.sprites[i]!.visible = visible;
        }
    }

    step(
        time: number,
        targetUuid: string | undefined,
        targetSize: { x: number, y: number },
        callsign?: string,
        playerPos?: { x: number, y: number },
        screenBounds?: { width: number, height: number, statusBarWidth: number },
        callsignColor = 0xc8ccd2,
    ) {
        if (targetUuid !== this.targetUuid) {
            this.targetUuid = targetUuid;
            this.targetTime = time;
        }

        const timeSinceStart = time - this.targetTime;
        const timeLeft = Math.max(0, TIME_TO_TARGET - timeSinceStart);
        const scale = 1 + timeLeft / 40;

        const padding = 2;
        const halfW = (targetSize.x / 2 + padding) * scale;
        const halfH = (targetSize.y / 2 + padding) * scale;

        this.sprites[0]!.position.set(-halfW, -halfH);
        this.sprites[1]!.position.set(halfW, -halfH);
        this.sprites[2]!.position.set(halfW, halfH);
        this.sprites[3]!.position.set(-halfW, halfH);

        if (callsign) {
            if (callsign !== this.lastCallsign) {
                this.lastCallsign = callsign;
                this.callsignText.text = callsign;
            }
            if (callsignColor !== this.lastCallsignColor) {
                this.lastCallsignColor = callsignColor;
                this.callsignText.style.fill = callsignColor;
            }
            this.callsignText.position.set(0, -halfH - 4);
            this.callsignText.visible = true;
        } else {
            this.callsignText.visible = false;
        }

        if (playerPos && screenBounds) {
            const targetPos = this.container.position;
            const playWidth = Math.max(200, screenBounds.width - screenBounds.statusBarWidth);
            const marginX = 44;
            const marginY = 40;
            const viewHalfW = Math.max(80, playWidth / 2 - marginX);
            const viewHalfH = Math.max(80, screenBounds.height / 2 - marginY);
            const dx = targetPos.x - playerPos.x;
            const dy = targetPos.y - playerPos.y;
            const isOffScreen = Math.abs(dx) > viewHalfW || Math.abs(dy) > viewHalfH;

            if (isOffScreen && (dx !== 0 || dy !== 0)) {
                const distance = Math.hypot(dx, dy);
                this.setSpritesVisible(false);
                this.callsignText.visible = false;
                this.offscreenContainer.visible = true;

                const scaleX = viewHalfW / Math.max(1, Math.abs(dx));
                const scaleY = viewHalfH / Math.max(1, Math.abs(dy));
                const clampScale = Math.min(scaleX, scaleY);
                const clampX = dx * clampScale;
                let clampY = dy * clampScale;
                // Separate planet and ship pointers slightly if both sit on the same edge
                if (this.id === 'planetCorners') {
                    clampY += clampY > 0 ? -14 : 14;
                }
                this.offscreenContainer.position.set(clampX - dx, clampY - dy);

                const angle = Math.atan2(dy, dx);
                const color = this.id === 'planetCorners'
                    ? 0xd4d4d8
                    : (STYLE_COLORS[this.currentStyle] ?? 0xe8df7a);
                this.chevron.rotation = angle;
                if (color !== this.lastOffscreenColor) {
                    this.lastOffscreenColor = color;
                    this.chevron.tint = color;
                    this.offscreenText.style.fill = color;
                }
                const cos = Math.cos(angle);
                const sin = Math.sin(angle);
                this.offscreenText.position.set(-cos * 28, -sin * 18);
                const quantized = Math.round(distance / 10) * 10;
                const distLabel = quantized >= 1000
                    ? `${(quantized / 1000).toFixed(1)}k u`
                    : `${quantized} u`;
                if (distLabel !== this.lastOffscreenText) {
                    this.lastOffscreenText = distLabel;
                    this.offscreenText.text = distLabel;
                }
            } else {
                this.setSpritesVisible(true);
                this.offscreenContainer.visible = false;
            }
        } else {
            this.setSpritesVisible(true);
            this.offscreenContainer.visible = false;
        }
    }
}

const TargetCornersResource = new Resource<TargetCorners>('TargetCornersResource');

const TargetEntityQuery = new Query([
    Optional(DisabledComponent),
    Optional(GovtComponent),
    Optional(TargetComponent),
    Optional(PlayerStateComponent),
    Optional(HiredEscortComponent),
    Optional(ConquestBotComponent),
    Optional(AsteroidComponent),
    Optional(OreComponent),
    Optional(ArenaProtectionComponent),
] as const);

const cachedTargetScreenBounds = { width: 1280, height: 720, statusBarWidth: 0 };

const DrawTargetCornersSystem = new System({
    name: "DrawTargetCornersSystem",
    args: [
        TargetComponent,
        TimeResource,
        TargetCornersResource,
        Entities,
        PlayerShipSelector,
        UUID,
        RunQuery,
        MovementStateComponent,
        Optional(StatusBarResource),
        Optional(GovernmentRelationResource),
        Optional(GovtComponent),
        Optional(PlayerStateComponent),
        Optional(ScreenSize),
    ] as const,
    step({ target }, time, targetCorners, entities, _playerShip, playerUuid, runQuery, playerMovement, statusBar, govts, playerGovt, playerState, screenSize) {
        if (!target) {
            targetCorners.visible = false;
            targetCorners.targetUuid = undefined;
            return;
        }

        const targetEntity = entities.get(target);
        const targetGraphic = targetEntity?.components.get(AnimationGraphicComponent);
        if (!targetGraphic) {
            targetCorners.visible = false;
            targetCorners.targetUuid = undefined;
            return;
        }

        let callsign: string | undefined;
        let callsignColor = 0xc8ccd2;
        const targetComponents = runQuery(TargetEntityQuery, target)[0];
        if (targetComponents) {
            const [disabled, targetGovt, targetLock, targetPlayer, targetEscort, conquestBot, asteroid, ore, targetProtection] = targetComponents;
            const inFfa = isFfaMode(playerState);
            const inConquest = isConquestMode(playerState);
            const isWingmate = !inFfa && areWingmates(playerState, targetPlayer);
            if (ore) {
                targetCorners.setStyle("neutral");
                callsign = `${ore.commodity} (${ore.tons}t)`;
            } else if (asteroid) {
                targetCorners.setStyle("neutral");
                callsign = undefined;
            } else {
                let conquestTag: string | undefined;
                let sameConquestFaction = false;
                if (targetPlayer && inConquest) {
                    const myFaction = playerConquestFaction(playerState);
                    const targetFaction = playerConquestFaction(targetPlayer);
                    conquestTag = targetFaction === 129 ? 'AUR' : 'FED';
                    sameConquestFaction = myFaction === targetFaction;
                }

                if (disabled) {
                    targetCorners.setStyle("disabled");
                } else if (isWingmate) {
                    targetCorners.setStyle("friendly");
                } else if (targetLock?.target === playerUuid) {
                    targetCorners.setStyle("hostile");
                } else if (targetEscort && targetEscort.ownerUuid === playerUuid) {
                    targetCorners.setStyle("escort");
                } else if (targetPlayer) {
                    if (inConquest) {
                        targetCorners.setStyle(sameConquestFaction ? "friendly" : "hostile");
                    } else {
                        targetCorners.setStyle("player");
                    }
                } else if (conquestBot && inFfa) {
                    const dx = targetGraphic.container.position.x - playerMovement.position.x;
                    const dy = targetGraphic.container.position.y - playerMovement.position.y;
                    targetCorners.setStyle(Math.hypot(dx, dy) <= 1100 ? "hostile" : "neutral");
                } else if (conquestBot && inConquest) {
                    const myFaction = playerConquestFaction(playerState);
                    targetCorners.setStyle(
                        conquestBot.factionGovt === myFaction ? "friendly" : "hostile",
                    );
                } else if (inFfa) {
                    targetCorners.setStyle("neutral");
                } else if (targetGovt && playerGovt && govts) {
                    const targetGovtData = govts.getCached(targetGovt.id);
                    const playerGovtData = govts.getCached(playerGovt.id);
                    if (targetGovtData && playerGovtData) {
                        const rel = relation(playerGovtData, targetGovtData);
                        if (rel === 'enemy') {
                            targetCorners.setStyle("hostile");
                        } else if (rel === 'ally') {
                            targetCorners.setStyle("friendly");
                        } else {
                            targetCorners.setStyle("neutral");
                        }
                    } else {
                        targetCorners.setStyle("neutral");
                    }
                } else {
                    targetCorners.setStyle("neutral");
                }

                const resolvedCallsign = resolveSpaceTargetCallsign({
                    targetPlayer,
                    conquestBot,
                    isWingmate,
                    inFfa,
                    isConquest: inConquest,
                    sameConquestFaction,
                    conquestTag,
                    spawnProtected: targetProtection?.spawnProtected,
                });
                callsign = resolvedCallsign.text;
                callsignColor = resolvedCallsign.fill;
            }
        } else {
            targetCorners.setStyle("neutral");
        }

        cachedTargetScreenBounds.width = screenSize?.x ?? (typeof window !== 'undefined' ? window.innerWidth : 1280);
        cachedTargetScreenBounds.height = screenSize?.y ?? (typeof window !== 'undefined' ? window.innerHeight : 720);
        cachedTargetScreenBounds.statusBarWidth = statusBar?.width ?? 0;

        targetCorners.setPosition(targetGraphic.container.position);
        targetCorners.step(
            time.time,
            target,
            targetGraphic.size,
            callsign,
            playerMovement?.position,
            cachedTargetScreenBounds,
            callsignColor,
        );
        targetCorners.visible = true;
    },
    after: [ObjectDrawSystem],
});

export const TargetCornersPlugin: Plugin = {
    name: 'TargetCornersPlugin',
    build(world) {
        const gameData = world.resources.get(GameDataResource);
        if (!gameData) {
            throw new Error('Expected world to have gameData');
        }

        const space = world.resources.get(Space);
        if (!space) {
            throw new Error('Expected world to have Space resource');
        }

        const targetCorners = new TargetCorners(gameData as GameData);
        targetCorners.attachTo(space);
        world.resources.set(TargetCornersResource, targetCorners);
        world.addSystem(DrawTargetCornersSystem);
    },
    remove(world) {
        world.removeSystem(DrawTargetCornersSystem);
        const targetCorners = world.resources.get(TargetCornersResource);
        if (targetCorners) {
            targetCorners.dispose();
        }
        world.resources.delete(TargetCornersResource);
    }
}

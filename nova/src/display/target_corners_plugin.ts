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
import { ArmorComponent, ShieldComponent } from "../nova_plugin/health_plugin";
import { ArenaProtectionComponent } from "../nova_plugin/arena_protection_component";
import { ScreenSize } from "./screen_size_plugin";
import { AnimationGraphicComponent, ObjectDrawSystem } from "./animation_graphic_plugin";
import { StatusBarResource } from "./status_bar";
import { Space } from "./space_resource";
import { createGraphicHandle, ManagedGraphic } from './managed_graphic';

const NUM_CORNERS = 4;
const TIME_TO_TARGET = 100; // milliseconds

const STYLE_COLORS: Readonly<Record<string, number>> = {
    hostile: 0xff2828,
    neutral: 0xffea00,
    friendly: 0x28ff28,
    disabled: 0x888888,
    player: 0x00f0ff,
    escort: 0x38ff75,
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
        // Top horizontal arm (14px long, 2px thick)
        ctx.fillRect(0, 0, 14, 2);
        // Left vertical arm (14px long, 2px thick)
        ctx.fillRect(0, 0, 2, 14);
    }
    return PIXI.Texture.from(canvas);
}

export interface TargetHealthInfo {
    readonly shieldPercent?: number;
    readonly armorPercent?: number;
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
    private lastOffscreenText = '';
    private lastOffscreenColor = -1;
    private lastHealthKey = '';
    private spritesVisible = true;
    private callsignText = new PIXI.Text({
        text: '',
        style: {
            fontFamily: 'Geneva, Monaco, Chicago, Arial, sans-serif',
            fontSize: 10,
            fill: 0x00f0ff,
            align: 'center',
            dropShadow: {
                alpha: 0.75,
                blur: 2,
                color: 0x000000,
                distance: 1,
            },
        },
    });
    private readonly healthBar = new PIXI.Graphics();
    private readonly offscreenContainer = new PIXI.Container();
    private readonly chevron = new PIXI.Graphics();
    private readonly offscreenText = new PIXI.Text({
        text: '',
        style: {
            fontFamily: 'Geneva, Monaco, Chicago, Arial, sans-serif',
            fontSize: 10,
            fontWeight: 'bold',
            fill: 0x00f0ff,
            align: 'center',
            dropShadow: {
                alpha: 0.85,
                blur: 2,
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
            sprite.rotation = cornerRotations[i];
            this.container.addChild(sprite);
            this.sprites.push(sprite);
        }

        this.callsignText.anchor.set(0.5, 1);
        this.callsignText.visible = false;
        this.container.addChild(this.callsignText);

        this.healthBar.visible = false;
        this.container.addChild(this.healthBar);

        // Draw off-screen chevron once pointing along +X; rotate and tint per frame.
        const wingAngle = Math.PI * 0.75;
        this.chevron
            .poly([
                12, 0,
                Math.cos(wingAngle) * 9, Math.sin(wingAngle) * 9,
                -2, 0,
                Math.cos(-wingAngle) * 9, Math.sin(-wingAngle) * 9,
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
        registerFallback('neutral', isPlanet ? 0x00c8ff : 0xffea00);
        registerFallback('hostile', 0xff2828);
        registerFallback('friendly', 0x28ff28);
        registerFallback('disabled', 0x888888);
        registerFallback('player', 0x00f0ff);
        registerFallback('escort', 0x38ff75);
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
                this.sprites[i].texture = texture;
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
            this.healthBar.visible = false;
        }
    }

    private setSpritesVisible(visible: boolean) {
        if (this.spritesVisible === visible) return;
        this.spritesVisible = visible;
        for (let i = 0; i < NUM_CORNERS; i++) {
            this.sprites[i].visible = visible;
        }
    }

    private updateHealthBars(
        halfW: number,
        halfH: number,
        health: TargetHealthInfo | undefined,
    ) {
        if (!health || (health.shieldPercent === undefined && health.armorPercent === undefined)) {
            this.healthBar.visible = false;
            return;
        }
        const barW = Math.max(30, Math.min(72, Math.round(halfW * 1.5)));
        const shieldPct = health.shieldPercent !== undefined
            ? Math.max(0, Math.min(1, health.shieldPercent))
            : -1;
        const armorPct = health.armorPercent !== undefined
            ? Math.max(0, Math.min(1, health.armorPercent))
            : -1;
        const key = `${barW}:${Math.round(shieldPct * 100)}:${Math.round(armorPct * 100)}`;
        this.healthBar.position.set(0, halfH + 7);
        this.healthBar.visible = true;
        if (key === this.lastHealthKey) {
            return;
        }
        this.lastHealthKey = key;
        const g = this.healthBar;
        g.clear();
        const x0 = -barW / 2;
        const barH = 3;
        let y = 0;
        if (shieldPct >= 0) {
            g.rect(x0 - 1, y - 1, barW + 2, barH + 2)
                .fill({ color: 0x050a12, alpha: 0.75 });
            if (shieldPct > 0) {
                g.rect(x0, y, barW * shieldPct, barH)
                    .fill({ color: 0x33c8ff, alpha: 0.95 });
            }
            y += barH + 2;
        }
        if (armorPct >= 0) {
            g.rect(x0 - 1, y - 1, barW + 2, barH + 2)
                .fill({ color: 0x050a12, alpha: 0.75 });
            if (armorPct > 0) {
                const armorColor = armorPct > 0.5
                    ? 0x44ee66
                    : armorPct > 0.25
                        ? 0xffbb22
                        : 0xff3333;
                g.rect(x0, y, barW * armorPct, barH)
                    .fill({ color: armorColor, alpha: 0.95 });
            }
        }
    }

    step(
        time: number,
        targetUuid: string | undefined,
        targetSize: { x: number, y: number },
        callsign?: string,
        playerPos?: { x: number, y: number },
        screenBounds?: { width: number, height: number, statusBarWidth: number },
        health?: TargetHealthInfo,
    ) {
        if (targetUuid !== this.targetUuid) {
            this.targetUuid = targetUuid;
            this.targetTime = time;
            this.lastHealthKey = '';
        }

        const timeSinceStart = time - this.targetTime;
        const timeLeft = Math.max(0, TIME_TO_TARGET - timeSinceStart);
        const scale = 1 + timeLeft / 40;

        const padding = 2;
        const halfW = (targetSize.x / 2 + padding) * scale;
        const halfH = (targetSize.y / 2 + padding) * scale;

        this.sprites[0].position.set(-halfW, -halfH);
        this.sprites[1].position.set(halfW, -halfH);
        this.sprites[2].position.set(halfW, halfH);
        this.sprites[3].position.set(-halfW, halfH);

        if (callsign) {
            if (callsign !== this.lastCallsign) {
                this.lastCallsign = callsign;
                this.callsignText.text = callsign;
            }
            this.callsignText.position.set(0, -halfH - 4);
            this.callsignText.visible = true;
        } else {
            this.callsignText.visible = false;
        }

        // Check for off-screen position relative to player camera
        if (playerPos && screenBounds) {
            const targetPos = this.container.position;
            const playWidth = Math.max(200, screenBounds.width - screenBounds.statusBarWidth);
            // Keep indicators clear of the right status bar and screen edges
            const marginX = 48;
            const marginY = 44;
            const viewHalfW = Math.max(80, playWidth / 2 - marginX);
            const viewHalfH = Math.max(80, screenBounds.height / 2 - marginY);
            const dx = targetPos.x - playerPos.x;
            const dy = targetPos.y - playerPos.y;
            const isOffScreen = Math.abs(dx) > viewHalfW || Math.abs(dy) > viewHalfH;

            if (isOffScreen && (dx !== 0 || dy !== 0)) {
                const distance = Math.hypot(dx, dy);
                this.setSpritesVisible(false);
                this.callsignText.visible = false;
                this.healthBar.visible = false;
                this.offscreenContainer.visible = true;

                const scaleX = viewHalfW / Math.max(1, Math.abs(dx));
                const scaleY = viewHalfH / Math.max(1, Math.abs(dy));
                const clampScale = Math.min(scaleX, scaleY);
                let clampX = dx * clampScale;
                let clampY = dy * clampScale;
                // Avoid overlapping the top-left PILOTS / WING button (approx 160x44)
                const screenX = playWidth / 2 + clampX;
                const screenY = screenBounds.height / 2 + clampY;
                if (screenX < 180 && screenY < 56) {
                    clampY += (56 - screenY);
                }
                // Separate planet and ship pointers slightly if both sit on the same edge
                if (this.id === 'planetCorners') {
                    clampY += clampY > 0 ? -14 : 14;
                }
                this.offscreenContainer.position.set(clampX - dx, clampY - dy);

                const angle = Math.atan2(dy, dx);
                const color = this.id === 'planetCorners'
                    ? 0x00c8ff
                    : (STYLE_COLORS[this.currentStyle] ?? 0xffea00);
                this.chevron.rotation = angle;
                if (color !== this.lastOffscreenColor) {
                    this.lastOffscreenColor = color;
                    this.chevron.tint = color;
                    this.offscreenText.style.fill = color;
                }
                const cos = Math.cos(angle);
                const sin = Math.sin(angle);
                // Place label clearly inward from the chevron tip so arrow never overlaps digits.
                this.offscreenText.position.set(-cos * 30, -sin * 20);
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
                this.updateHealthBars(halfW, halfH, health);
            }
        } else {
            this.setSpritesVisible(true);
            this.offscreenContainer.visible = false;
            this.updateHealthBars(halfW, halfH, health);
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
    Optional(ShieldComponent),
    Optional(ArmorComponent),
    Optional(ArenaProtectionComponent),
] as const);

const cachedTargetScreenBounds = { width: 1280, height: 720, statusBarWidth: 0 };
const cachedTargetHealth: { shieldPercent?: number; armorPercent?: number } = {};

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
        let showHealth = false;
        const targetComponents = runQuery(TargetEntityQuery, target)[0];
        if (targetComponents) {
            const [disabled, targetGovt, targetLock, targetPlayer, targetEscort, conquestBot, asteroid, ore, shield, armor, targetProtection] = targetComponents;
            const inFfa = isFfaMode(playerState);
            const isWingmate = !inFfa && areWingmates(playerState, targetPlayer);
            if (ore) {
                targetCorners.setStyle("neutral");
                callsign = `${ore.commodity} (${ore.tons}t)`;
            } else if (asteroid) {
                targetCorners.setStyle("neutral");
                callsign = undefined;
                if (armor && armor.max > 0 && armor.current < armor.max) {
                    cachedTargetHealth.shieldPercent = undefined;
                    cachedTargetHealth.armorPercent = armor.percent;
                    showHealth = true;
                }
            } else {
                if (shield || armor) {
                    cachedTargetHealth.shieldPercent = shield && shield.max > 0 ? shield.percent : undefined;
                    cachedTargetHealth.armorPercent = armor && armor.max > 0 ? armor.percent : undefined;
                    showHealth = true;
                }
                if (conquestBot) {
                    const aiTag = conquestBot.aiModel === 'unified'
                        ? ' · RL-UNI'
                        : conquestBot.aiModel === 'v4'
                            ? ' · RL-v4'
                            : conquestBot.aiModel === 'v3'
                                ? ' · RL-v3'
                                : '';
                    if (inFfa) {
                        const ffaTag = (conquestBot.personality ?? 'raider').toUpperCase();
                        callsign = `${conquestBot.callsign} [T${conquestBot.tier + 1} ${ffaTag}${aiTag}]`;
                    } else {
                        const roleTag = conquestBot.garrison
                            ? 'FLEET'
                            : conquestBot.mode === 'gather'
                                ? 'MINER'
                                : conquestBot.squadId
                                    ? 'SQUAD'
                                    : 'RAIDER';
                        callsign = `${conquestBot.callsign} [T${conquestBot.tier + 1} ${roleTag}${aiTag}]`;
                    }
                }
                if (disabled) {
                    targetCorners.setStyle("disabled");
                } else if (isWingmate) {
                    targetCorners.setStyle("friendly");
                    callsign = targetPlayer?.pilotName
                        ? `WING CMDR ${targetPlayer.pilotName}`
                        : `WINGMATE`;
                } else if (targetLock?.target === playerUuid) {
                    targetCorners.setStyle("hostile");
                    if (targetPlayer?.pilotName) {
                        callsign = inFfa
                            ? `HOSTILE CMDR ${targetPlayer.pilotName} [FFA]`
                            : `HOSTILE CMDR ${targetPlayer.pilotName}`;
                    }
                } else if (targetEscort && targetEscort.ownerUuid === playerUuid) {
                    targetCorners.setStyle("escort");
                    callsign = `ESCORT`;
                } else if (targetPlayer) {
                    if (inFfa) {
                        const pilotLabel = targetPlayer.pilotName || 'PILOT';
                        targetCorners.setStyle("player");
                        callsign = `CMDR ${pilotLabel} [FFA]`;
                    } else if (isConquestMode(playerState)) {
                        const myFaction = playerConquestFaction(playerState);
                        const targetFaction = playerConquestFaction(targetPlayer);
                        const tag = targetFaction === 129 ? 'AUR' : 'FED';
                        const sameFaction = myFaction === targetFaction;
                        targetCorners.setStyle(sameFaction ? "friendly" : "hostile");
                        const pilotLabel = targetPlayer.pilotName || 'PILOT';
                        callsign = sameFaction
                            ? `[${tag}] CMDR ${pilotLabel}`
                            : `HOSTILE [${tag}] ${pilotLabel}`;
                    } else {
                        targetCorners.setStyle("player");
                        callsign = targetPlayer.pilotName ? `CMDR ${targetPlayer.pilotName}` : `TRANSPONDER: ONLINE`;
                    }
                } else if (conquestBot && inFfa) {
                    const dx = targetGraphic.container.position.x - playerMovement.position.x;
                    const dy = targetGraphic.container.position.y - playerMovement.position.y;
                    targetCorners.setStyle(Math.hypot(dx, dy) <= 1100 ? "hostile" : "neutral");
                } else if (conquestBot && isConquestMode(playerState)) {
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
                if (targetProtection?.spawnProtected && callsign) {
                    callsign = `${callsign} [PROTECTED]`;
                }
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
            showHealth ? cachedTargetHealth : undefined,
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

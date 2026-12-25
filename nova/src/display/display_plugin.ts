import { Optional } from "nova_ecs/optional";
import { Plugin } from "nova_ecs/plugin";
import { MovementPhysicsComponent, MovementStateComponent } from "nova_ecs/plugins/movement_plugin";
import { TimeResource } from "nova_ecs/plugins/time_plugin";
import { System } from "nova_ecs/system";
import * as PIXI from "pixi.js";
import { PlayerShipSelector } from "../nova_plugin/player_ship_plugin";
import { TargetComponent } from "../nova_plugin/target_component";
import { OwnerComponent, VulnerableToPD } from "../nova_plugin/fire_weapon_plugin";
import { ProjectileComponent, ProjectileDataComponent } from "../nova_plugin/projectile_data";
import { AppliedDamageEvent, HitFeedbackEvent } from "../nova_plugin/damage_events";
import { GameDataResource } from "../nova_plugin/game_data_resource";
import { SystemIdResource } from "../nova_plugin/system_id_resource";
import { UUID } from "nova_ecs/arg_types";
import { Query } from "nova_ecs/query";
import { Resource } from "nova_ecs/resource";
import { isInboundMissile } from "./sound_plugin";
import {
    PlayerDeathComponent,
    shouldShowDeathOverlay,
} from "../nova_plugin/death_plugin";
import { JumpStateComponent } from "../nova_plugin/jump_plugin";
import { LandingStateComponent } from "../nova_plugin/planet_plugin";
import {
    AnimationGraphicComponent,
    AnimationGraphicPlugin,
} from "./animation_graphic_plugin";
import { BeamDisplayPlugin } from "./beam_display_plugin";
import { ExplosionPlugin } from "./explosion_plugin";
import { FullscreenPlugin } from "./fullscreen_plugin";
import { CloakEffectPlugin } from "./cloak_effect_plugin";
import { CombatFxPlugin } from "./combat_fx_plugin";
import { JumpEffectPlugin } from "./jump_effect_plugin";
import { LandingEffectPlugin } from "./landing_effect_plugin";
import { ParticlesPlugin } from "./particles_plugin";
import { PilotDialogsPlugin } from "./pilot_dialogs_plugin";
import { PlanetCornersPlugin } from "./planet_corners_plugin";
import { ScreenSize, ScreenSizePlugin } from "./screen_size_plugin";
import { ShipAnimationPlugin } from "./ship_animation_plugin";
import { SoundPlugin } from "./sound_plugin";
import { EscortVoicePlugin } from "./escort_voice_plugin";
import { SpaceportPlugin } from "./spaceport_plugin";
import { Space } from "./space_resource";
import { Stage } from "./stage_resource";
import { STAGE_Z } from "./stage_layers";
import { CLASSIC_HUD_HEX, CLASSIC_HUD_MONO_FONT } from "./classic_hud_theme";
import { starfield } from "./starfield_plugin";
import { StarmapPlugin } from "./starmap_plugin";
import { StatusBarResource, StatusBarPlugin } from "./status_bar";
import { TargetCornersPlugin } from "./target_corners_plugin";
import { ChatFeedPlugin } from "./chat_feed_plugin";
import { RadialMenuPlugin } from "./radial_menu_plugin";
import { SmallMapPlugin } from "./small_map_plugin";
import { FlightCursorPlugin } from "./flight_cursor_plugin";
import { StellarPresentationPlugin } from "./stellar_presentation_plugin";
import { WingHudPlugin } from "./wing_hud_plugin";
import { FlightGuidePlugin } from "./flight_guide_plugin";
import { ConquestHudPlugin } from "./conquest_hud";
import { ArenaProtectionDisplayPlugin } from "./arena_protection_display_plugin";
import { MegaSystemDisplayPlugin } from "./mega_system_display_plugin";
import { SolarHeatDisplayPlugin } from "./solar_heat_display_plugin";
import { OreDisplayPlugin } from "./ore_display_plugin";
import { PlanetaryHarvestDisplayPlugin } from "./planetary_harvest_display_plugin";

interface CameraJuiceState {
    lookX: number;
    lookY: number;
    shakeIntensity: number;
    shakeSeed: number;
    initialized: boolean;
}

const CameraJuiceResource = new Resource<CameraJuiceState>('CameraJuiceState');

interface DisplayOverlayCache {
    deathOverlay?: PIXI.Container;
    jumpFlash?: PIXI.Graphics;
    jumpFlashW: number;
    jumpFlashH: number;
    hostileLock?: PIXI.Container;
    hostileLockCorners?: PIXI.Graphics;
    hostileLockArrow?: PIXI.Graphics;
    hostileLockW: number;
    hostileLockH: number;
    telemetryContainer?: PIXI.Container;
    telemetrySystemText?: PIXI.Text;
    telemetrySpeedText?: PIXI.Text;
    telemetrySpeedBar?: PIXI.Graphics;
    lastTelemetryAt: number;
    lastSystemLabel: string;
    lastSpeedLabel: string;
    lastSpeedRatio: number;
}

const DisplayOverlayCacheResource = new Resource<DisplayOverlayCache>('DisplayOverlayCache');

const MAX_CAMERA_LOOKAHEAD = 88;
const CAMERA_LOOKAHEAD_FACTOR = 0.14;
const CAMERA_DAMP_RATE = 5.5;
const MAX_CAMERA_SHAKE = 7;

const PlayerCameraShakeSystem = new System({
    name: 'PlayerCameraShakeSystem',
    events: [AppliedDamageEvent, HitFeedbackEvent],
    args: [
        PlayerShipSelector,
        CameraJuiceResource,
        Optional(AppliedDamageEvent),
        Optional(HitFeedbackEvent),
    ] as const,
    step(_player, camera, applied, hitFeedback) {
        let impulse = 0;
        if (applied && (applied.shield > 0 || applied.armor > 0)) {
            impulse = 1.4 + applied.armor * 0.14 + applied.shield * 0.05;
        } else if (hitFeedback) {
            impulse = hitFeedback.kind === 'blast'
                ? 4.2
                : hitFeedback.kind === 'beam'
                    ? 1.2
                    : 2.2;
        }
        if (impulse <= 0) {
            return;
        }
        camera.shakeIntensity = Math.min(
            MAX_CAMERA_SHAKE,
            Math.max(camera.shakeIntensity, Math.min(MAX_CAMERA_SHAKE, impulse)),
        );
    },
});

const CenterShipSystem = new System({
    name: 'CenterShipPlugin',
    args: [
        Space,
        MovementStateComponent,
        Optional(StatusBarResource),
        PlayerShipSelector,
        TimeResource,
        CameraJuiceResource,
        Optional(ScreenSize),
        Optional(JumpStateComponent),
        Optional(LandingStateComponent),
    ] as const,
    step(space, movementState, statusBar, _player, time, camera, screenSize, jump, landing) {
        const dt = Math.min(0.1, Math.max(0, time.delta_s));
        // Disable look-ahead during hyperspace departure/arrival and landing descent so view stays centered.
        const isJumping = Boolean(jump && (jump.phase === 'departing' || jump.phase === 'arriving'));
        const isLanding = landing?.phase === 'descending';
        let targetLookX = 0;
        let targetLookY = 0;
        if (!isJumping && !isLanding) {
            const rawX = movementState.velocity.x * CAMERA_LOOKAHEAD_FACTOR;
            const rawY = movementState.velocity.y * CAMERA_LOOKAHEAD_FACTOR;
            const magSq = rawX * rawX + rawY * rawY;
            if (magSq > MAX_CAMERA_LOOKAHEAD * MAX_CAMERA_LOOKAHEAD) {
                const scale = MAX_CAMERA_LOOKAHEAD / Math.sqrt(magSq);
                targetLookX = rawX * scale;
                targetLookY = rawY * scale;
            } else {
                targetLookX = rawX;
                targetLookY = rawY;
            }
        }
        if (!camera.initialized) {
            camera.lookX = targetLookX;
            camera.lookY = targetLookY;
            camera.initialized = true;
        } else {
            const blend = 1 - Math.exp(-dt * CAMERA_DAMP_RATE);
            camera.lookX += (targetLookX - camera.lookX) * blend;
            camera.lookY += (targetLookY - camera.lookY) * blend;
        }

        let shakeX = 0;
        let shakeY = 0;
        if (camera.shakeIntensity > 0.08) {
            camera.shakeSeed += dt * 90;
            shakeX = Math.sin(camera.shakeSeed * 1.73) * camera.shakeIntensity;
            shakeY = Math.cos(camera.shakeSeed * 2.41) * camera.shakeIntensity;
            camera.shakeIntensity *= Math.exp(-dt * 14);
            if (camera.shakeIntensity <= 0.08) {
                camera.shakeIntensity = 0;
            }
        }

        const viewW = screenSize?.x ?? (typeof window !== 'undefined' ? window.innerWidth : 1280);
        const viewH = screenSize?.y ?? (typeof window !== 'undefined' ? window.innerHeight : 720);
        space.position.x = -movementState.position.x - camera.lookX + shakeX
            + (viewW - (statusBar?.width ?? 0)) / 2;
        space.position.y = -movementState.position.y - camera.lookY + shakeY
            + viewH / 2;
    }
});

const DeathOverlaySystem = new System({
    name: 'DeathOverlaySystem',
    args: [PlayerShipSelector, Optional(PlayerDeathComponent), Stage,
        TimeResource, Optional(AnimationGraphicComponent),
        DisplayOverlayCacheResource, Optional(ScreenSize)] as const,
    step(_playerShip, death, stage, time, shipGraphic, cache, screenSize) {
        if (shipGraphic) {
            // Keep the controllable entity for respawn and replication, but
            // hide its intact sprite while the final explosion is visible.
            shipGraphic.container.visible = !death;
        }
        const existing = cache.deathOverlay;
        const messageVisible = shouldShowDeathOverlay(death, time.time);
        if (messageVisible && !existing) {
            const viewW = screenSize?.x ?? (typeof window !== 'undefined' ? window.innerWidth : 1280);
            const viewH = screenSize?.y ?? (typeof window !== 'undefined' ? window.innerHeight : 720);
            const overlay = new PIXI.Container();
            overlay.label = 'PlayerDeathOverlay';
            overlay.zIndex = STAGE_Z.DEATH_AND_FLASH;
            const background = new PIXI.Graphics();
            background.rect(0, 0, viewW, viewH).fill({ color: 0x000000, alpha: 0.65 });
            const text = new PIXI.Text({
                text: death?.message ?? 'You are destroyed',
                style: {
                    fontFamily: 'Geneva',
                    fontSize: 22,
                    fill: 0xffffff,
                    align: 'center',
                    wordWrap: true,
                    wordWrapWidth: Math.min(560, viewW - 80),
                },
            });
            text.anchor.set(0.5);
            text.position.set(viewW / 2, viewH / 2);
            overlay.addChild(background, text);
            stage.addChild(overlay);
            cache.deathOverlay = overlay;
        } else if (!messageVisible && existing) {
            existing.destroy({ children: true });
            cache.deathOverlay = undefined;
        }
    },
});

const JumpTransitionOverlaySystem = new System({
    name: 'JumpTransitionOverlaySystem',
    args: [PlayerShipSelector, Optional(JumpStateComponent), Stage,
        TimeResource, DisplayOverlayCacheResource, Optional(ScreenSize)] as const,
    step(_playerShip, jump, stage, time, cache, screenSize) {
        if (!jump || jump.phase === 'braking'
            || jump.phase === 'spooling') {
            if (cache.jumpFlash) {
                cache.jumpFlash.visible = false;
            }
            return;
        }
        const duration = Math.max(1, jump.transitionAt - jump.phaseStartedAt);
        const progress = Math.min(
            1,
            Math.max(0, (time.time - jump.phaseStartedAt) / duration),
        );
        const alpha = jump.phase === 'departing'
            ? 0.15 + progress * 0.85
            : 1 - progress;
        const viewW = screenSize?.x ?? (typeof window !== 'undefined' ? window.innerWidth : 1280);
        const viewH = screenSize?.y ?? (typeof window !== 'undefined' ? window.innerHeight : 720);
        let flash = cache.jumpFlash;
        if (!flash) {
            flash = new PIXI.Graphics();
            flash.label = 'PlayerJumpTransition';
            flash.zIndex = STAGE_Z.DEATH_AND_FLASH;
            stage.addChild(flash);
            cache.jumpFlash = flash;
        }
        if (cache.jumpFlashW !== viewW || cache.jumpFlashH !== viewH) {
            cache.jumpFlashW = viewW;
            cache.jumpFlashH = viewH;
            flash.clear();
            flash.rect(0, 0, viewW, viewH).fill({ color: 0xffffff, alpha: 1 });
        }
        flash.alpha = alpha;
        flash.visible = true;
    },
});

const IncomingMissileOverlayQuery = new Query([
    UUID,
    ProjectileComponent,
    ProjectileDataComponent,
    TargetComponent,
    OwnerComponent,
    MovementStateComponent,
    VulnerableToPD,
] as const);

const HOSTILE_LOCK_OVERLAY = 'HostileLockWarning';

function drawHostileLockCorners(
    graphics: PIXI.Graphics,
    width: number,
    height: number,
) {
    const inset = 12;
    const arm = Math.min(56, Math.max(28, Math.min(width, height) * 0.08));
    graphics.clear();
    graphics.moveTo(inset, inset + arm);
    graphics.lineTo(inset, inset);
    graphics.lineTo(inset + arm, inset);
    graphics.moveTo(width - inset - arm, inset);
    graphics.lineTo(width - inset, inset);
    graphics.lineTo(width - inset, inset + arm);
    graphics.moveTo(width - inset, height - inset - arm);
    graphics.lineTo(width - inset, height - inset);
    graphics.lineTo(width - inset - arm, height - inset);
    graphics.moveTo(inset + arm, height - inset);
    graphics.lineTo(inset, height - inset);
    graphics.lineTo(inset, height - inset - arm);
    graphics.stroke({ width: 4, color: 0xff2020, alpha: 1 });
}

const reusableMissileCheck = {
    target: undefined as string | undefined,
    owner: '',
    guidance: '' as string,
    vulnerableToPointDefense: true,
    position: { x: 0, y: 0 },
    velocity: { x: 0, y: 0 },
};

const MissileWarningOverlaySystem = new System({
    name: 'MissileWarningOverlaySystem',
    args: [
        UUID,
        PlayerShipSelector,
        MovementStateComponent,
        Stage,
        TimeResource,
        Optional(PlayerDeathComponent),
        Optional(StatusBarResource),
        IncomingMissileOverlayQuery,
        DisplayOverlayCacheResource,
        Optional(ScreenSize),
    ] as const,
    step(playerUuid, _player, playerMovement, stage, time, death, statusBar, missiles, cache, screenSize) {
        let closestDistSq = Infinity;
        let closestDx = 0;
        let closestDy = 0;
        if (!death && missiles.length > 0) {
            for (let i = 0; i < missiles.length; i++) {
                const [, , data, target, owner, movement] = missiles[i];
                reusableMissileCheck.target = target.target;
                reusableMissileCheck.owner = owner.owner;
                reusableMissileCheck.guidance = data.guidance;
                reusableMissileCheck.position = movement.position;
                reusableMissileCheck.velocity = movement.velocity;
                if (isInboundMissile(reusableMissileCheck, playerUuid, playerMovement)) {
                    const dx = movement.position.x - playerMovement.position.x;
                    const dy = movement.position.y - playerMovement.position.y;
                    const dSq = dx * dx + dy * dy;
                    if (dSq < closestDistSq) {
                        closestDistSq = dSq;
                        closestDx = dx;
                        closestDy = dy;
                    }
                }
            }
        }
        if (closestDistSq === Infinity) {
            if (cache.hostileLock) {
                cache.hostileLock.visible = false;
            }
            return;
        }
        const viewW = screenSize?.x ?? (typeof window !== 'undefined' ? window.innerWidth : 1280);
        const viewH = screenSize?.y ?? (typeof window !== 'undefined' ? window.innerHeight : 720);
        const width = Math.max(1, viewW - (statusBar?.width ?? 0));
        const height = viewH;

        let overlay = cache.hostileLock;
        if (!overlay) {
            overlay = new PIXI.Container();
            overlay.label = HOSTILE_LOCK_OVERLAY;
            overlay.zIndex = STAGE_Z.HUD;
            const corners = new PIXI.Graphics();
            const arrow = new PIXI.Graphics();
            arrow.poly([16, 0, -8, 10, -4, 0, -8, -10]).fill({ color: 0xff2828, alpha: 0.95 });
            overlay.addChild(corners, arrow);
            stage.addChild(overlay);
            cache.hostileLock = overlay;
            cache.hostileLockCorners = corners;
            cache.hostileLockArrow = arrow;
        }
        if (cache.hostileLockW !== width || cache.hostileLockH !== height) {
            cache.hostileLockW = width;
            cache.hostileLockH = height;
            drawHostileLockCorners(cache.hostileLockCorners!, width, height);
        }
        const pulse = 0.4 + 0.45 * Math.abs(Math.sin(time.time / 160));
        overlay.alpha = pulse;
        overlay.visible = true;

        // Point directional threat chevron along screen edge toward closest inbound missile
        const arrow = cache.hostileLockArrow!;
        if (closestDx !== 0 || closestDy !== 0) {
            const angle = Math.atan2(closestDy, closestDx);
            const halfW = Math.max(60, width / 2 - 42);
            const halfH = Math.max(60, height / 2 - 42);
            const scale = Math.min(halfW / Math.max(1, Math.abs(closestDx)), halfH / Math.max(1, Math.abs(closestDy)));
            arrow.position.set(width / 2 + closestDx * scale, height / 2 + closestDy * scale);
            arrow.rotation = angle;
            arrow.visible = true;
        } else {
            arrow.visible = false;
        }
    },
});

const FlightTelemetrySystem = new System({
    name: 'FlightTelemetrySystem',
    args: [
        PlayerShipSelector,
        MovementStateComponent,
        Optional(MovementPhysicsComponent),
        Stage,
        TimeResource,
        DisplayOverlayCacheResource,
        Optional(ScreenSize),
        Optional(SystemIdResource),
        Optional(GameDataResource),
    ] as const,
    step(_player, movement, physics, stage, time, cache, screenSize, systemId, gameData) {
        const now = time.time;
        if (now - cache.lastTelemetryAt >= 0 && now - cache.lastTelemetryAt < 90) {
            return;
        }
        cache.lastTelemetryAt = now;

        const viewH = screenSize?.y ?? (typeof window !== 'undefined' ? window.innerHeight : 720);
        let panel = cache.telemetryContainer;
        if (!panel) {
            panel = new PIXI.Container();
            panel.label = 'FlightTelemetry';
            panel.zIndex = STAGE_Z.HUD;
            const bg = new PIXI.Graphics();
            bg.roundRect(0, 0, 148, 46, 3)
                .fill({ color: CLASSIC_HUD_HEX.bg, alpha: 0.88 })
                .stroke({ width: 1, color: CLASSIC_HUD_HEX.border, alpha: 0.9 });
            const sysText = new PIXI.Text({
                text: '',
                style: {
                    fontFamily: CLASSIC_HUD_MONO_FONT,
                    fontSize: 10,
                    fontWeight: 'bold',
                    fill: CLASSIC_HUD_HEX.accentGold,
                    letterSpacing: 0.8,
                },
            });
            sysText.position.set(8, 5);

            const speedText = new PIXI.Text({
                text: '',
                style: {
                    fontFamily: CLASSIC_HUD_MONO_FONT,
                    fontSize: 10,
                    fill: CLASSIC_HUD_HEX.textPrimary,
                },
            });
            speedText.position.set(8, 20);

            const speedBar = new PIXI.Graphics();
            speedBar.position.set(8, 36);

            panel.addChild(bg, sysText, speedText, speedBar);
            stage.addChild(panel);
            cache.telemetryContainer = panel;
            cache.telemetrySystemText = sysText;
            cache.telemetrySpeedText = speedText;
            cache.telemetrySpeedBar = speedBar;
        }
        // Sit neatly in the bottom-left above the `?` help button
        panel.position.set(14, Math.max(60, viewH - 104));

        const sysName = (systemId && gameData?.data.System.getCached(systemId)?.name)
            || systemId
            || '';
        const sysLabel = sysName.toUpperCase();
        if (sysLabel !== cache.lastSystemLabel) {
            cache.lastSystemLabel = sysLabel;
            cache.telemetrySystemText!.text = sysLabel;
        }

        const speed = Math.round(Math.hypot(movement.velocity.x, movement.velocity.y));
        const headingDeg = ((Math.round((movement.rotation.angle * 180) / Math.PI) % 360) + 360) % 360;
        const speedLabel = `SPD ${speed} u/s  HDG ${String(headingDeg).padStart(3, '0')}°`;
        if (speedLabel !== cache.lastSpeedLabel) {
            cache.lastSpeedLabel = speedLabel;
            cache.telemetrySpeedText!.text = speedLabel;
        }

        const maxV = physics?.maxVelocity && physics.maxVelocity > 0 ? physics.maxVelocity : 300;
        const ratio = Math.min(1, Math.round((speed / maxV) * 40) / 40);
        if (ratio !== cache.lastSpeedRatio) {
            cache.lastSpeedRatio = ratio;
            const bar = cache.telemetrySpeedBar!;
            bar.clear();
            bar.rect(0, 0, 132, 4).fill({ color: CLASSIC_HUD_HEX.barTrack, alpha: 0.9 });
            if (ratio > 0) {
                const barColor = ratio > 0.92 ? CLASSIC_HUD_HEX.barFillHigh : CLASSIC_HUD_HEX.barFill;
                bar.rect(0, 0, 132 * ratio, 4).fill({ color: barColor, alpha: 0.95 });
            }
        }
    },
});

const starfieldPlugin = starfield();

export const Display: Plugin = {
    name: 'Display',
    async build(world) {
        const stage = new PIXI.Container();
        stage.label = 'Stage';
        stage.sortableChildren = true;
        const space = new PIXI.Container();
        space.label = 'Space';
        space.zIndex = STAGE_Z.SPACE;
        space.sortableChildren = true;
        stage.addChild(space);
        world.resources.set(Stage, stage);
        world.resources.set(Space, space);
        world.resources.set(CameraJuiceResource, {
            lookX: 0,
            lookY: 0,
            shakeIntensity: 0,
            shakeSeed: 0,
            initialized: false,
        });
        world.resources.set(DisplayOverlayCacheResource, {
            jumpFlashW: 0,
            jumpFlashH: 0,
            hostileLockW: 0,
            hostileLockH: 0,
            lastTelemetryAt: -Infinity,
            lastSystemLabel: '',
            lastSpeedLabel: '',
            lastSpeedRatio: -1,
        });
        await world.addPlugin(ScreenSizePlugin);
        await world.addPlugin(starfieldPlugin);
        await world.addPlugin(StatusBarPlugin);
        await world.addPlugin(AnimationGraphicPlugin);
        await world.addPlugin(JumpEffectPlugin);
        await world.addPlugin(CloakEffectPlugin);
        await world.addPlugin(LandingEffectPlugin);
        await world.addPlugin(CombatFxPlugin);
        world.addSystem(PlayerCameraShakeSystem);
        world.addSystem(CenterShipSystem);
        world.addSystem(DeathOverlaySystem);
        world.addSystem(JumpTransitionOverlaySystem);
        world.addSystem(MissileWarningOverlaySystem);
        world.addSystem(FlightTelemetrySystem);
        await world.addPlugin(TargetCornersPlugin);
        await world.addPlugin(ChatFeedPlugin);
        await world.addPlugin(RadialMenuPlugin);
        await world.addPlugin(SmallMapPlugin);
        await world.addPlugin(ParticlesPlugin);
        await world.addPlugin(FullscreenPlugin);
        await world.addPlugin(ExplosionPlugin);
        await world.addPlugin(StellarPresentationPlugin);
        await world.addPlugin(BeamDisplayPlugin);
        await world.addPlugin(PlanetCornersPlugin);
        await world.addPlugin(SpaceportPlugin);
        await world.addPlugin(StarmapPlugin);
        await world.addPlugin(PilotDialogsPlugin);
        await world.addPlugin(SoundPlugin);
        await world.addPlugin(EscortVoicePlugin);
        await world.addPlugin(ShipAnimationPlugin);
        await world.addPlugin(FlightCursorPlugin);
        await world.addPlugin(WingHudPlugin);
        await world.addPlugin(FlightGuidePlugin);
        await world.addPlugin(ConquestHudPlugin);
        await world.addPlugin(MegaSystemDisplayPlugin);
        await world.addPlugin(SolarHeatDisplayPlugin);
        await world.addPlugin(ArenaProtectionDisplayPlugin);
        await world.addPlugin(OreDisplayPlugin);
        await world.addPlugin(PlanetaryHarvestDisplayPlugin);
    },
    async remove(world) {
        await world.removePlugin(PlanetaryHarvestDisplayPlugin);
        await world.removePlugin(OreDisplayPlugin);
        await world.removePlugin(ArenaProtectionDisplayPlugin);
        await world.removePlugin(SolarHeatDisplayPlugin);
        await world.removePlugin(MegaSystemDisplayPlugin);
        await world.removePlugin(ConquestHudPlugin);
        await world.removePlugin(FlightGuidePlugin);
        await world.removePlugin(WingHudPlugin);
        await world.removePlugin(FlightCursorPlugin);
        await world.removePlugin(ShipAnimationPlugin);
        await world.removePlugin(EscortVoicePlugin);
        await world.removePlugin(SoundPlugin);
        await world.removePlugin(PilotDialogsPlugin);
        await world.removePlugin(StarmapPlugin);
        await world.removePlugin(SpaceportPlugin);
        await world.removePlugin(PlanetCornersPlugin);
        await world.removePlugin(BeamDisplayPlugin);
        await world.removePlugin(StellarPresentationPlugin);
        await world.removePlugin(ExplosionPlugin);
        await world.removePlugin(FullscreenPlugin);
        await world.removePlugin(ParticlesPlugin);
        await world.removePlugin(SmallMapPlugin);
        await world.removePlugin(RadialMenuPlugin);
        await world.removePlugin(ChatFeedPlugin);
        await world.removePlugin(TargetCornersPlugin);

        world.removeSystem(FlightTelemetrySystem);
        world.removeSystem(MissileWarningOverlaySystem);
        world.removeSystem(JumpTransitionOverlaySystem);
        world.removeSystem(DeathOverlaySystem);
        world.removeSystem(CenterShipSystem);
        world.removeSystem(PlayerCameraShakeSystem);

        await world.removePlugin(CombatFxPlugin);
        await world.removePlugin(LandingEffectPlugin);
        await world.removePlugin(CloakEffectPlugin);
        await world.removePlugin(JumpEffectPlugin);
        await world.removePlugin(AnimationGraphicPlugin);
        await world.removePlugin(StatusBarPlugin);
        await world.removePlugin(starfieldPlugin);
        await world.removePlugin(ScreenSizePlugin);

        const stage = world.resources.get(Stage);
        const space = world.resources.get(Space);
        if (stage && space) {
            stage.removeChild(space);
        }
        if (space && !space.destroyed) {
            space.destroy({ children: true });
        }
        if (stage && !stage.destroyed) {
            stage.destroy({ children: true });
        }

        world.resources.delete(DisplayOverlayCacheResource);
        world.resources.delete(CameraJuiceResource);
        world.resources.delete(Stage);
        world.resources.delete(Space);
    }
};

import { Optional } from "nova_ecs/optional";
import { Plugin } from "nova_ecs/plugin";
import { MovementStateComponent, MovementSystem } from "nova_ecs/plugins/movement_plugin";
import { TimeResource } from "nova_ecs/plugins/time_plugin";
import { System } from "nova_ecs/system";
import { SingletonComponent } from "nova_ecs/world";
import * as PIXI from "pixi.js";
import { PlayerShipSelector } from "../nova_plugin/player_ship_plugin";
import { TargetComponent } from "../nova_plugin/target_component";
import { OwnerComponent, VulnerableToPD } from "../nova_plugin/fire_weapon_plugin";
import { ProjectileComponent, ProjectileDataComponent } from "../nova_plugin/projectile_data";
import { AppliedDamageEvent, HitFeedbackEvent } from "../nova_plugin/damage_events";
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
    ObjectDrawSystem,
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
import { starfield } from "./starfield_plugin";
import { StarmapPlugin } from "./starmap_plugin";
import { StatusBarResource, StatusBarPlugin } from "./status_bar";
import { TargetCornersPlugin } from "./target_corners_plugin";
import { ChatFeedPlugin } from "./chat_feed_plugin";
import { COMM_COLOR_HAZARD, CommStatusBarResource } from "./comm_status_bar_plugin";
import { RadialMenuPlugin } from "./radial_menu_plugin";
import { SmallMapPlugin } from "./small_map_plugin";
import { FlightCursorPlugin } from "./flight_cursor_plugin";
import { EscortRtsPlugin } from "./escort_rts_plugin";
import { StellarPresentationPlugin } from "./stellar_presentation_plugin";
import { WingHudPlugin } from "./wing_hud_plugin";
import { FlightGuidePlugin } from "./flight_guide_plugin";
import { ConquestHudPlugin } from "./conquest_hud";
import { ArenaProtectionDisplayPlugin } from "./arena_protection_display_plugin";
import { MegaSystemDisplayPlugin } from "./mega_system_display_plugin";
import { SolarHeatDisplayPlugin } from "./solar_heat_display_plugin";
import { OreDisplayPlugin } from "./ore_display_plugin";
import { PlanetaryHarvestDisplayPlugin } from "./planetary_harvest_display_plugin";
import {
    createViewportBounds,
    updateViewportBounds,
    ViewportBoundsResource,
} from "./viewport_culling";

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
    after: [MovementSystem],
    before: [ObjectDrawSystem],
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
        Optional(ViewportBoundsResource),
    ] as const,
    step(space, movementState, statusBar, _player, time, camera, screenSize, jump, landing, viewport) {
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
        if (viewport) {
            updateViewportBounds(viewport, space.position.x, space.position.y, viewW, viewH);
        }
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

const reusableMissileCheck = {
    target: undefined as string | undefined,
    owner: '',
    guidance: '' as string,
    vulnerableToPointDefense: true,
    position: { x: 0, y: 0 },
    velocity: { x: 0, y: 0 },
};

const LocalPlayerMissileQuery = new Query([
    UUID,
    PlayerShipSelector,
    MovementStateComponent,
    Optional(PlayerDeathComponent),
] as const, 'LocalPlayerMissileQuery');

/**
 * Surfaces inbound missile lock alerts strictly via the unified bottom phosphor
 * comm line ("INCOMING MISSILE") while keeping authentic radar threat blink and
 * klaxon audio untouched — zero flashing viewport corner brackets.
 * Runs as a SingletonComponent system so landing (removing the player ship
 * entity) immediately clears `'missile_lock'` instead of stranding the alert.
 */
export const MissileWarningCommSystem = new System({
    name: 'MissileWarningCommSystem',
    args: [
        SingletonComponent,
        LocalPlayerMissileQuery,
        IncomingMissileOverlayQuery,
        Optional(CommStatusBarResource),
    ] as const,
    step(_singleton, localPlayers, missiles, commBar) {
        if (!commBar) {
            return;
        }
        const playerRow = localPlayers[0];
        if (!playerRow) {
            commBar.setHazard('missile_lock', undefined);
            return;
        }
        const [playerUuid, , playerMovement, death] = playerRow;
        let hasInbound = false;
        if (!death && missiles.length > 0) {
            for (let i = 0; i < missiles.length; i++) {
                const [, , data, target, owner, movement] = missiles[i]!;
                reusableMissileCheck.target = target.target;
                reusableMissileCheck.owner = owner.owner;
                reusableMissileCheck.guidance = data.guidance;
                reusableMissileCheck.position = movement.position;
                reusableMissileCheck.velocity = movement.velocity;
                if (isInboundMissile(reusableMissileCheck, playerUuid, playerMovement)) {
                    hasInbound = true;
                    break;
                }
            }
        }
        commBar.setHazard(
            'missile_lock',
            hasInbound ? 'INCOMING MISSILE' : undefined,
            COMM_COLOR_HAZARD,
            3,
        );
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
        });
        world.resources.set(ViewportBoundsResource, createViewportBounds());
        await world.addPlugin(ScreenSizePlugin);
        await world.addPlugin(starfieldPlugin);
        await world.addPlugin(ChatFeedPlugin);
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
        world.addSystem(MissileWarningCommSystem);
        await world.addPlugin(TargetCornersPlugin);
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
        await world.addPlugin(EscortRtsPlugin);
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
        await world.removePlugin(EscortRtsPlugin);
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
        await world.removePlugin(TargetCornersPlugin);

        world.removeSystem(MissileWarningCommSystem);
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
        await world.removePlugin(ChatFeedPlugin);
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

        world.resources.delete(ViewportBoundsResource);
        world.resources.delete(DisplayOverlayCacheResource);
        world.resources.delete(CameraJuiceResource);
        world.resources.delete(Stage);
        world.resources.delete(Space);
    }
};

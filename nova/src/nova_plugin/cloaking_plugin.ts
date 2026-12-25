import * as t from 'io-ts';
import { Emit, GetEntity } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { StepEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { ChangeEvents } from 'nova_ecs/provide';
import { System } from 'nova_ecs/system';
import { ControlStateEvent } from './control_state_event';
import { GameDataResource } from './game_data_resource';
import { OutfitsStateComponent } from './outfit_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerStateComponent } from './player_state';
import { PlayerShipSelector } from './player_ship_plugin';
import { SoundEvent } from './sound_event';
import { WeaponsSystem } from './weapon_plugin';
import { WeaponsStateComponent } from './weapons_state';

export const CLOAK_TRANSITION_MS = 600;
export const CLOAKED_ALPHA = 0.12;

export const CloakStateCodec = t.type({
    cloaked: t.boolean,
    transitionStartedAt: t.number,
    alpha: t.number,
});
export type CloakState = t.TypeOf<typeof CloakStateCodec>;
export const CloakStateComponent = new Component<CloakState>('CloakStateComponent');

replicationPolicies.register(CloakStateComponent, {
    codec: CloakStateCodec,
    authority: 'entity-owner',
});

export const CloakDeviceComponent = new Component<{ canCloak: boolean }>('CloakDeviceComponent');

export function computeCloakAlpha(
    cloaked: boolean,
    startedAt: number,
    now: number,
    durationMs = CLOAK_TRANSITION_MS,
): number {
    const elapsed = Math.max(0, now - startedAt);
    const progress = Math.min(1, elapsed / durationMs);
    if (cloaked) {
        // Fading into cloak: 1.0 -> CLOAKED_ALPHA
        return 1.0 - progress * (1.0 - CLOAKED_ALPHA);
    } else {
        // Uncloaking: CLOAKED_ALPHA -> 1.0
        return CLOAKED_ALPHA + progress * (1.0 - CLOAKED_ALPHA);
    }
}

/**
 * Grants CloakDeviceComponent when a ship's outfits are first evaluated or
 * change (change-driven via `ChangeEvents` + `stepExcludeComponent` rather
 * than looping over every ship at 60 Hz).
 */
export const CloakDeviceProvider = new System({
    name: 'CloakDeviceProvider',
    events: [StepEvent, ChangeEvents.get(OutfitsStateComponent)],
    args: [OutfitsStateComponent, GameDataResource, GetEntity] as const,
    step(outfits, gameData, entity) {
        if (outfits.size === 0) {
            const current = entity.components.get(CloakDeviceComponent);
            if (!current || current.canCloak) {
                entity.components.set(CloakDeviceComponent, { canCloak: false });
            }
            return;
        }
        let canCloak = false;
        let unresolved = false;
        for (const [id, { count }] of outfits) {
            if (count <= 0) continue;
            const outfitData = gameData.data.Outfit?.getCached?.(id);
            if (!outfitData) {
                unresolved = true;
                void gameData.data.Outfit?.get?.(id)?.catch?.(() => {});
                continue;
            }
            if (outfitData.cloak) {
                canCloak = true;
                break;
            }
        }
        if (unresolved && !canCloak) {
            // Retry on a subsequent step until Outfit data resolves.
            if (entity.components.has(CloakDeviceComponent)) {
                entity.components.delete(CloakDeviceComponent);
            }
            return;
        }
        const current = entity.components.get(CloakDeviceComponent);
        if (!current || current.canCloak !== canCloak) {
            entity.components.set(CloakDeviceComponent, { canCloak });
        }
    },
});
CloakDeviceProvider.query.stepExcludeComponent = CloakDeviceComponent;

/**
 * Handles player Cloak toggle (KeyC).
 */
export const CLOAK_FUEL_DRAIN_PER_SECOND = 2; // 2 units/sec (1 jump = 100 units = 50s continuous cloak)

export const PlayerCloakControlSystem = new System({
    name: 'PlayerCloakControlSystem',
    events: [ControlStateEvent],
    args: [
        ControlStateEvent,
        Optional(CloakDeviceComponent),
        Optional(CloakStateComponent),
        Optional(PlayerStateComponent),
        TimeResource,
        Emit,
        GetEntity,
        PlayerShipSelector,
    ] as const,
    step(controlState, device, cloakState, playerState, time, emit, entity) {
        if (controlState.get('cloak') !== 'start' || !device?.canCloak) {
            return;
        }

        const willCloak = !(cloakState?.cloaked ?? false);
        if (willCloak && playerState && (playerState.fuel ?? 0) <= 0) {
            // Cannot cloak without energy/fuel
            return;
        }

        const newState: CloakState = {
            cloaked: willCloak,
            transitionStartedAt: time.time,
            alpha: willCloak ? 1.0 : CLOAKED_ALPHA,
        };
        entity.components.set(CloakStateComponent, newState);

        // Retail snd 381: Cloak On, snd 380: Cloak Off
        emit(SoundEvent, { id: willCloak ? 'nova:381' : 'nova:380' });
    },
});

/**
 * Automatically drops cloak when firing weapons.
 */
export const DecloakOnFireSystem = new System({
    name: 'DecloakOnFireSystem',
    after: [WeaponsSystem],
    args: [
        WeaponsStateComponent,
        Optional(CloakStateComponent),
        TimeResource,
        Emit,
        GetEntity,
    ] as const,
    step(weapons, cloakState, time, emit, entity) {
        if (!cloakState?.cloaked) {
            return;
        }
        let isFiring = false;
        for (const [, state] of weapons) {
            if (state.firing) {
                isFiring = true;
                break;
            }
        }
        if (isFiring) {
            cloakState.cloaked = false;
            cloakState.transitionStartedAt = time.time;
            entity.components.set(CloakStateComponent, cloakState);
            const pos = entity.components.get(MovementStateComponent)?.position;
            SoundEvent.emit(emit, { id: 'nova:380', ...(pos ? { position: pos } : {}) }); // Cloak Off
        }
    },
});

/**
 * Continuously drains fuel/energy while cloaked. Decloaks when energy is depleted.
 */
export const CloakEnergyDrainSystem = new System({
    name: 'CloakEnergyDrainSystem',
    after: [DecloakOnFireSystem],
    args: [
        CloakStateComponent,
        Optional(PlayerStateComponent),
        TimeResource,
        Emit,
        GetEntity,
        Optional(PlatformResource),
    ] as const,
    step(cloakState, playerState, time, emit, entity, platform) {
        // Fuel/energy authority lives on the server ('node'); never drain fuel on browser clients.
        if (platform !== undefined && platform !== 'node') {
            return;
        }
        if (!cloakState.cloaked || !playerState) {
            return;
        }
        if ((playerState.fuel ?? 0) <= 0) {
            cloakState.cloaked = false;
            cloakState.transitionStartedAt = time.time;
            entity.components.set(CloakStateComponent, cloakState);
            const pos = entity.components.get(MovementStateComponent)?.position;
            SoundEvent.emit(emit, { id: 'nova:380', ...(pos ? { position: pos } : {}) }); // Cloak Off
            return;
        }

        const deltaS = Math.max(0, time.delta_s);
        const fuelDrain = deltaS * CLOAK_FUEL_DRAIN_PER_SECOND;
        playerState.fuel = Math.max(0, (playerState.fuel ?? 0) - fuelDrain);

        if (playerState.fuel <= 0) {
            cloakState.cloaked = false;
            cloakState.transitionStartedAt = time.time;
            entity.components.set(CloakStateComponent, cloakState);
            const pos = entity.components.get(MovementStateComponent)?.position;
            SoundEvent.emit(emit, { id: 'nova:380', ...(pos ? { position: pos } : {}) }); // Cloak Off
        }
    },
});

/**
 * Updates alpha over transition time.
 */
export const CloakAlphaSystem = new System({
    name: 'CloakAlphaSystem',
    after: [DecloakOnFireSystem, CloakEnergyDrainSystem],
    args: [CloakStateComponent, TimeResource] as const,
    step(cloakState, time) {
        cloakState.alpha = computeCloakAlpha(
            cloakState.cloaked,
            cloakState.transitionStartedAt,
            time.time,
        );
    },
});

export const CloakingPlugin: Plugin = {
    name: 'CloakingPlugin',
    build(world) {
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected DeltaMaker to exist');
        }
        world.addComponent(CloakStateComponent);
        world.addComponent(CloakDeviceComponent);
        deltaMaker.addComponent(CloakStateComponent, {
            componentType: CloakStateCodec,
        });
        if (world.resources.has(GameDataResource)) {
            world.addSystem(CloakDeviceProvider);
        }
        world.addSystem(PlayerCloakControlSystem);
        world.addSystem(DecloakOnFireSystem);
        if (world.resources.get(PlatformResource) !== 'browser') {
            world.addSystem(CloakEnergyDrainSystem);
        }
        world.addSystem(CloakAlphaSystem);
    },
};

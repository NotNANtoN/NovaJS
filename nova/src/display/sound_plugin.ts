import { Optional } from 'nova_ecs/optional';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { ArmorComponent, ShieldComponent } from '../nova_plugin/health_plugin';
import { Sound } from '@pixi/sound';
import { Emit, Entities, GetEntity, UUID } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { DisabledComponent, PlayerDeathComponent } from '../nova_plugin/death_plugin';
import { Plugin } from 'nova_ecs/plugin';
import { Resource } from 'nova_ecs/resource';
import { MovementState, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { Query } from 'nova_ecs/query';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import { GameData } from '../client/gamedata/GameData';
import { EcsControlEvent } from '../nova_plugin/controls_plugin';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { LandEvent, LandingResultEvent } from '../nova_plugin/planet_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { OwnerComponent, VulnerableToPD } from '../nova_plugin/fire_weapon_plugin';
import { ShipComponent } from '../nova_plugin/ship_plugin';
import { headingError } from '../nova_plugin/flight_controller';
import { ActiveSecondaryWeapon } from '../nova_plugin/weapon_plugin';
import {
    ProjectileComponent,
    ProjectileDataComponent,
} from '../nova_plugin/projectile_data';
import { BeamDataComponent } from '../nova_plugin/beam_plugin';
import { CycleTargetEvent } from '../nova_plugin/target_plugin';
import { TargetComponent } from '../nova_plugin/target_component';
import {
    INCOMING_MISSILE_SOUND_ID,
    SoundEvent,
    STELLAR_DEPARTURE_SOUND_ID,
    STELLAR_DOCKING_SOUND_ID,
    TARGET_SELECTION_SOUND_ID,
    TARGETED_WARNING_SOUND_ID,
} from '../nova_plugin/sound_event';
import { worldSoundVolume } from './sound_attenuation';
import {
    MASTER_VOLUME_STEP,
    getMasterVolume,
    setMasterVolume,
} from './music';

const CrisisSoundState = new Component<{ disabled: boolean, ejected: boolean }>(
    'CrisisSoundState');
const LoopingSounds = new Resource<Map<string, Sound>>('LoopingSounds');
const LoopingSoundRefs = new Resource<Map<string, number>>('LoopingSoundRefs');
const LoopingSoundLastActive = new Resource<Map<string, number>>('LoopingSoundLastActive');
const LoadedSounds = new Resource<Map<string, Sound>>('LoadedSounds');
const PendingSounds = new Resource<Map<string, Promise<Sound>>>('PendingSounds');
const FailedSounds = new Resource<Set<string>>('FailedSounds');
export const VolumeResource = new Resource<{volume: number}>('VolumeResource');
export interface IncomingMissileState {
    warned: Set<string>;
    lastWaveWarnAt: number;
    lastPingAt: number;
    wavePingCount: number;
}

export function createIncomingMissileState(): IncomingMissileState {
    return {
        warned: new Set<string>(),
        lastWaveWarnAt: -Infinity,
        lastPingAt: -Infinity,
        wavePingCount: 0,
    };
}

/** Suppresses stacked beeps when a multi-missile salvo launches together. */
export const INCOMING_MISSILE_SALVO_DEBOUNCE_MS = 1_800;
/** Minimum spacing between gentle proximity follow-up pings. */
export const INCOMING_MISSILE_MIN_PING_MS = 1_600;
/** Maximum spacing between gentle proximity follow-up pings when far away. */
export const INCOMING_MISSILE_MAX_PING_MS = 2_600;
/** Cap follow-up pings per active missile wave so the alarm never loops endlessly. */
export const INCOMING_MISSILE_MAX_FOLLOWUP_PINGS = 2;

const IncomingMissileStateResource = new Resource<IncomingMissileState>(
    'IncomingMissileState');
const StellarSoundStateResource = new Resource<StellarSoundState>(
    'StellarSoundState');
const TargetedByStateResource = new Resource<TargetedByState>('TargetedByState');

interface TargetedByState {
    /** Ships currently targeting the player's ship. */
    targeters: Set<string>;
    /** Ship UUID -> timestamp when it last triggered a target-lock warning. */
    recentlyWarned: Map<string, number>;
    player?: string;
    lastWarnAt: number;
}

/** One warning per burst of new lock-ons, however many ships lock at once. */
export const TARGETED_WARNING_COOLDOWN_MS = 2_500;
/** Minimum cooldown before the same ship flickering lock can re-trigger the alarm. */
export const TARGETED_SAME_SHIP_COOLDOWN_MS = 15_000;

const TargetingShipsQuery = new Query([
    UUID,
    TargetComponent,
    ShipComponent,
] as const);

/**
 * The ships in `targeting` that newly target `player`, given the set that
 * targeted it last step. Pure for testing.
 */
export function newTargeters(
    player: string,
    targeting: ReadonlyArray<readonly [string, string | undefined]>,
    previous: ReadonlySet<string>,
): { current: Set<string>, added: string[] } {
    const current = new Set<string>();
    const added: string[] = [];
    for (const [uuid, target] of targeting) {
        if (target !== player || uuid === player) {
            continue;
        }
        current.add(uuid);
        if (!previous.has(uuid)) {
            added.push(uuid);
        }
    }
    return { current, added };
}

export interface IncomingMissileSnapshot {
    target: string | undefined;
    owner: string;
    guidance: string;
    vulnerableToPointDefense: boolean;
    position: { x: number, y: number };
    velocity: { x: number, y: number };
}

export function isInboundMissile(
    missile: IncomingMissileSnapshot,
    playerUuid: string,
    playerMovement: Pick<MovementState, 'position' | 'velocity'>,
): boolean {
    if (missile.target !== playerUuid
        || missile.owner === playerUuid
        || missile.guidance !== 'guided'
        || !missile.vulnerableToPointDefense) {
        return false;
    }

    const toPlayerX = playerMovement.position.x - missile.position.x;
    const toPlayerY = playerMovement.position.y - missile.position.y;
    if (toPlayerX ** 2 + toPlayerY ** 2 === 0) {
        return false;
    }

    const relativeVelocityX =
        missile.velocity.x - playerMovement.velocity.x;
    const relativeVelocityY =
        missile.velocity.y - playerMovement.velocity.y;
    return relativeVelocityX * toPlayerX + relativeVelocityY * toPlayerY > 0;
}

interface StellarSoundState {
    pendingLanding: boolean;
    awaitingDeparture: boolean;
    playerWasPresent: boolean;
}

const PlayerMovementQuery = new Query([
    UUID,
    PlayerShipSelector,
    MovementStateComponent,
] as const);
const PlayerPresenceQuery = new Query([
    PlayerShipSelector,
] as const);
const PlayerPresenceUuidQuery = new Query([
    UUID,
    PlayerShipSelector,
] as const);
const IncomingProjectileQuery = new Query([
    UUID,
    ProjectileComponent,
    ProjectileDataComponent,
    TargetComponent,
    OwnerComponent,
    MovementStateComponent,
    VulnerableToPD,
] as const);

function playLoadedSound(sound: Sound, id: string, loop: boolean,
    loopingSounds: Map<string, Sound>, volume: number, loopingRefs?: Map<string, number>) {
    if (loop && loopingSounds.has(id)) {
        return;
    }

    sound.volume = volume;
    if (loop) {
        loopingSounds.set(id, sound);
    }

    const complete = () => {
        loopingRefs?.delete(id);
        if (loopingSounds.get(id) === sound) {
            loopingSounds.delete(id);
        }
    };

    try {
        const playback = sound.play({
            loop,
            complete,
        });
        if (playback instanceof Promise) {
            void playback.catch(error => {
                complete();
                console.warn(`Unable to play sound ${id}`, error);
            });
        }
    } catch (error) {
        complete();
        console.warn(`Unable to play sound ${id}`, error);
    }
}

const SoundSystem = new System({
    name: 'SoundSystem',
    events: [SoundEvent],
    args: [SoundEvent, GameDataResource, LoopingSounds, LoadedSounds,
        PendingSounds, FailedSounds, VolumeResource, PlayerMovementQuery,
        SingletonComponent, LoopingSoundRefs, LoopingSoundLastActive] as const,
    step({ id, loop = false, stop = false, position }, gameData, loopingSounds, loadedSounds,
        pendingSounds, failedSounds, {volume: masterVolume}, players, _singleton, loopingRefs, loopingLastActive) {
        if (stop) {
            // A stop that lands while the sound is still downloading must
            // also cancel that pending playback.
            if (id) {
                pendingSounds.delete(id);
                loopingLastActive.delete(id);
            } else {
                pendingSounds.clear();
                loopingLastActive.clear();
            }
            if (id) {
                loopingRefs.delete(id);
                loadedSounds.get(id)?.stop();
                loopingSounds.get(id)?.stop();
                loopingSounds.delete(id);
            } else {
                for (const sound of loopingSounds.values()) {
                    sound.stop();
                }
                loopingSounds.clear();
                loopingRefs.clear();
            }
            return;
        }
        if (failedSounds.has(id)) {
            return;
        }
        if (loop) {
            loopingLastActive.set(id, Date.now());
            loopingRefs.set(id, (loopingRefs.get(id) ?? 0) + 1);
            if (loopingSounds.has(id)) {
                return;
            }
        }

        const attenuation = worldSoundVolume(
            1, position, players[0]?.[2].position);
        const volume = masterVolume * attenuation;
        if (volume <= 0) {
            // Too far away to hear, so do not even fetch the sound.
            return;
        }

        const maybeSound = (gameData as GameData).data.Sound.getCached(id);
        if (maybeSound) {
            loadedSounds.set(id, maybeSound);
            playLoadedSound(maybeSound, id, loop, loopingSounds, volume, loopingRefs);
            return;
        }

        let pending = pendingSounds.get(id);
        if (!pending) {
            pending = (gameData as GameData).data.Sound.get(id);
            pendingSounds.set(id, pending);
        }

        const request = pending;
        void pending.then(sound => {
            if (!sound) {
                failedSounds.add(id);
                return;
            }
            if (pendingSounds.get(id) !== request) {
                // Stopped (or superseded) before it finished loading.
                return;
            }
            loadedSounds.set(id, sound);
            playLoadedSound(sound, id, loop, loopingSounds,
                getMasterVolume() * attenuation, loopingRefs);
        }).catch(error => {
            failedSounds.add(id);
            // Missing or empty sound files fail silently without polluting console
        }).finally(() => {
            if (pendingSounds.get(id) === request) {
                pendingSounds.delete(id);
            }
        });
    }
});

export const TargetSelectionSoundSystem = new System({
    name: 'TargetSelectionSoundSystem',
    events: [CycleTargetEvent],
    args: [CycleTargetEvent, Emit, SingletonComponent] as const,
    step({target}, emit) {
        if (target) {
            emit(SoundEvent, {id: TARGET_SELECTION_SOUND_ID});
        }
    },
});

const reusableInboundCheck = {
    target: undefined as string | undefined,
    owner: '',
    guidance: '' as string,
    vulnerableToPointDefense: true,
    position: { x: 0, y: 0 },
    velocity: { x: 0, y: 0 },
};

export const IncomingMissileWarningSystem = new System({
    name: 'IncomingMissileWarningSystem',
    args: [IncomingProjectileQuery, PlayerMovementQuery,
        IncomingMissileStateResource, Emit, SingletonComponent, Optional(TimeResource)] as const,
    step(projectiles, players, state, emit, _singleton, time) {
        const warned = state.warned;
        if (projectiles.length === 0) {
            if (warned.size > 0) warned.clear();
            state.lastWaveWarnAt = -Infinity;
            state.wavePingCount = 0;
            state.lastPingAt = -Infinity;
            return;
        }
        if (warned.size > 0) {
            for (const uuid of warned) {
                let stillActive = false;
                for (let i = 0; i < projectiles.length; i++) {
                    if (projectiles[i][0] === uuid) {
                        stillActive = true;
                        break;
                    }
                }
                if (!stillActive) {
                    warned.delete(uuid);
                }
            }
        }

        const player = players[0];
        if (!player) {
            state.lastWaveWarnAt = -Infinity;
            state.wavePingCount = 0;
            state.lastPingAt = -Infinity;
            return;
        }
        const [playerUuid, _player, playerMovement] = player;
        const now = time?.time ?? 0;
        let closestDistSq = Infinity;
        let hasInbound = false;
        let hasNewInbound = false;
        for (let i = 0; i < projectiles.length; i++) {
            const [uuid, _projectile, projectileData, target, owner, movement] = projectiles[i];
            reusableInboundCheck.target = target.target;
            reusableInboundCheck.owner = owner.owner;
            reusableInboundCheck.guidance = projectileData.guidance;
            reusableInboundCheck.position = movement.position;
            reusableInboundCheck.velocity = movement.velocity;
            if (!isInboundMissile(reusableInboundCheck, playerUuid, playerMovement)) {
                continue;
            }
            hasInbound = true;
            const dx = movement.position.x - playerMovement.position.x;
            const dy = movement.position.y - playerMovement.position.y;
            const distSq = dx * dx + dy * dy;
            if (distSq < closestDistSq) closestDistSq = distSq;
            if (!warned.has(uuid)) {
                warned.add(uuid);
                hasNewInbound = true;
            }
        }

        if (!hasInbound) {
            state.lastWaveWarnAt = -Infinity;
            state.wavePingCount = 0;
            state.lastPingAt = -Infinity;
            return;
        }

        if (hasNewInbound) {
            const canWarnNewSalvo = state.lastWaveWarnAt === -Infinity
                || now < state.lastWaveWarnAt
                || (now - state.lastWaveWarnAt) >= INCOMING_MISSILE_SALVO_DEBOUNCE_MS;
            if (canWarnNewSalvo) {
                state.lastWaveWarnAt = now;
                state.lastPingAt = now;
                state.wavePingCount = 0;
                emit(SoundEvent, { id: INCOMING_MISSILE_SOUND_ID });
            }
            return;
        }

        if (time && closestDistSq < Infinity && state.wavePingCount < INCOMING_MISSILE_MAX_FOLLOWUP_PINGS) {
            if (state.lastPingAt === -Infinity || now < state.lastPingAt) {
                state.lastPingAt = now;
                return;
            }
            const dist = Math.sqrt(closestDistSq);
            const distRatio = Math.max(0, Math.min(1, dist / 1_200));
            const interval = INCOMING_MISSILE_MIN_PING_MS
                + distRatio * (INCOMING_MISSILE_MAX_PING_MS - INCOMING_MISSILE_MIN_PING_MS);
            if (now - state.lastPingAt >= interval) {
                state.lastPingAt = now;
                state.wavePingCount += 1;
                emit(SoundEvent, { id: INCOMING_MISSILE_SOUND_ID });
            }
        }
    },
});

/**
 * Warn the pilot when another ship (NPC or player) locks onto them. Target
 * selections replicate from the server, so this works for every targeter.
 */
export const TargetedWarningSystem = new System({
    name: 'TargetedWarningSystem',
    args: [TargetingShipsQuery, PlayerPresenceUuidQuery, TargetedByStateResource,
        Optional(TimeResource), Emit, SingletonComponent] as const,
    step(ships, players, state, time, emit) {
        const player = players[0]?.[0];
        if (!player) {
            if (state.targeters.size > 0) state.targeters.clear();
            if (state.recentlyWarned.size > 0) state.recentlyWarned.clear();
            state.player = undefined;
            return;
        }
        const firstForPlayer = state.player !== player;
        if (firstForPlayer) {
            state.targeters.clear();
            state.recentlyWarned.clear();
            for (let i = 0; i < ships.length; i++) {
                const [uuid, target] = ships[i];
                if (uuid !== player && target.target === player) {
                    state.targeters.add(uuid);
                }
            }
            state.player = player;
            return;
        }

        const now = time?.time ?? 0;
        if (state.recentlyWarned.size > 0) {
            for (const [warnedUuid, warnedAt] of state.recentlyWarned) {
                if (now < warnedAt || now - warnedAt >= TARGETED_SAME_SHIP_COOLDOWN_MS) {
                    state.recentlyWarned.delete(warnedUuid);
                }
            }
        }

        let newlyWarnable: string[] | undefined;
        let currentCount = 0;
        for (let i = 0; i < ships.length; i++) {
            const [uuid, target] = ships[i];
            if (uuid !== player && target.target === player) {
                currentCount++;
                if (!state.targeters.has(uuid)) {
                    state.targeters.add(uuid);
                    const lastShipWarn = state.recentlyWarned.get(uuid);
                    const shipOnCooldown = lastShipWarn !== undefined
                        && now >= lastShipWarn
                        && (now - lastShipWarn) < TARGETED_SAME_SHIP_COOLDOWN_MS;
                    if (!shipOnCooldown) {
                        if (!newlyWarnable) {
                            newlyWarnable = [uuid];
                        } else {
                            newlyWarnable.push(uuid);
                        }
                    }
                }
            }
        }
        if (state.targeters.size > currentCount) {
            for (const prevUuid of state.targeters) {
                let stillTargeting = false;
                for (let i = 0; i < ships.length; i++) {
                    if (ships[i][0] === prevUuid && ships[i][1].target === player) {
                        stillTargeting = true;
                        break;
                    }
                }
                if (!stillTargeting) {
                    state.targeters.delete(prevUuid);
                }
            }
        }
        const globalReady = state.lastWarnAt === -Infinity
            || now < state.lastWarnAt
            || (now - state.lastWarnAt) >= TARGETED_WARNING_COOLDOWN_MS;
        if (newlyWarnable && newlyWarnable.length > 0 && globalReady) {
            state.lastWarnAt = now;
            for (let i = 0; i < newlyWarnable.length; i++) {
                state.recentlyWarned.set(newlyWarnable[i]!, now);
            }
            emit(SoundEvent, { id: TARGETED_WARNING_SOUND_ID });
        }
    },
});

// Retail "Red Alert" (snd 370) and "Eject" (snd 372).
export const DISABLED_ALERT_SOUND_ID = 'nova:370';
export const EJECT_SOUND_ID = 'nova:372';

const HEALTHY_CRISIS_STATE = { disabled: false, ejected: false } as const;

/** Red alert when the player's ship becomes disabled; eject on escape pod. */
export const ShipCrisisSoundSystem = new System({
    name: 'ShipCrisisSoundSystem',
    args: [PlayerShipSelector, Optional(DisabledComponent),
        Optional(PlayerDeathComponent), GetEntity, Emit] as const,
    step(_player, disabled, death, entity, emit) {
        const state = entity.components.get(CrisisSoundState)
            ?? HEALTHY_CRISIS_STATE;
        const isDisabled = disabled === true;
        if (isDisabled && !state.disabled) {
            emit(SoundEvent, { id: DISABLED_ALERT_SOUND_ID });
        }
        const ejected = death?.outcome === 'escaped';
        if (ejected && !state.ejected) {
            emit(SoundEvent, { id: EJECT_SOUND_ID });
        }
        if (isDisabled !== state.disabled || ejected !== state.ejected) {
            entity.components.set(CrisisSoundState,
                { disabled: isDisabled, ejected });
        }
    },
});

export const LowShieldWarningSystem = new System({
    name: 'LowShieldWarningSystem',
    args: [PlayerShipSelector, ShieldComponent, Optional(TimeResource), Emit] as const,
    step(_player, shield, time, emit) {
        if (!time) return;
        if (shield.max > 0 && shield.current > 0 && (shield.current / shield.max) <= 0.25) {
            const lastWarn = (shield as any)._lastLowShieldWarn;
            if (lastWarn === undefined || time.time - lastWarn >= 1800) {
                (shield as any)._lastLowShieldWarn = time.time;
                emit(SoundEvent, { id: 'nova:153' });
            }
        } else if (shield.max > 0 && (shield.current / shield.max) > 0.25) {
            delete (shield as any)._lastLowShieldWarn;
        }
    },
});

export const CriticalHullWarningSystem = new System({
    name: 'CriticalHullWarningSystem',
    args: [PlayerShipSelector, ArmorComponent, Optional(ShieldComponent), Optional(TimeResource), Emit] as const,
    step(_player, armor, shield, time, emit) {
        if (!time) return;
        // Skip pure-shield / armorless hulls (e.g. Vell-os constructs with armor max <= 1).
        if (armor.max <= 1) {
            delete (armor as { _lastLowArmorWarn?: number })._lastLowArmorWarn;
            return;
        }
        const shieldsDown = !shield || shield.current <= 0;
        const isHullCritical = armor.current > 0 && (armor.current / armor.max) <= 0.35;
        if (shieldsDown && isHullCritical) {
            const lastWarn = (armor as { _lastLowArmorWarn?: number })._lastLowArmorWarn;
            if (lastWarn === undefined || time.time - lastWarn >= 1200) {
                (armor as { _lastLowArmorWarn?: number })._lastLowArmorWarn = time.time;
                emit(SoundEvent, { id: 'nova:152' });
            }
        } else if ((armor.current / armor.max) > 0.35) {
            delete (armor as { _lastLowArmorWarn?: number })._lastLowArmorWarn;
        }
    },
});

export const MissileLockToneSystem = new System({
    name: 'MissileLockToneSystem',
    args: [
        PlayerShipSelector,
        TargetComponent,
        MovementStateComponent,
        Optional(ActiveSecondaryWeapon),
        GameDataResource,
        Entities,
        Emit,
    ] as const,
    step(_player, target, playerMovement, activeSecondary, gameData, entities, emit) {
        const secondaryId = activeSecondary?.secondary;
        if (!secondaryId || !target.target) {
            (target as any)._missileLocked = false;
            return;
        }
        const weaponData = gameData.data.Weapon?.getCached(secondaryId);
        if (!weaponData || weaponData.guidance !== 'guided') {
            (target as any)._missileLocked = false;
            return;
        }
        const targetEntity = entities.get(target.target);
        const targetMovement = targetEntity?.components.get(MovementStateComponent);
        if (!targetMovement) {
            (target as any)._missileLocked = false;
            return;
        }

        const toTarget = targetMovement.position.subtract(playerMovement.position);
        const distance = toTarget.length;
        const speed = weaponData.shotSpeed ?? 300;
        const duration = (('shotDuration' in weaponData ? weaponData.shotDuration : 3000) ?? 3000) / 1000;
        const maxRange = Math.max(800, speed * duration);
        const angleDiff = Math.abs(headingError(playerMovement.rotation, toTarget.angle));

        const hasLock = angleDiff <= (35 * Math.PI / 180) && distance <= maxRange;
        if (hasLock && !(target as any)._missileLocked) {
            (target as any)._missileLocked = true;
            emit(SoundEvent, { id: 'nova:150' });
        } else if (!hasLock) {
            (target as any)._missileLocked = false;
        }
    },
});

export const LandingSoundRequestSystem = new System({
    name: 'LandingSoundRequestSystem',
    events: [LandEvent],
    args: [LandEvent, StellarSoundStateResource, SingletonComponent] as const,
    step(_land, state) {
        state.pendingLanding = true;
    },
});

const LandingSoundResultSystem = new System({
    name: 'LandingSoundResultSystem',
    events: [LandingResultEvent],
    args: [LandingResultEvent, StellarSoundStateResource,
        SingletonComponent] as const,
    step(result, state) {
        if (result.outcome === 'rejected') {
            state.pendingLanding = false;
        }
    },
});

export const StellarSoundSystem = new System({
    name: 'StellarSoundSystem',
    args: [PlayerPresenceQuery, StellarSoundStateResource,
        Emit, SingletonComponent] as const,
    step(players, state, emit) {
        const playerPresent = players.length > 0;
        if (state.pendingLanding && !playerPresent) {
            state.pendingLanding = false;
            state.awaitingDeparture = true;
            state.playerWasPresent = false;
            emit(SoundEvent, {id: STELLAR_DOCKING_SOUND_ID});
            return;
        }

        if (state.awaitingDeparture) {
            if (!playerPresent) {
                state.playerWasPresent = false;
                return;
            }
            if (!state.playerWasPresent) {
                state.awaitingDeparture = false;
                emit(SoundEvent, {id: STELLAR_DEPARTURE_SOUND_ID});
            }
        }
        state.playerWasPresent = playerPresent;
    },
});

const VolumeControlSystem = new System({
    name: 'VolumeControlSystem',
    events: [EcsControlEvent],
    args: [EcsControlEvent, LoadedSounds, VolumeResource,
        SingletonComponent] as const,
    step(events, loadedSounds, volume) {
        let delta = 0;
        for (const event of events) {
            if (event.state === false) {
                continue;
            }
            if (event.action === 'volumeUp') {
                delta += MASTER_VOLUME_STEP;
            } else if (event.action === 'volumeDown') {
                delta -= MASTER_VOLUME_STEP;
            }
        }

        if (delta === 0) {
            return;
        }

        volume.volume = setMasterVolume(volume.volume + delta);
        for (const sound of loadedSounds.values()) {
            sound.volume = volume.volume;
        }
    }
});

export function stopHyperjumpSounds(world?: { resources: { get: (res: any) => any } }): void {
    const loaded = world?.resources?.get(LoadedSounds);
    const looping = world?.resources?.get(LoopingSounds);
    for (const id of ['nova:128', 'nova:130']) {
        loaded?.get(id)?.stop();
        looping?.get(id)?.stop();
        looping?.delete(id);
    }
}

/**
 * Per-frame safety audit for looping weapon sounds: if a sound in `LoopingSounds`
 * has no live beam or projectile entity in `Entities` using it for > 160ms,
 * automatically stop it so no point-defense turret, beam, or chaingun sound
 * can ever get stuck looping.
 */
const LoopingSoundAuditSystem = new System({
    name: 'LoopingSoundAuditSystem',
    args: [
        SingletonComponent,
        Entities,
        LoopingSounds,
        LoadedSounds,
        LoopingSoundRefs,
        LoopingSoundLastActive,
        PendingSounds,
    ] as const,
    step(_singleton, entities, loopingSounds, loadedSounds, loopingRefs, loopingLastActive, pendingSounds) {
        if (loopingSounds.size === 0 && loopingRefs.size === 0) {
            return;
        }
        const now = Date.now();
        const activeLoopIds = new Set<string>();
        for (const entity of entities.values()) {
            const beamData = entity.components.get(BeamDataComponent);
            if (beamData?.loopSound && beamData.sound) {
                activeLoopIds.add(beamData.sound);
            }
            const projData = entity.components.get(ProjectileDataComponent);
            if (projData?.loopSound && projData.sound) {
                activeLoopIds.add(projData.sound);
            }
        }
        const trackedIds = new Set<string>([
            ...loopingSounds.keys(),
            ...loopingRefs.keys(),
        ]);
        for (const id of trackedIds) {
            if (activeLoopIds.has(id)) {
                loopingLastActive.set(id, now);
                continue;
            }
            const lastActive = loopingLastActive.get(id) ?? 0;
            if (now - lastActive > 160) {
                loopingRefs.delete(id);
                loopingLastActive.delete(id);
                pendingSounds.delete(id);
                loadedSounds.get(id)?.stop();
                loopingSounds.get(id)?.stop();
                loopingSounds.delete(id);
            }
        }
    },
});

export const SoundPlugin: Plugin = {
    name: 'SoundPlugin',
    build(world) {
        world.resources.set(LoopingSounds, new Map());
        world.resources.set(LoopingSoundRefs, new Map());
        world.resources.set(LoopingSoundLastActive, new Map());
        world.resources.set(LoadedSounds, new Map());
        world.resources.set(PendingSounds, new Map());
        world.resources.set(FailedSounds, new Set());
        world.resources.set(VolumeResource, {volume: getMasterVolume()});
        world.resources.set(IncomingMissileStateResource, createIncomingMissileState());
        world.resources.set(TargetedByStateResource, {
            targeters: new Set<string>(),
            recentlyWarned: new Map<string, number>(),
            lastWarnAt: -Infinity,
        });
        world.resources.set(StellarSoundStateResource, {
            pendingLanding: false,
            awaitingDeparture: false,
            playerWasPresent: false,
        });
        world.addSystem(SoundSystem);
        world.addSystem(LoopingSoundAuditSystem);
        world.addSystem(VolumeControlSystem);
        world.addSystem(TargetSelectionSoundSystem);
        world.addSystem(IncomingMissileWarningSystem);
        world.addSystem(TargetedWarningSystem);
        world.addSystem(ShipCrisisSoundSystem);
        world.addSystem(LowShieldWarningSystem);
        world.addSystem(CriticalHullWarningSystem);
        world.addSystem(MissileLockToneSystem);
        world.addSystem(LandingSoundRequestSystem);
        world.addSystem(LandingSoundResultSystem);
        world.addSystem(StellarSoundSystem);
    },
    remove(world) {
        const loopingSounds = world.resources.get(LoopingSounds);
        if (loopingSounds) {
            for (const sound of loopingSounds.values()) {
                sound.stop();
            }
        }
        world.removeSystem(SoundSystem);
        world.removeSystem(LoopingSoundAuditSystem);
        world.removeSystem(VolumeControlSystem);
        world.removeSystem(TargetSelectionSoundSystem);
        world.removeSystem(IncomingMissileWarningSystem);
        world.removeSystem(TargetedWarningSystem);
        world.removeSystem(ShipCrisisSoundSystem);
        world.removeSystem(LowShieldWarningSystem);
        world.removeSystem(CriticalHullWarningSystem);
        world.removeSystem(MissileLockToneSystem);
        world.removeSystem(LandingSoundRequestSystem);
        world.removeSystem(LandingSoundResultSystem);
        world.removeSystem(StellarSoundSystem);
        world.resources.delete(VolumeResource);
        world.resources.delete(StellarSoundStateResource);
        world.resources.delete(IncomingMissileStateResource);
        world.resources.delete(TargetedByStateResource);
        world.resources.delete(FailedSounds);
        world.resources.delete(PendingSounds);
        world.resources.delete(LoadedSounds);
        world.resources.delete(LoopingSounds);
        world.resources.delete(LoopingSoundRefs);
        world.resources.delete(LoopingSoundLastActive);
    }
}

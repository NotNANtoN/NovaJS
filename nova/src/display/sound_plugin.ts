import { Optional } from 'nova_ecs/optional';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { ArmorComponent, ShieldComponent } from '../nova_plugin/health_plugin';
import { Sound } from '@pixi/sound';
import { Emit, Entities, GetEntity, GetWorld, UUID } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { DisabledComponent, PlayerDeathComponent } from '../nova_plugin/death_plugin';
import { Plugin } from 'nova_ecs/plugin';
import { Resource } from 'nova_ecs/resource';
import { MovementPhysicsComponent, MovementState, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { Query } from 'nova_ecs/query';
import { System } from 'nova_ecs/system';
import { SingletonComponent, World } from 'nova_ecs/world';
import { GameData } from '../client/gamedata/GameData';
import { EcsControlEvent } from '../nova_plugin/controls_plugin';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { LandEvent, LandingResultEvent } from '../nova_plugin/planet_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { OwnerComponent, SourceComponent, VulnerableToPD } from '../nova_plugin/fire_weapon_plugin';
import { ShipComponent } from '../nova_plugin/ship_plugin';
import { isVellosHullId } from '../nova_plugin/fuel';
import { MEGA_STAR_CORONA_RADIUS } from '../nova_plugin/mega_system_layout';
import { isFfaMegaRealmMode, RealmModeResource } from '../nova_plugin/realm';
import { headingError } from '../nova_plugin/flight_controller';
import { ActiveSecondaryWeapon, ChangeSecondaryEvent } from '../nova_plugin/weapon_plugin';
import { ArenaProtectionComponent } from '../nova_plugin/arena_protection_component';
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
import {
    proximityLowShelfGainDb,
    SOUND_FULL_VOLUME_RADIUS,
    SOUND_LOWPASS_MAX_HZ,
    SOUND_MAX_STEREO_PAN,
    SOUND_MIN_AUDIBLE_ATTENUATION,
    SOUND_PROXIMITY_SHELF_HZ,
    SOUND_STEREO_PAN_WIDTH,
    soundDistance,
    worldSoundAttenuation,
    worldSoundDopplerRate,
    worldSoundLowpassHz,
    worldSoundPan,
} from './sound_attenuation';
import {
    getMasterVolume,
    masterVolumeToSliderPercent,
    onMasterVolumeChange,
    setMasterVolume,
    sliderPercentToMasterVolume,
} from './music';
import {
    connectVoiceToDspBus,
    disposeAmbientSpaceAudio,
    getOrCreateAmbientSpaceAudio,
    getOrCreateSfxDspBus,
    HEAVY_EXPLOSION_SOUND_IDS,
    HEAVY_WEAPON_SOUND_IDS,
    syncSfxDspMasterVolume,
    triggerEmpAudioMuffle,
} from './sound_dsp';
import { COMM_COLOR_NOTICE, CommStatusBarResource } from './comm_status_bar_plugin';
import { isSpaceportOpen } from './spaceport_plugin';

export const SOUND_DEDUPE_WINDOW_MS = 45;
export const SOUND_COLD_LOAD_MAX_AGE_MS = 80;
export const MAX_CONCURRENT_VOICES = 28;
export const MAX_VOICES_PER_SOUND_ID = 4;
const LOOP_SMOOTH_TIME_CONSTANT_S = 0.03;
const VOICE_FADE_OUT_S = 0.016;

interface WebAudioSoundLike {
    media?: {
        buffer?: AudioBuffer;
        context?: {
            audioContext?: AudioContext;
        };
    };
}

interface ActiveVoice {
    readonly id: string;
    readonly loop: boolean;
    readonly hasPosition: boolean;
    readonly priority: number;
    readonly startedAt: number;
    currentAttenuation: number;
    isLocalPlayer: boolean;
    stop(fadeSec?: number): void;
    updateSpatial?(
        attenuation: number,
        pan: number,
        lowpassHz: number,
        dopplerRate?: number,
        isLocalPlayer?: boolean,
    ): void;
    syncMasterVolume?(masterVolume: number): void;
}

interface PendingPlaySpec {
    readonly request: Promise<Sound>;
    loop: boolean;
    attenuation: number;
    pan: number;
    lowpassHz: number;
    dopplerRate: number;
    proximityBoostDb: number;
    hasPosition: boolean;
    isLocalPlayer: boolean;
    requestedAt: number;
}

interface SoundMixerState {
    readonly activeVoices: Set<ActiveVoice>;
    readonly loopingVoices: Map<string, ActiveVoice>;
    readonly lastPlayedWorldById: Map<string, { at: number; attenuation: number }>;
    readonly pendingSpecs: Map<string, PendingPlaySpec>;
    readonly activeContexts: Set<AudioContext>;
    readonly weaponLoopLastSeen: Map<string, number>;
    masterVolume: number;
    wasEmpJammed: boolean;
    lastListenerPos?: { x: number; y: number };
    lastListenerVel?: { x: number; y: number };
    unsubscribeMasterVolume?: () => void;
}

const CrisisSoundState = new Component<{ disabled: boolean, ejected: boolean }>(
    'CrisisSoundState');
const LoopingSounds = new Resource<Map<string, Sound>>('LoopingSounds');
const LoadedSounds = new Resource<Map<string, Sound>>('LoadedSounds');
const PendingSounds = new Resource<Map<string, Promise<Sound>>>('PendingSounds');
const FailedSounds = new Resource<Set<string>>('FailedSounds');
const SoundMixerResource = new Resource<SoundMixerState>('SoundMixerResource');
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
const PlayerAmbientQuery = new Query([
    PlayerShipSelector,
    MovementStateComponent,
    Optional(ShipComponent),
    Optional(MovementPhysicsComponent),
] as const, 'PlayerAmbientAudio');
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
const LoopingBeamsQuery = new Query([
    BeamDataComponent,
    MovementStateComponent,
    Optional(SourceComponent),
    Optional(OwnerComponent),
] as const, 'LoopingBeamsAudio');
const LoopingProjectilesQuery = new Query([
    ProjectileDataComponent,
    MovementStateComponent,
    Optional(SourceComponent),
    Optional(OwnerComponent),
] as const, 'LoopingProjectilesAudio');

function extractWebAudioParts(sound: Sound): { ctx: AudioContext; buffer: AudioBuffer } | undefined {
    const media = (sound as unknown as WebAudioSoundLike).media;
    const buffer = media?.buffer;
    const ctx = media?.context?.audioContext;
    if (
        ctx
        && buffer
        && typeof ctx.createBufferSource === 'function'
        && typeof ctx.createGain === 'function'
    ) {
        return { ctx, buffer };
    }
    return undefined;
}

function enforceVoiceBudget(
    mixer: SoundMixerState,
    id: string,
    incomingPriority: number,
    loop: boolean,
): boolean {
    if (loop) {
        return true;
    }
    let perIdCount = 0;
    let perIdVictim: ActiveVoice | undefined;
    let globalVictim: ActiveVoice | undefined;
    for (const voice of mixer.activeVoices) {
        if (voice.loop) continue;
        if (voice.id === id) {
            perIdCount++;
            if (
                !perIdVictim
                || voice.priority < perIdVictim.priority
                || (voice.priority === perIdVictim.priority && voice.startedAt < perIdVictim.startedAt)
            ) {
                perIdVictim = voice;
            }
        }
        if (
            !globalVictim
            || voice.priority < globalVictim.priority
            || (voice.priority === globalVictim.priority && voice.startedAt < globalVictim.startedAt)
        ) {
            globalVictim = voice;
        }
    }

    if (perIdCount >= MAX_VOICES_PER_SOUND_ID) {
        if (!perIdVictim || incomingPriority < perIdVictim.priority) {
            return false;
        }
        perIdVictim.stop(0.01);
    }

    if (mixer.activeVoices.size >= MAX_CONCURRENT_VOICES) {
        if (globalVictim === perIdVictim) {
            globalVictim = undefined;
            for (const voice of mixer.activeVoices) {
                if (voice.loop) continue;
                if (
                    !globalVictim
                    || voice.priority < globalVictim.priority
                    || (voice.priority === globalVictim.priority && voice.startedAt < globalVictim.startedAt)
                ) {
                    globalVictim = voice;
                }
            }
        }
        if (!globalVictim || incomingPriority < globalVictim.priority) {
            return false;
        }
        globalVictim.stop(0.01);
    }
    return true;
}

function playLoadedSound(params: {
    sound: Sound;
    id: string;
    loop: boolean;
    attenuation: number;
    pan: number;
    lowpassHz: number;
    dopplerRate?: number;
    proximityBoostDb?: number;
    hasPosition: boolean;
    isLocalPlayer?: boolean;
    spaceportOpen: boolean;
    masterVolume: number;
    loopingSounds: Map<string, Sound>;
    mixer: SoundMixerState;
}): void {
    const {
        sound,
        id,
        loop,
        attenuation,
        pan,
        lowpassHz,
        dopplerRate = 1,
        proximityBoostDb = 0,
        hasPosition,
        isLocalPlayer = false,
        spaceportOpen,
        masterVolume,
        loopingSounds,
        mixer,
    } = params;

    mixer.masterVolume = masterVolume;

    if (loop) {
        const existingLoop = mixer.loopingVoices.get(id);
        if (existingLoop) {
            // Only let an event-driven loop update raise spatial loudness, override via
            // placeless UI, or let the local player's own weapon reclaim a 1.0 tie so a
            // point-blank enemy weapon cannot pan or Doppler-shift the player's own beam.
            const shouldUpdate = !hasPosition
                || attenuation > existingLoop.currentAttenuation
                || (
                    attenuation === existingLoop.currentAttenuation
                    && isLocalPlayer
                    && !existingLoop.isLocalPlayer
                );
            if (shouldUpdate) {
                existingLoop.updateSpatial?.(attenuation, pan, lowpassHz, dopplerRate, isLocalPlayer);
            }
            return;
        }
        if (loopingSounds.has(id)) {
            return;
        }
    }

    const nowMs = Date.now();
    if (!loop && hasPosition) {
        const prev = mixer.lastPlayedWorldById.get(id);
        if (
            prev
            && nowMs >= prev.at
            && (nowMs - prev.at) < SOUND_DEDUPE_WINDOW_MS
            && attenuation < prev.attenuation * 1.35
        ) {
            return;
        }
    }

    const webAudio = extractWebAudioParts(sound);
    if (webAudio) {
        const { ctx } = webAudio;
        if (ctx.state === 'closed') {
            return;
        }
        if (ctx.state !== 'running') {
            // Never allocate/start Web Audio nodes on a suspended context: their clock is frozen,
            // so onended never fires and every queued voice would blast simultaneously on resume.
            void ctx.resume().catch(() => undefined);
            return;
        }
    }

    const priority = hasPosition ? attenuation : 2.0;
    if (!enforceVoiceBudget(mixer, id, priority, loop)) {
        return;
    }

    const markWorldPlayed = () => {
        if (!loop && hasPosition) {
            mixer.lastPlayedWorldById.set(id, { at: nowMs, attenuation });
        }
    };

    if (webAudio) {
        const { ctx, buffer } = webAudio;
        let source: AudioBufferSourceNode | undefined;
        let filterNode: BiquadFilterNode | undefined;
        let shelfNode: BiquadFilterNode | undefined;
        let pannerNode: StereoPannerNode | undefined;
        let gainNode: GainNode | undefined;
        let sendGainNode: GainNode | undefined;
        let voice: ActiveVoice | undefined;

        const cleanup = () => {
            if (voice) {
                mixer.activeVoices.delete(voice);
                if (mixer.loopingVoices.get(id) === voice) {
                    mixer.loopingVoices.delete(id);
                }
            }
            if (loopingSounds.get(id) === sound) {
                loopingSounds.delete(id);
            }
            try {
                source?.disconnect();
                filterNode?.disconnect();
                shelfNode?.disconnect();
                pannerNode?.disconnect();
                gainNode?.disconnect();
                sendGainNode?.disconnect();
            } catch {
                // Already disconnected
            }
        };

        try {
            mixer.activeContexts.add(ctx);
            const bus = getOrCreateSfxDspBus(ctx, masterVolume);
            source = ctx.createBufferSource();
            source.buffer = buffer;
            source.loop = loop;
            if (hasPosition) {
                if (loop) {
                    source.playbackRate.value = dopplerRate;
                } else {
                    const jitter = Math.abs(dopplerRate - 1) > 0.005
                        ? 0.98 + Math.random() * 0.04
                        : 0.96 + Math.random() * 0.08;
                    source.playbackRate.value = dopplerRate * jitter;
                }
            }

            gainNode = ctx.createGain();
            const nowAudio = ctx.currentTime;
            const safeAtten = Math.max(0, Math.min(1, attenuation));
            if (loop) {
                gainNode.gain.setValueAtTime(0.0001, nowAudio);
                gainNode.gain.linearRampToValueAtTime(safeAtten, nowAudio + 0.008);
            } else {
                gainNode.gain.setValueAtTime(safeAtten, nowAudio);
            }

            let head: AudioNode = source;
            if ((loop || lowpassHz < SOUND_LOWPASS_MAX_HZ - 100) && typeof ctx.createBiquadFilter === 'function') {
                filterNode = ctx.createBiquadFilter();
                filterNode.type = 'lowpass';
                filterNode.frequency.setValueAtTime(lowpassHz, nowAudio);
                filterNode.Q.setValueAtTime(0.7, nowAudio);
                head.connect(filterNode);
                head = filterNode;
            }

            if (!loop && proximityBoostDb > 0.25 && typeof ctx.createBiquadFilter === 'function') {
                const candidate = ctx.createBiquadFilter();
                if (candidate.gain && typeof candidate.gain.setValueAtTime === 'function') {
                    shelfNode = candidate;
                    shelfNode.type = 'lowshelf';
                    shelfNode.frequency.setValueAtTime(SOUND_PROXIMITY_SHELF_HZ, nowAudio);
                    shelfNode.gain.setValueAtTime(proximityBoostDb, nowAudio);
                    head.connect(shelfNode);
                    head = shelfNode;
                }
            }

            if ((loop || Math.abs(pan) > 0.01) && typeof ctx.createStereoPanner === 'function') {
                pannerNode = ctx.createStereoPanner();
                pannerNode.pan.setValueAtTime(pan, nowAudio);
                head.connect(pannerNode);
                head = pannerNode;
            }

            head.connect(gainNode);
            sendGainNode = connectVoiceToDspBus({
                ctx,
                bus,
                gainNode,
                id,
                attenuation: safeAtten,
                hasPosition,
                spaceportOpen,
                loop,
            });

            const activeSource = source;
            const activeGain = gainNode;
            const activePanner = pannerNode;
            const activeFilter = filterNode;
            let stopped = false;

            const createdVoice: ActiveVoice = {
                id,
                loop,
                hasPosition,
                priority,
                startedAt: nowMs,
                currentAttenuation: safeAtten,
                isLocalPlayer,
                stop(fadeSec = VOICE_FADE_OUT_S) {
                    if (stopped) return;
                    stopped = true;
                    mixer.activeVoices.delete(createdVoice);
                    if (mixer.loopingVoices.get(id) === createdVoice) {
                        mixer.loopingVoices.delete(id);
                    }
                    if (loopingSounds.get(id) === sound) {
                        loopingSounds.delete(id);
                    }
                    try {
                        const t = ctx.currentTime;
                        activeGain.gain.cancelScheduledValues(t);
                        activeGain.gain.setTargetAtTime(0, t, Math.max(0.002, fadeSec / 3));
                        activeSource.stop(t + Math.max(0.005, fadeSec));
                    } catch {
                        cleanup();
                    }
                },
                updateSpatial(
                    nextAtten: number,
                    nextPan: number,
                    nextLowpassHz: number,
                    nextDopplerRate = 1,
                    nextIsLocalPlayer?: boolean,
                ) {
                    if (stopped) return;
                    const clampedAtten = Math.max(0, Math.min(1, nextAtten));
                    createdVoice.currentAttenuation = clampedAtten;
                    if (nextIsLocalPlayer !== undefined) {
                        createdVoice.isLocalPlayer = nextIsLocalPlayer;
                    }
                    try {
                        const t = ctx.currentTime;
                        activeGain.gain.setTargetAtTime(
                            clampedAtten,
                            t,
                            LOOP_SMOOTH_TIME_CONSTANT_S,
                        );
                        activePanner?.pan.setTargetAtTime(nextPan, t, LOOP_SMOOTH_TIME_CONSTANT_S);
                        activeFilter?.frequency.setTargetAtTime(nextLowpassHz, t, LOOP_SMOOTH_TIME_CONSTANT_S);
                        if (typeof activeSource.playbackRate?.setTargetAtTime === 'function') {
                            activeSource.playbackRate.setTargetAtTime(
                                nextDopplerRate,
                                t,
                                LOOP_SMOOTH_TIME_CONSTANT_S,
                            );
                        } else if (activeSource.playbackRate) {
                            activeSource.playbackRate.value = nextDopplerRate;
                        }
                    } catch {
                        // Ignore closed context
                    }
                },
            };
            voice = createdVoice;
            activeSource.onended = cleanup;
            mixer.activeVoices.add(createdVoice);
            if (loop) {
                mixer.loopingVoices.set(id, createdVoice);
                loopingSounds.set(id, sound);
            }
            activeSource.start(nowAudio);
            markWorldPlayed();
        } catch (error) {
            cleanup();
            console.warn(`Unable to play sound ${id}`, error);
        }
        return;
    }

    const safeAtten = Math.max(0, Math.min(1, attenuation));
    const volume = masterVolume * safeAtten;
    if (!(sound as unknown as WebAudioSoundLike).media) {
        sound.volume = volume;
    }
    if (loop) {
        loopingSounds.set(id, sound);
    }

    let completed = false;
    let activeInstance: { volume?: number; stop?: () => void } | undefined;
    const applyFallbackVolume = (vol: number) => {
        if (activeInstance && 'volume' in activeInstance) {
            activeInstance.volume = vol;
        } else if (!(sound as unknown as WebAudioSoundLike).media) {
            sound.volume = vol;
        }
    };
    const fallbackVoice: ActiveVoice = {
        id,
        loop,
        hasPosition,
        priority,
        startedAt: nowMs,
        currentAttenuation: safeAtten,
        isLocalPlayer,
        stop() {
            try {
                if (activeInstance && typeof activeInstance.stop === 'function') {
                    activeInstance.stop();
                } else {
                    sound.stop?.();
                }
            } catch {
                // Mock sound may omit stop
            }
            complete();
        },
        updateSpatial(
            nextAtten: number,
            _nextPan: number,
            _nextLowpassHz: number,
            _nextDopplerRate = 1,
            nextIsLocalPlayer?: boolean,
        ) {
            if (completed) return;
            const clampedAtten = Math.max(0, Math.min(1, nextAtten));
            fallbackVoice.currentAttenuation = clampedAtten;
            if (nextIsLocalPlayer !== undefined) {
                fallbackVoice.isLocalPlayer = nextIsLocalPlayer;
            }
            applyFallbackVolume(mixer.masterVolume * clampedAtten);
        },
        syncMasterVolume(nextMasterVolume: number) {
            if (completed) return;
            applyFallbackVolume(nextMasterVolume * fallbackVoice.currentAttenuation);
        },
    };
    const complete = () => {
        if (completed) return;
        completed = true;
        mixer.activeVoices.delete(fallbackVoice);
        if (mixer.loopingVoices.get(id) === fallbackVoice) {
            mixer.loopingVoices.delete(id);
        }
        if (loopingSounds.get(id) === sound) {
            loopingSounds.delete(id);
        }
    };

    const attachInstance = (inst: unknown) => {
        if (!inst || typeof inst !== 'object') {
            return;
        }
        const mediaInst = inst as { volume?: number; stop?: () => void };
        if (completed) {
            try {
                mediaInst.stop?.();
            } catch {
                // Ignore late stop errors
            }
            return;
        }
        activeInstance = mediaInst;
        applyFallbackVolume(mixer.masterVolume * fallbackVoice.currentAttenuation);
    };

    try {
        mixer.activeVoices.add(fallbackVoice);
        if (loop) {
            mixer.loopingVoices.set(id, fallbackVoice);
        }
        const playback = sound.play({
            loop,
            volume,
            complete,
        });
        markWorldPlayed();
        if (playback instanceof Promise) {
            void playback.then(attachInstance).catch(error => {
                complete();
                console.warn(`Unable to play sound ${id}`, error);
            });
        } else {
            attachInstance(playback);
        }
    } catch (error) {
        complete();
        console.warn(`Unable to play sound ${id}`, error);
    }
}

function stopSoundById(
    id: string | undefined,
    loopingSounds: Map<string, Sound>,
    loadedSounds: Map<string, Sound>,
    pendingSounds: Map<string, Promise<Sound>>,
    mixer: SoundMixerState,
): void {
    if (id) {
        pendingSounds.delete(id);
        mixer.pendingSpecs.delete(id);
        mixer.weaponLoopLastSeen.delete(id);
        const loopVoice = mixer.loopingVoices.get(id);
        if (loopVoice) {
            loopVoice.stop();
        }
        for (const voice of [...mixer.activeVoices]) {
            if (voice.id === id) {
                voice.stop();
            }
        }
        if (!loopVoice) {
            loadedSounds.get(id)?.stop?.();
            loopingSounds.get(id)?.stop?.();
        }
        loopingSounds.delete(id);
    } else {
        pendingSounds.clear();
        mixer.pendingSpecs.clear();
        mixer.weaponLoopLastSeen.clear();
        for (const voice of [...mixer.activeVoices]) {
            voice.stop();
        }
        for (const sound of loopingSounds.values()) {
            sound.stop?.();
        }
        loopingSounds.clear();
        mixer.loopingVoices.clear();
    }
}

const SoundSystem = new System({
    name: 'SoundSystem',
    events: [SoundEvent],
    args: [SoundEvent, GameDataResource, LoopingSounds, LoadedSounds,
        PendingSounds, FailedSounds, VolumeResource, PlayerMovementQuery,
        SingletonComponent, SoundMixerResource, GetWorld] as const,
    step({ id, loop = false, stop = false, position, velocity, source }, gameData, loopingSounds, loadedSounds,
        pendingSounds, failedSounds, volumeResource, players, _singleton, mixer, world) {
        if (stop) {
            stopSoundById(id, loopingSounds, loadedSounds, pendingSounds, mixer);
            return;
        }
        if (failedSounds.has(id)) {
            return;
        }

        const player = players[0];
        const playerUuid = player?.[0];
        const liveMovement = player?.[2];
        if (liveMovement) {
            mixer.lastListenerPos = { x: liveMovement.position.x, y: liveMovement.position.y };
            mixer.lastListenerVel = { x: liveMovement.velocity.x, y: liveMovement.velocity.y };
        }
        const listener = liveMovement?.position ?? mixer.lastListenerPos;
        const listenerVel = liveMovement?.velocity ?? mixer.lastListenerVel;
        const hasPosition = position !== undefined;

        const spaceportOpen = isSpaceportOpen(world);
        if (hasPosition && spaceportOpen) {
            return;
        }

        let attenuation = 1;
        let pan = 0;
        let lowpassHz = SOUND_LOWPASS_MAX_HZ;
        let dopplerRate = 1;
        let proximityBoostDb = 0;
        let isLocalPlayer = false;
        if (hasPosition && listener) {
            const dist = soundDistance(position, listener);
            const isLocalPlayerSource = source !== undefined
                && playerUuid !== undefined
                && source === playerUuid;
            const isOtherShipWeapon = source !== undefined && !isLocalPlayerSource;
            isLocalPlayer = isLocalPlayerSource && dist <= SOUND_FULL_VOLUME_RADIUS;
            if (isLocalPlayer) {
                attenuation = 1;
                pan = 0;
                lowpassHz = SOUND_LOWPASS_MAX_HZ;
            } else {
                attenuation = worldSoundAttenuation(dist, isOtherShipWeapon);
                if (attenuation < SOUND_MIN_AUDIBLE_ATTENUATION) {
                    return;
                }
                pan = worldSoundPan(
                    position,
                    listener,
                    SOUND_STEREO_PAN_WIDTH,
                    SOUND_MAX_STEREO_PAN,
                );
                lowpassHz = worldSoundLowpassHz(dist);
            }
            if (velocity && listenerVel) {
                dopplerRate = worldSoundDopplerRate(position, velocity, listener, listenerVel);
            }
            if (HEAVY_EXPLOSION_SOUND_IDS.has(id) || HEAVY_WEAPON_SOUND_IDS.has(id)) {
                proximityBoostDb = proximityLowShelfGainDb(dist);
            }
        }

        const masterVolume = volumeResource.volume;
        if (masterVolume <= 0) {
            return;
        }

        const cachedSound = loadedSounds.get(id) ?? (gameData as GameData).data.Sound.getCached(id);
        if (cachedSound) {
            loadedSounds.set(id, cachedSound);
            playLoadedSound({
                sound: cachedSound,
                id,
                loop,
                attenuation,
                pan,
                lowpassHz,
                dopplerRate,
                proximityBoostDb,
                hasPosition,
                isLocalPlayer,
                spaceportOpen,
                masterVolume,
                loopingSounds,
                mixer,
            });
            return;
        }

        const existingSpec = mixer.pendingSpecs.get(id);
        if (existingSpec) {
            existingSpec.loop = existingSpec.loop || loop;
            const shouldOverwrite = !hasPosition
                || (
                    existingSpec.hasPosition
                    && (
                        attenuation > existingSpec.attenuation
                        || (
                            attenuation === existingSpec.attenuation
                            && isLocalPlayer
                            && !existingSpec.isLocalPlayer
                        )
                    )
                );
            if (shouldOverwrite) {
                existingSpec.attenuation = attenuation;
                existingSpec.pan = pan;
                existingSpec.lowpassHz = lowpassHz;
                existingSpec.dopplerRate = dopplerRate;
                existingSpec.proximityBoostDb = proximityBoostDb;
                existingSpec.hasPosition = existingSpec.hasPosition && hasPosition;
                existingSpec.isLocalPlayer = isLocalPlayer;
            }
            existingSpec.requestedAt = Date.now();
            return;
        }

        const request = (gameData as GameData).data.Sound.get(id);
        pendingSounds.set(id, request);
        const spec: PendingPlaySpec = {
            request,
            loop,
            attenuation,
            pan,
            lowpassHz,
            dopplerRate,
            proximityBoostDb,
            hasPosition,
            isLocalPlayer,
            requestedAt: Date.now(),
        };
        mixer.pendingSpecs.set(id, spec);

        void request.then(sound => {
            if (!sound) {
                failedSounds.add(id);
                return;
            }
            loadedSounds.set(id, sound);
            if (pendingSounds.get(id) !== request || mixer.pendingSpecs.get(id) !== spec) {
                return;
            }
            if (!spec.loop && Date.now() - spec.requestedAt > SOUND_COLD_LOAD_MAX_AGE_MS) {
                return;
            }
            const currentMasterVolume = world.resources.get(VolumeResource)?.volume ?? volumeResource.volume;
            const nowSpaceportOpen = isSpaceportOpen(world);
            if (currentMasterVolume <= 0 || (spec.hasPosition && nowSpaceportOpen)) {
                return;
            }
            playLoadedSound({
                sound,
                id,
                loop: spec.loop,
                attenuation: spec.attenuation,
                pan: spec.pan,
                lowpassHz: spec.lowpassHz,
                dopplerRate: spec.dopplerRate,
                proximityBoostDb: spec.proximityBoostDb,
                hasPosition: spec.hasPosition,
                isLocalPlayer: spec.isLocalPlayer,
                spaceportOpen: nowSpaceportOpen,
                masterVolume: currentMasterVolume,
                loopingSounds,
                mixer,
            });
        }).catch(() => {
            failedSounds.add(id);
        }).finally(() => {
            if (pendingSounds.get(id) === request) {
                pendingSounds.delete(id);
            }
            if (mixer.pendingSpecs.get(id) === spec) {
                mixer.pendingSpecs.delete(id);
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

const VOLUME_KEY_STEP_PERCENT = 5;

const VolumeControlSystem = new System({
    name: 'VolumeControlSystem',
    events: [EcsControlEvent],
    args: [
        EcsControlEvent,
        VolumeResource,
        SoundMixerResource,
        Optional(CommStatusBarResource),
        Optional(TimeResource),
        SingletonComponent,
    ] as const,
    step(events, volume, mixer, commBar, time) {
        let deltaPercent = 0;
        for (const event of events) {
            if (event.state === false) {
                continue;
            }
            if (event.action === 'volumeUp') {
                deltaPercent += VOLUME_KEY_STEP_PERCENT;
            } else if (event.action === 'volumeDown') {
                deltaPercent -= VOLUME_KEY_STEP_PERCENT;
            }
        }

        if (deltaPercent === 0) {
            return;
        }

        const nextPercent = Math.min(
            100,
            Math.max(0, masterVolumeToSliderPercent(volume.volume) + deltaPercent),
        );
        volume.volume = setMasterVolume(sliderPercentToMasterVolume(nextPercent));
        mixer.masterVolume = volume.volume;
        syncSfxDspMasterVolume(mixer.activeContexts, volume.volume);
        commBar?.showNotice(
            `Master Volume: ${nextPercent}%`,
            time?.time ?? Date.now(),
            1_500,
            COMM_COLOR_NOTICE,
        );
    }
});

export function stopHyperjumpSounds(world?: { resources: { get: (res: any) => any } }): void {
    const loaded = world?.resources?.get(LoadedSounds);
    const looping = world?.resources?.get(LoopingSounds);
    const pending = world?.resources?.get(PendingSounds);
    const mixer = world?.resources?.get(SoundMixerResource) as SoundMixerState | undefined;
    for (const id of ['nova:128', 'nova:130']) {
        if (mixer && loaded && looping && pending) {
            stopSoundById(id, looping, loaded, pending, mixer);
        } else {
            loaded?.get(id)?.stop?.();
            looping?.get(id)?.stop?.();
            looping?.delete(id);
        }
    }
}

const nearestLoopPosScratch = new Map<string, {
    dist: number;
    attenuation: number;
    isLocalPlayer: boolean;
    x: number;
    y: number;
    vx: number;
    vy: number;
}>();

const LoopingSoundTrackerSystem = new System({
    name: 'LoopingSoundTrackerSystem',
    args: [
        SingletonComponent,
        LoopingBeamsQuery,
        LoopingProjectilesQuery,
        PlayerMovementQuery,
        Entities,
        GameDataResource,
        LoopingSounds,
        LoadedSounds,
        PendingSounds,
        FailedSounds,
        VolumeResource,
        SoundMixerResource,
        GetWorld,
    ] as const,
    step(
        _singleton,
        beams,
        projectiles,
        players,
        entities,
        gameData,
        loopingSounds,
        loadedSounds,
        pendingSounds,
        failedSounds,
        volumeResource,
        mixer,
        world,
    ) {
        const player = players[0];
        const playerUuid = player?.[0];
        const liveMovement = player?.[2];
        if (liveMovement) {
            mixer.lastListenerPos = { x: liveMovement.position.x, y: liveMovement.position.y };
            mixer.lastListenerVel = { x: liveMovement.velocity.x, y: liveMovement.velocity.y };
        }
        const listener = liveMovement?.position ?? mixer.lastListenerPos;
        const listenerVel = liveMovement?.velocity ?? mixer.lastListenerVel;
        if (
            beams.length === 0
            && projectiles.length === 0
            && mixer.weaponLoopLastSeen.size === 0
            && mixer.loopingVoices.size === 0
        ) {
            return;
        }

        mixer.masterVolume = volumeResource.volume;
        const spaceportOpen = isSpaceportOpen(world);
        if (spaceportOpen) {
            for (const voice of [...mixer.loopingVoices.values()]) {
                if (voice.hasPosition) {
                    voice.stop();
                }
            }
        }
        const now = Date.now();
        nearestLoopPosScratch.clear();

        const considerEmitter = (
            soundId: string | undefined,
            loopSound: boolean | undefined,
            pos: { x: number; y: number },
            vel: { x: number; y: number },
            emitterSource: string | undefined,
        ) => {
            if (!soundId || !loopSound) return;
            const dist = listener ? soundDistance(pos, listener) : 0;
            const isLocalPlayerSource = emitterSource !== undefined
                && playerUuid !== undefined
                && emitterSource === playerUuid;
            const isLocalPlayer = isLocalPlayerSource && dist <= SOUND_FULL_VOLUME_RADIUS;
            const isOtherShipWeapon = emitterSource !== undefined && !isLocalPlayerSource;
            const attenuation = spaceportOpen
                ? 0
                : isLocalPlayer
                    ? 1
                    : worldSoundAttenuation(dist, isOtherShipWeapon);
            const prev = nearestLoopPosScratch.get(soundId);
            const beatsPrev = !prev
                || attenuation > prev.attenuation
                || (
                    attenuation === prev.attenuation
                    && (
                        (isLocalPlayer && !prev.isLocalPlayer)
                        || (isLocalPlayer === prev.isLocalPlayer && dist < prev.dist)
                    )
                );
            if (beatsPrev) {
                nearestLoopPosScratch.set(soundId, {
                    dist,
                    attenuation,
                    isLocalPlayer,
                    x: pos.x,
                    y: pos.y,
                    vx: vel.x,
                    vy: vel.y,
                });
            }
        };

        for (let i = 0; i < beams.length; i++) {
            const [bData, mov, source, owner] = beams[i]!;
            const emitterSource = source ?? owner?.owner;
            const emitterVel = (emitterSource
                ? entities.get(emitterSource)?.components.get(MovementStateComponent)?.velocity
                : undefined) ?? mov.velocity;
            considerEmitter(bData.sound, bData.loopSound, mov.position, emitterVel, emitterSource);
        }
        for (let i = 0; i < projectiles.length; i++) {
            const [pData, mov, source, owner] = projectiles[i]!;
            const emitterSource = source ?? owner?.owner;
            considerEmitter(pData.sound, pData.loopSound, mov.position, mov.velocity, emitterSource);
        }

        for (const [soundId, nearest] of nearestLoopPosScratch) {
            mixer.weaponLoopLastSeen.set(soundId, now);
            const attenuation = nearest.attenuation;
            const existing = mixer.loopingVoices.get(soundId);
            if (attenuation < SOUND_MIN_AUDIBLE_ATTENUATION || volumeResource.volume <= 0) {
                if (existing) {
                    existing.stop();
                }
                continue;
            }
            const pan = nearest.isLocalPlayer || !listener
                ? 0
                : worldSoundPan(
                    nearest,
                    listener,
                    SOUND_STEREO_PAN_WIDTH,
                    SOUND_MAX_STEREO_PAN,
                );
            const lowpassHz = nearest.isLocalPlayer
                ? SOUND_LOWPASS_MAX_HZ
                : worldSoundLowpassHz(nearest.dist);
            const dopplerRate = listener && listenerVel
                ? worldSoundDopplerRate(
                    nearest,
                    { x: nearest.vx, y: nearest.vy },
                    listener,
                    listenerVel,
                )
                : 1;
            if (existing) {
                existing.updateSpatial?.(attenuation, pan, lowpassHz, dopplerRate, nearest.isLocalPlayer);
            } else if (!failedSounds.has(soundId)) {
                const cached = loadedSounds.get(soundId) ?? (gameData as GameData).data.Sound.getCached(soundId);
                if (cached) {
                    loadedSounds.set(soundId, cached);
                    playLoadedSound({
                        sound: cached,
                        id: soundId,
                        loop: true,
                        attenuation,
                        pan,
                        lowpassHz,
                        dopplerRate,
                        hasPosition: true,
                        isLocalPlayer: nearest.isLocalPlayer,
                        spaceportOpen,
                        masterVolume: volumeResource.volume,
                        loopingSounds,
                        mixer,
                    });
                } else if (
                    !pendingSounds.has(soundId)
                    && typeof (gameData as GameData).data.Sound.get === 'function'
                ) {
                    // Weapon spawned outside audible range and moved closer before its loop asset was cached.
                    const request = (gameData as GameData).data.Sound.get(soundId);
                    pendingSounds.set(soundId, request);
                    void request.then(sound => {
                        if (!sound) {
                            failedSounds.add(soundId);
                            return;
                        }
                        loadedSounds.set(soundId, sound);
                    }).catch(() => {
                        failedSounds.add(soundId);
                    }).finally(() => {
                        if (pendingSounds.get(soundId) === request) {
                            pendingSounds.delete(soundId);
                        }
                    });
                }
            }
        }

        for (const [soundId, lastSeen] of [...mixer.weaponLoopLastSeen]) {
            if (nearestLoopPosScratch.has(soundId)) {
                continue;
            }
            if (now - lastSeen > 120) {
                stopSoundById(soundId, loopingSounds, loadedSounds, pendingSounds, mixer);
            }
        }
    },
});

/**
 * Triggers the WebAudio EMP hull-muffle low-pass sweep when the local pilot's
 * weapons become jammed by an orbital sentry EMP pulse (or torpedo).
 */
export const EmpAudioMuffleSystem = new System({
    name: 'EmpAudioMuffleSystem',
    args: [PlayerShipSelector, Optional(ArenaProtectionComponent), SoundMixerResource] as const,
    step(_player, protection, mixer) {
        const jammedSec = protection?.weaponsJammedSec ?? 0;
        const isJammed = jammedSec > 0;
        if (isJammed && !mixer.wasEmpJammed) {
            for (const ctx of mixer.activeContexts) {
                triggerEmpAudioMuffle(ctx, jammedSec);
            }
        }
        mixer.wasEmpJammed = isJammed;
    },
});

const SOLAR_AUDIO_OUTER_RADIUS = MEGA_STAR_CORONA_RADIUS + 420;
const SOLAR_AUDIO_INNER_RADIUS = 320;

/**
 * Drives the subtle procedural WebAudio spatial bed (hull speed harmonic hum,
 * solar corona proximity rumble, and docked Spaceport hangar murmur) across
 * active running AudioContexts without creating any external audio requests.
 */
export const AmbientSpaceAudioSystem = new System({
    name: 'AmbientSpaceAudioSystem',
    args: [
        SingletonComponent,
        PlayerAmbientQuery,
        SoundMixerResource,
        VolumeResource,
        Optional(RealmModeResource),
        GetWorld,
    ] as const,
    step(_singleton, players, mixer, volumeResource, realmMode, world) {
        if (mixer.activeContexts.size === 0) {
            return;
        }
        const spaceportOpen = isSpaceportOpen(world);
        const player = players[0];
        const playerPresent = Boolean(player);
        let speedRatio = 0;
        let solarProximity = 0;
        let isVellos = false;
        if (player) {
            const [, mov, ship, physics] = player;
            const maxVel = Math.max(200, physics?.maxVelocity ?? 400);
            const speed = Math.hypot(mov.velocity.x, mov.velocity.y);
            speedRatio = Math.max(0, Math.min(1, speed / maxVel));
            isVellos = isVellosHullId(ship?.id);
            if (isFfaMegaRealmMode(realmMode)) {
                const sunDist = Math.hypot(mov.position.x, mov.position.y);
                if (sunDist < SOLAR_AUDIO_OUTER_RADIUS) {
                    solarProximity = Math.max(
                        0,
                        Math.min(
                            1,
                            (SOLAR_AUDIO_OUTER_RADIUS - sunDist)
                                / (SOLAR_AUDIO_OUTER_RADIUS - SOLAR_AUDIO_INNER_RADIUS),
                        ),
                    );
                }
            }
        }
        const masterVol = volumeResource.volume;
        if (masterVol <= 0) {
            syncSfxDspMasterVolume(mixer.activeContexts, 0);
            for (const ctx of mixer.activeContexts) {
                disposeAmbientSpaceAudio(ctx);
            }
            return;
        }
        for (const ctx of mixer.activeContexts) {
            if (ctx.state !== 'running') {
                continue;
            }
            const bus = getOrCreateSfxDspBus(ctx, masterVol);
            const ambient = getOrCreateAmbientSpaceAudio(ctx, bus);
            ambient?.update({
                speedRatio,
                solarProximity,
                isVellos,
                spaceportOpen,
                playerPresent,
            });
        }
    },
});

/**
 * Plays a crisp EV Nova UI tick (`nova:152`) whenever the pilot manually cycles
 * or resets their active secondary weapon (`W` / `Alt+W` / `S`).
 */
export const SecondaryCycleSoundSystem = new System({
    name: 'SecondaryCycleSoundSystem',
    events: [ChangeSecondaryEvent],
    args: [ChangeSecondaryEvent, Emit, SingletonComponent] as const,
    step(active, emit) {
        if (active.manual) {
            emit(SoundEvent, { id: 'nova:152' });
        }
    },
});

export const SoundPlugin: Plugin = {
    name: 'SoundPlugin',
    build(world: World) {
        const volumeResource = { volume: getMasterVolume() };
        const mixer: SoundMixerState = {
            activeVoices: new Set(),
            loopingVoices: new Map(),
            lastPlayedWorldById: new Map(),
            pendingSpecs: new Map(),
            activeContexts: new Set(),
            weaponLoopLastSeen: new Map(),
            masterVolume: volumeResource.volume,
            wasEmpJammed: false,
        };
        const loadedSounds = new Map<string, Sound>();
        mixer.unsubscribeMasterVolume = onMasterVolumeChange(nextVol => {
            const currentVol = world.resources.get(VolumeResource);
            if (currentVol) {
                currentVol.volume = nextVol;
            }
            mixer.masterVolume = nextVol;
            syncSfxDspMasterVolume(mixer.activeContexts, nextVol);
            for (const voice of mixer.activeVoices) {
                voice.syncMasterVolume?.(nextVol);
            }
            for (const [soundId, sound] of loadedSounds.entries()) {
                if (!(sound as unknown as WebAudioSoundLike).media) {
                    const loopVoice = mixer.loopingVoices.get(soundId);
                    sound.volume = loopVoice ? nextVol * loopVoice.currentAttenuation : nextVol;
                }
            }
        });

        world.resources.set(LoopingSounds, new Map());
        world.resources.set(LoadedSounds, loadedSounds);
        world.resources.set(PendingSounds, new Map());
        world.resources.set(FailedSounds, new Set());
        world.resources.set(VolumeResource, volumeResource);
        world.resources.set(SoundMixerResource, mixer);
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
        world.addSystem(LoopingSoundTrackerSystem);
        world.addSystem(AmbientSpaceAudioSystem);
        world.addSystem(VolumeControlSystem);
        world.addSystem(TargetSelectionSoundSystem);
        world.addSystem(SecondaryCycleSoundSystem);
        world.addSystem(EmpAudioMuffleSystem);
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
    remove(world: World) {
        const mixer = world.resources.get(SoundMixerResource);
        const loopingSounds = world.resources.get(LoopingSounds);
        const loadedSounds = world.resources.get(LoadedSounds);
        const pendingSounds = world.resources.get(PendingSounds);
        if (mixer && loopingSounds && loadedSounds && pendingSounds) {
            stopSoundById(undefined, loopingSounds, loadedSounds, pendingSounds, mixer);
            for (const ctx of mixer.activeContexts) {
                disposeAmbientSpaceAudio(ctx);
            }
            mixer.activeContexts.clear();
            mixer.unsubscribeMasterVolume?.();
        } else if (loopingSounds) {
            for (const sound of loopingSounds.values()) {
                sound.stop?.();
            }
        }
        world.removeSystem(SoundSystem);
        world.removeSystem(LoopingSoundTrackerSystem);
        world.removeSystem(AmbientSpaceAudioSystem);
        world.removeSystem(VolumeControlSystem);
        world.removeSystem(TargetSelectionSoundSystem);
        world.removeSystem(SecondaryCycleSoundSystem);
        world.removeSystem(EmpAudioMuffleSystem);
        world.removeSystem(IncomingMissileWarningSystem);
        world.removeSystem(TargetedWarningSystem);
        world.removeSystem(ShipCrisisSoundSystem);
        world.removeSystem(LowShieldWarningSystem);
        world.removeSystem(CriticalHullWarningSystem);
        world.removeSystem(MissileLockToneSystem);
        world.removeSystem(LandingSoundRequestSystem);
        world.removeSystem(LandingSoundResultSystem);
        world.removeSystem(StellarSoundSystem);
        world.resources.delete(SoundMixerResource);
        world.resources.delete(VolumeResource);
        world.resources.delete(StellarSoundStateResource);
        world.resources.delete(IncomingMissileStateResource);
        world.resources.delete(TargetedByStateResource);
        world.resources.delete(FailedSounds);
        world.resources.delete(PendingSounds);
        world.resources.delete(LoadedSounds);
        world.resources.delete(LoopingSounds);
    }
}

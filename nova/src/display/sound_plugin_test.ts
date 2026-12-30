import 'jasmine';
import { Entity } from 'nova_ecs/entity';
import { World } from 'nova_ecs/world';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { EmitFunction } from 'nova_ecs/arg_types';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { MovementState } from 'nova_ecs/plugins/movement_plugin';
import {
    SoundPlugin,
    VolumeResource,
    IncomingMissileWarningSystem,
    createIncomingMissileState,
    LowShieldWarningSystem,
    CriticalHullWarningSystem,
    LandingSoundRequestSystem,
    StellarSoundSystem,
    TargetSelectionSoundSystem,
    TARGETED_SAME_SHIP_COOLDOWN_MS,
    TARGETED_WARNING_COOLDOWN_MS,
    MAX_CONCURRENT_VOICES,
    MAX_VOICES_PER_SOUND_ID,
    SOUND_COLD_LOAD_MAX_AGE_MS,
    SOUND_DEDUPE_WINDOW_MS,
    newTargeters,
} from './sound_plugin';
import { BeamDataComponent } from '../nova_plugin/beam_plugin';
import { OwnerComponent, SourceComponent } from '../nova_plugin/fire_weapon_plugin';
import { getMasterVolume, setMasterVolume } from './music';
import {
    INCOMING_MISSILE_SOUND_ID,
    SoundEvent,
    STELLAR_DOCKING_SOUND_ID,
    STELLAR_DEPARTURE_SOUND_ID,
    TARGET_SELECTION_SOUND_ID,
    TARGETED_WARNING_SOUND_ID,
} from '../nova_plugin/sound_event';
import {
    distanceAttenuation,
    SOUND_LOWPASS_MAX_HZ,
    SOUND_LOWPASS_MIN_HZ,
    SOUND_LOWPASS_START_RADIUS,
    SOUND_MAX_STEREO_PAN,
    SOUND_STEREO_PAN_WIDTH,
    soundDistance,
    worldSoundAttenuation,
    worldSoundLowpassHz,
    worldSoundPan,
    worldSoundVolume,
} from './sound_attenuation';
import {
    getDefaultBeamWeaponData,
    getDefaultProjectileWeaponData,
} from 'novadatainterface/WeaponData';

function soundCollector() {
    const sounds: string[] = [];
    const emit: EmitFunction = (event, data) => {
        if ((event as unknown) === SoundEvent) {
            sounds.push((data as { id: string }).id);
        }
    };
    return {sounds, emit};
}

function movement(
    x: number,
    y: number,
    velocityX: number,
    velocityY: number,
): MovementState {
    return {
        position: new Position(x, y),
        velocity: new Vector(velocityX, velocityY),
        rotation: new Angle(0),
        turning: 0,
        turnBack: false,
        accelerating: 0,
    };
}

describe('queued world sound snapshots', () => {
    it('snapshots a payload including loop metadata before notifying subscribers', () => {
        const world = new World('sound-snapshot');
        const payload = {
            id: 'nova:302', loop: true, position: { x: 25, y: -50 },
        };
        const { proxy: revocablePayload, revoke } = Proxy.revocable(payload, {});
        let received: typeof payload | undefined;
        world.events.get(SoundEvent).subscribe(data => {
            expect(data).not.toBe(revocablePayload);
            expect(data.position).not.toBe(payload.position);
            received = data as typeof payload;
        });
        SoundEvent.emit(world.emit.bind(world), revocablePayload);
        payload.id = 'nova:150';
        payload.loop = false;
        payload.position.x = 9_000;
        revoke();
        world.step();
        expect(received).toEqual({
            id: 'nova:302', loop: true, position: { x: 25, y: -50 },
        });
    });

    it('preserves placeless sounds and isolates ordinary mutable positions', () => {
        const world = new World('sound-values');
        const received: unknown[] = [];
        world.events.get(SoundEvent).subscribe(data => received.push(data));
        const position = { x: 100, y: 200 };
        SoundEvent.emit(world.emit.bind(world), { id: 'world', loop: false, position });
        SoundEvent.emit(world.emit.bind(world), { id: 'ui' });
        position.y = 5_000;
        world.step();
        expect(received).toEqual([
            { id: 'world', loop: false, position: { x: 100, y: 200 } },
            { id: 'ui' },
        ]);
    });

    it('plays a forwarded asteroid impact after its movement proxy is revoked', async () => {
        const source = new World('sound-source');
        const listener = new World('sound-listener');
        const play = jasmine.createSpy('play');
        const sound = { volume: 0, play };
        listener.resources.set(GameDataResource, {
            data: { Sound: { getCached: () => sound } },
        } as never);
        await listener.addPlugin(SoundPlugin);
        listener.resources.set(VolumeResource, { volume: 0.8 });
        listener.entities.set('player', new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, movement(0, 0, 0, 0)));
        source.events.get(SoundEvent).subscribe(data => listener.emit(SoundEvent, data));

        const mov = movement(1_500, 0, 100, 0);
        const { proxy: revocablePos, revoke } = Proxy.revocable(mov.position, {});
        SoundEvent.emit(source.emit.bind(source), { id: 'nova:302', position: revocablePos });
        (mov.position as { x: number }).x = 5_000;
        revoke();
        expect(() => revocablePos.x).toThrow();
        source.step();
        listener.step();

        expect(play).toHaveBeenCalledTimes(1);
        expect(sound.volume).toBeCloseTo(0.8 * distanceAttenuation(1_500), 4);
    });
});

describe('browser sound effects', () => {
    it('plays a sound when a target is selected', () => {
        const {sounds, emit} = soundCollector();

        TargetSelectionSoundSystem.step(
            {target: 'hostile'}, emit, undefined);

        expect(sounds).toEqual([TARGET_SELECTION_SOUND_ID]);
    });

    it('warns once for an inbound guided missile', () => {
        const {sounds, emit} = soundCollector();
        const projectileData = getDefaultProjectileWeaponData();
        projectileData.guidance = 'guided';
        const projectiles = [[
            'missile',
            {id: projectileData.id},
            projectileData,
            {target: 'player'},
            {owner: 'hostile'},
            movement(100, 0, -10, 0),
            undefined,
        ]];
        const players = [['player', undefined, movement(0, 0, 0, 0)]];
        const state = createIncomingMissileState();

        IncomingMissileWarningSystem.step(
            projectiles as never, players as never, state, emit, undefined, undefined);
        IncomingMissileWarningSystem.step(
            projectiles as never, players as never, state, emit, undefined, undefined);

        expect(sounds).toEqual([INCOMING_MISSILE_SOUND_ID]);
    });

    it('debounces a multi-missile salvo, caps follow-up pings at 2 spaced >= 1600ms, and resets after salvo clears', () => {
        const { sounds, emit } = soundCollector();
        const projectileData = getDefaultProjectileWeaponData();
        projectileData.guidance = 'guided';
        const makeMissile = (id: string, x: number) => [
            id,
            { id: projectileData.id },
            projectileData,
            { target: 'player' },
            { owner: 'hostile' },
            movement(x, 0, -120, 0),
            undefined,
        ];
        const players = [['player', undefined, movement(0, 0, 0, 0)]];
        const state = createIncomingMissileState();

        // 4 missiles launch within 300ms -> MUST produce only 1 salvo alert (no stacked beeps!)
        const m1 = makeMissile('m1', 500);
        const m2 = makeMissile('m2', 520);
        const m3 = makeMissile('m3', 540);
        const m4 = makeMissile('m4', 560);
        IncomingMissileWarningSystem.step([m1] as never, players as never, state, emit, undefined, { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        IncomingMissileWarningSystem.step([m1, m2] as never, players as never, state, emit, undefined, { time: 1_100, delta_ms: 16, delta_s: 0.016, frame: 2 });
        IncomingMissileWarningSystem.step([m1, m2, m3, m4] as never, players as never, state, emit, undefined, { time: 1_300, delta_ms: 16, delta_s: 0.016, frame: 3 });
        expect(sounds.length).toBe(1);

        // 500ms later (too soon for >= 1600ms follow-up) -> still 1
        IncomingMissileWarningSystem.step([m1, m2, m3, m4] as never, players as never, state, emit, undefined, { time: 1_800, delta_ms: 16, delta_s: 0.016, frame: 4 });
        expect(sounds.length).toBe(1);

        // Follow-up ping #1 after >= 2.2s
        IncomingMissileWarningSystem.step([m1, m2, m3, m4] as never, players as never, state, emit, undefined, { time: 3_300, delta_ms: 16, delta_s: 0.016, frame: 5 });
        expect(sounds.length).toBe(2);

        // Follow-up ping #2 after another >= 2.2s
        IncomingMissileWarningSystem.step([m1, m2, m3, m4] as never, players as never, state, emit, undefined, { time: 5_600, delta_ms: 16, delta_s: 0.016, frame: 6 });
        expect(sounds.length).toBe(3);

        // Further steps while same salvo persists -> quiet (capped at 2 follow-ups!)
        IncomingMissileWarningSystem.step([m1, m2, m3, m4] as never, players as never, state, emit, undefined, { time: 9_000, delta_ms: 16, delta_s: 0.016, frame: 7 });
        IncomingMissileWarningSystem.step([m1, m2, m3, m4] as never, players as never, state, emit, undefined, { time: 13_000, delta_ms: 16, delta_s: 0.016, frame: 8 });
        expect(sounds.length).toBe(3);

        // Salvo clears, then a genuinely new missile wave arrives within 1.8s -> emits 1 fresh warning immediately
        IncomingMissileWarningSystem.step([] as never, players as never, state, emit, undefined, { time: 13_500, delta_ms: 16, delta_s: 0.016, frame: 9 });
        const m5 = makeMissile('m5', 600);
        IncomingMissileWarningSystem.step([m5] as never, players as never, state, emit, undefined, { time: 14_000, delta_ms: 16, delta_s: 0.016, frame: 10 });
        expect(sounds.length).toBe(4);

        // Even if the second salvo clears right away and a third salvo fires 400ms later (< 1800ms),
        // resetting lastWaveWarnAt on clear guarantees the new salvo is never suppressed!
        IncomingMissileWarningSystem.step([] as never, players as never, state, emit, undefined, { time: 14_200, delta_ms: 16, delta_s: 0.016, frame: 11 });
        const m6 = makeMissile('m6', 580);
        IncomingMissileWarningSystem.step([m6] as never, players as never, state, emit, undefined, { time: 14_400, delta_ms: 16, delta_s: 0.016, frame: 12 });
        expect(sounds.length).toBe(5);
    });

    it('does not warn for a guided projectile moving away from the player', () => {
        const {sounds, emit} = soundCollector();
        const projectileData = getDefaultProjectileWeaponData();
        projectileData.guidance = 'guided';
        const projectiles = [[
            'missile',
            {id: projectileData.id},
            projectileData,
            {target: 'player'},
            {owner: 'hostile'},
            movement(100, 0, 10, 0),
            undefined,
        ]];
        const players = [['player', undefined, movement(0, 0, 0, 0)]];

        IncomingMissileWarningSystem.step(
            projectiles as never, players as never, createIncomingMissileState(), emit, undefined, undefined);

        expect(sounds).toEqual([]);
    });

    it('emits low shield warning chime nova:153 when shields drop to 25% or below', () => {
        const { sounds, emit } = soundCollector();
        const time = { time: 1000, delta_ms: 16, delta_s: 0.016, frame: 1 };

        // Healthy shield (50%) -> no sound
        const shieldHealthy = { current: 50, max: 100, recharge: 1 };
        LowShieldWarningSystem.step(undefined, shieldHealthy as never, time, emit);
        expect(sounds).toEqual([]);

        // Depleted shield (0%) -> no sound (warning is for impending breach)
        const shieldZero = { current: 0, max: 100, recharge: 1 };
        LowShieldWarningSystem.step(undefined, shieldZero as never, time, emit);
        expect(sounds).toEqual([]);

        // Low shield (25%) -> warning chime
        const shieldLow = { current: 25, max: 100, recharge: 1 };
        LowShieldWarningSystem.step(undefined, shieldLow as never, time, emit);
        expect(sounds).toEqual(['nova:153']);

        // Immediately following step before cooldown -> throttled
        LowShieldWarningSystem.step(undefined, shieldLow as never, { ...time, time: 2000 }, emit);
        expect(sounds).toEqual(['nova:153']);

        // After cooldown (1800ms) -> emits warning chime again
        LowShieldWarningSystem.step(undefined, shieldLow as never, { ...time, time: 2900 }, emit);
        expect(sounds).toEqual(['nova:153', 'nova:153']);
    });

    it('emits critical hull breach alarm nova:152 when shields are depleted and armor is at 35% or below, but skips armorless hulls', () => {
        const { sounds, emit } = soundCollector();
        const time = { time: 1000, delta_ms: 16, delta_s: 0.016, frame: 1 };

        // Armorless pure-shield Vell-os hull (armor.max <= 1) -> NEVER triggers hull alarm
        const shieldDown = { current: 0, max: 100 };
        const vellosArmor = { current: 0.2, max: 1 };
        CriticalHullWarningSystem.step(undefined, vellosArmor as never, shieldDown as never, time, emit);
        expect(sounds).toEqual([]);

        // Shields up (50) and low armor (20) -> no alarm (shield bubble still intact)
        const shieldUp = { current: 50, max: 100 };
        const armorLow = { current: 20, max: 100 };
        CriticalHullWarningSystem.step(undefined, armorLow as never, shieldUp as never, time, emit);
        expect(sounds).toEqual([]);

        // Shields down (0) but armor healthy (50) -> no alarm
        const armorHealthy = { current: 50, max: 100 };
        CriticalHullWarningSystem.step(undefined, armorHealthy as never, shieldDown as never, time, emit);
        expect(sounds).toEqual([]);

        // Shields down (0) and critical armor (35) -> critical hull breach siren
        CriticalHullWarningSystem.step(undefined, armorLow as never, shieldDown as never, time, emit);
        expect(sounds).toEqual(['nova:152']);

        // Immediately following step before cooldown -> throttled
        CriticalHullWarningSystem.step(undefined, armorLow as never, shieldDown as never, { ...time, time: 1500 }, emit);
        expect(sounds).toEqual(['nova:152']);

        // After cooldown (1200ms) -> emits siren again
        CriticalHullWarningSystem.step(undefined, armorLow as never, shieldDown as never, { ...time, time: 2300 }, emit);
        expect(sounds).toEqual(['nova:152', 'nova:152']);
    });

    it('uses the retail airlock sound on docking and departure', () => {
        const {sounds, emit} = soundCollector();
        const state = {
            pendingLanding: false,
            awaitingDeparture: false,
            playerWasPresent: true,
        };

        LandingSoundRequestSystem.step(
            {id: 'nova:128', uuid: 'player'}, state, undefined);
        StellarSoundSystem.step([], state, emit, undefined);
        StellarSoundSystem.step([], state, emit, undefined);
        StellarSoundSystem.step([[undefined]], state, emit, undefined);

        expect(sounds).toEqual([
            STELLAR_DOCKING_SOUND_ID,
            STELLAR_DEPARTURE_SOUND_ID,
        ]);
    });
});

describe('world sound attenuation', () => {
    it('keeps your own ship and immediate vicinity at full volume', () => {
        const here = new Position(1_000, -2_000);
        expect(worldSoundVolume(1, here, here)).toBe(1);
        expect(worldSoundVolume(1, new Position(1_200, -2_000), here)).toBe(1);
    });

    it('softens distant combat smoothly with curved rolloff and silences past 2400u', () => {
        const player = new Position(0, 0);
        expect(worldSoundVolume(1, new Position(2_400, 0), player)).toBe(0);
        expect(worldSoundVolume(1, new Position(5_000, 0), player)).toBe(0);
        const midRange = worldSoundVolume(1, new Position(750, 0), player);
        expect(midRange).toBeCloseTo(0.447, 2);
        const farRange = worldSoundVolume(1, new Position(1_400, 0), player);
        expect(farRange).toBeCloseTo(0.110, 2);
        expect(farRange).toBeLessThan(midRange);
    });

    it('scales the master volume rather than replacing it', () => {
        const quiet = worldSoundVolume(0.5, new Position(1_000, 0),
            new Position(0, 0));
        expect(quiet).toBeCloseTo(0.5 * distanceAttenuation(1_000), 4);
    });

    it('leaves a placeless sound alone', () => {
        // UI beeps and cockpit warnings have no position in the world.
        expect(worldSoundVolume(0.8, undefined, new Position(0, 0))).toBe(0.8);
        expect(worldSoundVolume(0.8, new Position(9_000, 0), undefined))
            .toBe(0.8);
    });

    it('measures across the wrapping edge of the system', () => {
        // Two points either side of the seam are neighbours, not 20000 apart.
        expect(distanceAttenuation(soundDistance(
            { x: -9_900, y: 0 }, { x: 9_900, y: 0 }))).toBe(1);
    });
});

describe('targeted warning', () => {
    it('reports only ships that newly lock onto the player', () => {
        const first = newTargeters('me', [
            ['pirate', 'me'], ['trader', 'asteroid'], ['me', 'pirate'],
        ], new Set());
        expect(first.added).toEqual(['pirate']);
        const again = newTargeters('me', [
            ['pirate', 'me'], ['viper', 'me'],
        ], first.current);
        expect(again.added).toEqual(['viper']);
        const dropped = newTargeters('me', [['viper', 'me']], again.current);
        expect(dropped.added).toEqual([]);
        const relock = newTargeters('me', [['viper', 'me'], ['pirate', 'me']], dropped.current);
        expect(relock.added).toEqual(['pirate']);
    });

    it('throttles flickering re-locks from the same ship for 15s while alerting immediately on genuinely new targeters', async () => {
        const { ShipComponent } = await import('../nova_plugin/ship_plugin');
        const { TargetComponent } = await import('../nova_plugin/target_component');
        const { TimeResource } = await import('nova_ecs/plugins/time_plugin');
        const world = new World('targeted-warning');
        const time = { time: 10_000, delta_ms: 16, delta_s: 0.016, frame: 0 };
        world.resources.set(TimeResource, time);
        world.resources.set(GameDataResource, {
            data: { Sound: { getCached: () => undefined, get: () => new Promise(() => undefined) } },
        } as never);
        const sounds: string[] = [];
        world.events.get(SoundEvent).subscribe(data => sounds.push(data.id));
        world.addPlugin(SoundPlugin);
        world.removeSystem(IncomingMissileWarningSystem);
        world.entities.set('me', new Entity()
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(TargetComponent, { target: undefined }));
        const pirateA = new Entity()
            .addComponent(ShipComponent, { id: 'nova:132' })
            .addComponent(TargetComponent, { target: undefined });
        const pirateB = new Entity()
            .addComponent(ShipComponent, { id: 'nova:132' })
            .addComponent(TargetComponent, { target: undefined });
        world.entities.set('pirate-a', pirateA);
        world.entities.set('pirate-b', pirateB);
        world.step();
        expect(sounds.filter(id => id === TARGETED_WARNING_SOUND_ID)).toEqual([]);

        // Pirate A locks on -> plays alarm once
        pirateA.components.get(TargetComponent)!.target = 'me';
        world.step();
        expect(sounds.filter(id => id === TARGETED_WARNING_SOUND_ID).length).toBe(1);
        world.step();
        expect(sounds.filter(id => id === TARGETED_WARNING_SOUND_ID).length).toBe(1);

        // Pirate A flickers lock off & back on after 3s (> 2.5s burst debounce, < 15s same-ship cooldown) -> NO loop!
        time.time = 10_500;
        pirateA.components.get(TargetComponent)!.target = undefined;
        world.step();
        time.time = 10_000 + TARGETED_WARNING_COOLDOWN_MS + 500;
        pirateA.components.get(TargetComponent)!.target = 'me';
        world.step();
        expect(sounds.filter(id => id === TARGETED_WARNING_SOUND_ID).length).toBe(1);

        // Brand-new Pirate B locks on after global burst debounce -> MUST alert immediately!
        time.time += 100;
        pirateB.components.get(TargetComponent)!.target = 'me';
        world.step();
        expect(sounds.filter(id => id === TARGETED_WARNING_SOUND_ID).length).toBe(2);

        // After 15s same-ship cooldown expires, Pirate A re-locking CAN alert again
        time.time = 10_000 + TARGETED_SAME_SHIP_COOLDOWN_MS + 500;
        pirateA.components.get(TargetComponent)!.target = undefined;
        world.step();
        time.time += 100;
        pirateA.components.get(TargetComponent)!.target = 'me';
        world.step();
        expect(sounds.filter(id => id === TARGETED_WARNING_SOUND_ID).length).toBe(3);
    });
});

interface MockParam {
    value: number;
    setValueAtTime: jasmine.Spy;
    linearRampToValueAtTime: jasmine.Spy;
    setTargetAtTime: jasmine.Spy;
    cancelScheduledValues: jasmine.Spy;
}

function makeMockParam(initial = 0): MockParam {
    const param: MockParam = {
        value: initial,
        setValueAtTime: jasmine.createSpy('setValueAtTime').and.callFake((v: number) => {
            param.value = v;
        }),
        linearRampToValueAtTime: jasmine.createSpy('linearRampToValueAtTime').and.callFake((v: number) => {
            param.value = v;
        }),
        setTargetAtTime: jasmine.createSpy('setTargetAtTime').and.callFake((v: number) => {
            param.value = v;
        }),
        cancelScheduledValues: jasmine.createSpy('cancelScheduledValues'),
    };
    return param;
}

function createMockAudioContext() {
    const sources: Array<{
        buffer: unknown;
        loop: boolean;
        playbackRate: { value: number };
        onended: (() => void) | null;
        start: jasmine.Spy;
        stop: jasmine.Spy;
        connect: jasmine.Spy;
        disconnect: jasmine.Spy;
    }> = [];
    const gains: Array<{ gain: MockParam; connect: jasmine.Spy; disconnect: jasmine.Spy }> = [];
    const panners: Array<{ pan: MockParam; connect: jasmine.Spy; disconnect: jasmine.Spy }> = [];
    const filters: Array<{ type: string; frequency: MockParam; Q: MockParam; connect: jasmine.Spy; disconnect: jasmine.Spy }> = [];
    const compressors: Array<{
        threshold: MockParam;
        knee: MockParam;
        ratio: MockParam;
        attack: MockParam;
        release: MockParam;
        connect: jasmine.Spy;
    }> = [];

    const ctx = {
        state: 'running' as 'running' | 'suspended' | 'closed',
        currentTime: 10,
        destination: { kind: 'destination' },
        resume: jasmine.createSpy('resume').and.resolveTo(),
        createBufferSource() {
            const node = {
                buffer: null as unknown,
                loop: false,
                playbackRate: { value: 1 },
                onended: null as (() => void) | null,
                start: jasmine.createSpy('start'),
                stop: jasmine.createSpy('stop').and.callFake(() => {
                    node.onended?.();
                }),
                connect: jasmine.createSpy('connect'),
                disconnect: jasmine.createSpy('disconnect'),
            };
            sources.push(node);
            return node;
        },
        createGain() {
            const node = {
                gain: makeMockParam(1),
                connect: jasmine.createSpy('connect'),
                disconnect: jasmine.createSpy('disconnect'),
            };
            gains.push(node);
            return node;
        },
        createStereoPanner() {
            const node = {
                pan: makeMockParam(0),
                connect: jasmine.createSpy('connect'),
                disconnect: jasmine.createSpy('disconnect'),
            };
            panners.push(node);
            return node;
        },
        createBiquadFilter() {
            const node = {
                type: 'lowpass',
                frequency: makeMockParam(SOUND_LOWPASS_MAX_HZ),
                Q: makeMockParam(1),
                connect: jasmine.createSpy('connect'),
                disconnect: jasmine.createSpy('disconnect'),
            };
            filters.push(node);
            return node;
        },
        createDynamicsCompressor() {
            const node = {
                threshold: makeMockParam(0),
                knee: makeMockParam(0),
                ratio: makeMockParam(1),
                attack: makeMockParam(0),
                release: makeMockParam(0),
                connect: jasmine.createSpy('connect'),
            };
            compressors.push(node);
            return node;
        },
    };
    return { ctx, sources, gains, panners, filters, compressors };
}

function makeMockWebAudioSound(ctx: unknown, id: string) {
    return {
        volume: 1,
        play: jasmine.createSpy(`fallback-play-${id}`),
        stop: jasmine.createSpy(`fallback-stop-${id}`),
        media: {
            buffer: { id },
            context: { audioContext: ctx },
        },
    };
}

describe('Web Audio spatial mixer and looping tracker', () => {
    it('computes distance low-pass cutoff and clamped stereo pan', () => {
        expect(worldSoundLowpassHz(0)).toBe(SOUND_LOWPASS_MAX_HZ);
        expect(worldSoundLowpassHz(SOUND_LOWPASS_START_RADIUS)).toBe(SOUND_LOWPASS_MAX_HZ);
        const mid = worldSoundLowpassHz(1_000);
        expect(mid).toBeLessThan(SOUND_LOWPASS_MAX_HZ);
        expect(mid).toBeGreaterThan(SOUND_LOWPASS_MIN_HZ);
        expect(worldSoundLowpassHz(2_400)).toBe(SOUND_LOWPASS_MIN_HZ);

        expect(worldSoundPan({ x: 5_000, y: 0 }, { x: 0, y: 0 }, SOUND_STEREO_PAN_WIDTH, SOUND_MAX_STEREO_PAN))
            .toBeCloseTo(SOUND_MAX_STEREO_PAN, 4);
        expect(worldSoundPan({ x: -5_000, y: 0 }, { x: 0, y: 0 }, SOUND_STEREO_PAN_WIDTH, SOUND_MAX_STEREO_PAN))
            .toBeCloseTo(-SOUND_MAX_STEREO_PAN, 4);
    });

    it('isolates per-voice gain/pan/lowpass without mutating shared sound.volume', async () => {
        const mock = createMockAudioContext();
        const laser = makeMockWebAudioSound(mock.ctx, 'laser');
        const world = new World('spatial-mixer-isolation');
        world.resources.set(GameDataResource, {
            data: { Sound: { getCached: () => laser } },
        } as never);
        await world.addPlugin(SoundPlugin);
        world.resources.set(VolumeResource, { volume: 0.7 });
        world.entities.set('player', new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, movement(0, 0, 0, 0)));

        // Close shot on the player (distance 0)
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:200', position: { x: 0, y: 0 } });
        world.step();

        // Advance time past dedupe window and fire a distant shot to the right
        const nowSpy = spyOn(Date, 'now').and.returnValue(Date.now() + SOUND_DEDUPE_WINDOW_MS + 20);
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:200', position: { x: 1_500, y: 0 } });
        world.step();
        nowSpy.and.callThrough();

        // Native Web Audio path never mutates shared sound.volume or calls @pixi/sound play()
        expect(laser.volume).toBe(1);
        expect(laser.play).not.toHaveBeenCalled();
        expect(mock.compressors.length).toBe(1);
        expect(mock.sources.length).toBe(2);

        // DSP bus creates 3 gains (input, cockpitInput, masterGain) + 1 EMP filter; voice 1 is gains[3], voice 2 is gains[4]
        expect(mock.gains[3]!.gain.value).toBeCloseTo(1, 4);
        expect(mock.gains[4]!.gain.value).toBeCloseTo(distanceAttenuation(1_500), 4);
        // Distant shot got both panner (>0 right) and lowpass filter (< max Hz) after bus empFilter
        expect(mock.panners.length).toBe(1);
        expect(mock.panners[0]!.pan.value).toBeGreaterThan(0.5);
        expect(mock.filters.length).toBe(2);
        expect(mock.filters[1]!.frequency.value).toBeCloseTo(worldSoundLowpassHz(1_500), 1);

        world.removePlugin(SoundPlugin);
    });

    it('deduplicates rapid identical world shots within 45ms unless a much closer shot breaks through', async () => {
        const mock = createMockAudioContext();
        const blast = makeMockWebAudioSound(mock.ctx, 'blast');
        const world = new World('spatial-mixer-dedupe');
        world.resources.set(GameDataResource, {
            data: { Sound: { getCached: () => blast } },
        } as never);
        await world.addPlugin(SoundPlugin);
        world.resources.set(VolumeResource, { volume: 0.8 });
        world.entities.set('player', new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, movement(0, 0, 0, 0)));

        let fakeNow = 10_000;
        spyOn(Date, 'now').and.callFake(() => fakeNow);

        // Distant shot #1 plays
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:201', position: { x: 1_400, y: 0 } });
        // Distant shot #2 10ms later at same distance is deduplicated
        fakeNow += 10;
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:201', position: { x: 1_400, y: 0 } });
        world.step();
        expect(mock.sources.length).toBe(1);

        // Player's own close shot 10ms later is >= 1.35x louder and breaks through!
        fakeNow += 10;
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:201', position: { x: 0, y: 0 } });
        world.step();
        expect(mock.sources.length).toBe(2);

        world.removePlugin(SoundPlugin);
    });

    it('enforces per-ID and global voice budgets while letting equal/higher priority steal the oldest voice', async () => {
        const mock = createMockAudioContext();
        const sounds = new Map<string, ReturnType<typeof makeMockWebAudioSound>>();
        const world = new World('spatial-mixer-budget');
        world.resources.set(GameDataResource, {
            data: {
                Sound: {
                    getCached: (id: string) => {
                        let s = sounds.get(id);
                        if (!s) {
                            s = makeMockWebAudioSound(mock.ctx, id);
                            sounds.set(id, s);
                        }
                        return s;
                    },
                },
            },
        } as never);
        await world.addPlugin(SoundPlugin);
        world.resources.set(VolumeResource, { volume: 0.8 });
        world.entities.set('player', new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, movement(0, 0, 0, 0)));

        let fakeNow = 20_000;
        spyOn(Date, 'now').and.callFake(() => fakeNow);

        // Fill per-ID cap with close player shots
        for (let i = 0; i < MAX_VOICES_PER_SOUND_ID; i++) {
            fakeNow += SOUND_DEDUPE_WINDOW_MS + 5;
            SoundEvent.emit(world.emit.bind(world), { id: 'nova:202', position: { x: 0, y: 0 } });
            world.step();
        }
        expect(mock.sources.length).toBe(MAX_VOICES_PER_SOUND_ID);

        // A distant low-priority shot of the same ID must be dropped (cannot steal close shots)
        fakeNow += SOUND_DEDUPE_WINDOW_MS + 5;
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:202', position: { x: 1_400, y: 0 } });
        world.step();
        expect(mock.sources.length).toBe(MAX_VOICES_PER_SOUND_ID);
        expect(mock.sources[0]!.stop).not.toHaveBeenCalled();

        // Another close shot (equal priority 1.0) steals the oldest voice instead of dropping player audio
        fakeNow += SOUND_DEDUPE_WINDOW_MS + 5;
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:202', position: { x: 0, y: 0 } });
        world.step();
        expect(mock.sources.length).toBe(MAX_VOICES_PER_SOUND_ID + 1);
        expect(mock.sources[0]!.stop).toHaveBeenCalledTimes(1);

        // Fill up to global cap with distinct distant sounds, then ensure a UI sound steals the quietest one
        const remaining = MAX_CONCURRENT_VOICES - MAX_VOICES_PER_SOUND_ID;
        for (let i = 0; i < remaining; i++) {
            fakeNow += 5;
            SoundEvent.emit(world.emit.bind(world), { id: `nova:distant-${i}`, position: { x: 1_500, y: 0 } });
            world.step();
        }
        const beforeUiCount = mock.sources.length;
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:ui-beep' });
        world.step();
        expect(mock.sources.length).toBe(beforeUiCount + 1);

        world.removePlugin(SoundPlugin);
    });

    it('drops stale cold-load one-shots that resolve after 80ms and preserves lastListenerPos after player despawn', async () => {
        const mock = createMockAudioContext();
        const delayed = makeMockWebAudioSound(mock.ctx, 'delayed');
        const cached = makeMockWebAudioSound(mock.ctx, 'cached');
        let resolveLoad!: (sound: unknown) => void;
        const loadPromise = new Promise(resolve => { resolveLoad = resolve; });

        const world = new World('spatial-mixer-cold-and-listener');
        world.resources.set(GameDataResource, {
            data: {
                Sound: {
                    getCached: (id: string) => (id === 'nova:cached' ? cached : undefined),
                    get: () => loadPromise,
                },
            },
        } as never);
        await world.addPlugin(SoundPlugin);
        world.resources.set(VolumeResource, { volume: 0.8 });
        world.entities.set('player', new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, movement(0, 0, 0, 0)));

        let fakeNow = 30_000;
        spyOn(Date, 'now').and.callFake(() => fakeNow);

        // Request an uncached one-shot; resolve it after SOUND_COLD_LOAD_MAX_AGE_MS -> skipped (warmed only)
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:cold', position: { x: 0, y: 0 } });
        world.step();
        fakeNow += SOUND_COLD_LOAD_MAX_AGE_MS + 50;
        resolveLoad(delayed);
        await Promise.resolve();
        await Promise.resolve();
        expect(mock.sources.length).toBe(0);

        // Remove player entity (death aftermath / landing transition) and fire a distant cached sound:
        // must still attenuate using lastListenerPos instead of blasting at 100%!
        world.entities.delete('player');
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:cached', position: { x: 1_400, y: 0 } });
        world.step();
        expect(mock.sources.length).toBe(1);
        expect(mock.gains[3]!.gain.value).toBeCloseTo(distanceAttenuation(1_400), 4);

        // setMasterVolume() updates active bus masterGain immediately
        const prevVol = getMasterVolume();
        try {
            setMasterVolume(0.25);
            expect(world.resources.get(VolumeResource)!.volume).toBeCloseTo(0.25, 4);
            expect(mock.gains[2]!.gain.value).toBeCloseTo(0.25, 4);
        } finally {
            setMasterVolume(prevVol);
        }

        world.removePlugin(SoundPlugin);
    });

    it('dynamically updates looping beam spatial mix to the nearest emitter and fades out when beams end', async () => {
        const mock = createMockAudioContext();
        const beamSound = makeMockWebAudioSound(mock.ctx, 'beam');
        const world = new World('spatial-mixer-looping-beam');
        world.resources.set(GameDataResource, {
            data: { Sound: { getCached: () => beamSound } },
        } as never);
        await world.addPlugin(SoundPlugin);
        world.resources.set(VolumeResource, { volume: 0.8 });
        world.entities.set('player', new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, movement(0, 0, 0, 0)));

        let fakeNow = 40_000;
        spyOn(Date, 'now').and.callFake(() => fakeNow);

        const beamData = {
            ...getDefaultBeamWeaponData(),
            sound: 'nova:beam-loop',
            loopSound: true,
        };
        world.entities.set('far-beam', new Entity('far-beam')
            .addComponent(BeamDataComponent, beamData)
            .addComponent(MovementStateComponent, movement(1_400, 0, 0, 0)));
        world.step();

        expect(mock.sources.length).toBe(1);
        expect(mock.sources[0]!.loop).toBeTrue();
        expect(mock.gains[3]!.gain.value).toBeCloseTo(distanceAttenuation(1_400), 4);

        // Player fires the same beam right at distance 0 -> existing loop ramps up to 1.0 instead of staying stuck quiet!
        fakeNow += 16;
        world.entities.set('near-beam', new Entity('near-beam')
            .addComponent(BeamDataComponent, beamData)
            .addComponent(MovementStateComponent, movement(0, 0, 0, 0)));
        world.step();
        expect(mock.sources.length).toBe(1);
        expect(mock.gains[3]!.gain.value).toBeCloseTo(1, 4);
        expect(mock.panners[0]!.pan.value).toBeCloseTo(0, 4);

        // Remove both beams and advance past 120ms grace -> loop stops cleanly
        world.entities.delete('far-beam');
        world.entities.delete('near-beam');
        fakeNow += 150;
        world.step();
        expect(mock.sources[0]!.stop).toHaveBeenCalledTimes(1);

        world.removePlugin(SoundPlugin);
    });

    it('skips node allocation on suspended/closed AudioContext without poisoning dedupe and resumes cleanly', async () => {
        const mock = createMockAudioContext();
        mock.ctx.state = 'suspended';
        const laser = makeMockWebAudioSound(mock.ctx, 'laser');
        const world = new World('spatial-mixer-suspended');
        world.resources.set(GameDataResource, {
            data: { Sound: { getCached: () => laser } },
        } as never);
        await world.addPlugin(SoundPlugin);
        world.resources.set(VolumeResource, { volume: 0.8 });
        world.entities.set('player', new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, movement(0, 0, 0, 0)));

        let fakeNow = 50_000;
        spyOn(Date, 'now').and.callFake(() => fakeNow);

        // Suspended: requests resume, allocates 0 BufferSources, does not poison dedupe
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:205', position: { x: 0, y: 0 } });
        world.step();
        expect(mock.ctx.resume).toHaveBeenCalledTimes(1);
        expect(mock.sources.length).toBe(0);

        // Closed: safely no-ops without throwing
        mock.ctx.state = 'closed';
        expect(() => {
            SoundEvent.emit(world.emit.bind(world), { id: 'nova:205', position: { x: 0, y: 0 } });
            world.step();
        }).not.toThrow();
        expect(mock.sources.length).toBe(0);

        // Once running (even 5ms later inside dedupe window), shot plays cleanly!
        mock.ctx.state = 'running';
        fakeNow += 5;
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:205', position: { x: 0, y: 0 } });
        world.step();
        expect(mock.sources.length).toBe(1);

        world.removePlugin(SoundPlugin);
    });

    it('prevents distant looping SoundEvent from ducking a closer player loop and loads uncached loops moving into range', async () => {
        const mock = createMockAudioContext();
        const beamSound = makeMockWebAudioSound(mock.ctx, 'beam');
        const lateBeamSound = makeMockWebAudioSound(mock.ctx, 'late-beam');
        let resolveLate!: (sound: unknown) => void;
        const latePromise = new Promise(resolve => { resolveLate = resolve; });
        const getSpy = jasmine.createSpy('Sound.get').and.returnValue(latePromise);

        const world = new World('spatial-mixer-loop-isolation-and-load');
        world.resources.set(GameDataResource, {
            data: {
                Sound: {
                    getCached: (id: string) => (id === 'nova:beam-close' ? beamSound : undefined),
                    get: getSpy,
                },
            },
        } as never);
        await world.addPlugin(SoundPlugin);
        world.resources.set(VolumeResource, { volume: 0.8 });
        world.entities.set('player', new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, movement(0, 0, 0, 0)));

        // 1. Player starts close looping beam at distance 0 -> gain = 1.0, pan = 0
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:beam-close', loop: true, position: { x: 0, y: 0 } });
        world.step();
        expect(mock.sources.length).toBe(1);
        expect(mock.gains[3]!.gain.value).toBeCloseTo(1, 4);

        // Distant NPC fires the same beam at x = 1400 -> must NOT duck or pan the close player loop!
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:beam-close', loop: true, position: { x: 1_400, y: 0 }, source: 'enemy' });
        world.step();
        expect(mock.gains[3]!.gain.value).toBeCloseTo(1, 4);
        expect(mock.panners[0]!.pan.value).toBeCloseTo(0, 4);

        // 2. Uncached looping beam spawns far outside silence radius (5000u), then moves to 500u:
        // LoopingSoundTrackerSystem must trigger Sound.get() and start playing once resolved.
        const lateBeamData = {
            ...getDefaultBeamWeaponData(),
            sound: 'nova:beam-late',
            loopSound: true,
        };
        const movingBeam = new Entity('moving-beam')
            .addComponent(BeamDataComponent, lateBeamData)
            .addComponent(MovementStateComponent, movement(5_000, 0, 0, 0));
        world.entities.set('moving-beam', movingBeam);
        world.step();
        expect(getSpy).not.toHaveBeenCalled();

        movingBeam.components.get(MovementStateComponent)!.position = new Position(500, 0);
        world.step();
        expect(getSpy).toHaveBeenCalledWith('nova:beam-late');

        resolveLate(lateBeamSound);
        await Promise.resolve();
        await Promise.resolve();
        world.step();
        expect(mock.sources.length).toBe(2);
        expect(mock.sources[1]!.loop).toBeTrue();

        world.removePlugin(SoundPlugin);
    });

    it('does not poison the 45ms dedupe window when a sound is dropped by the voice budget', async () => {
        const mock = createMockAudioContext();
        const blaster = makeMockWebAudioSound(mock.ctx, 'blaster');
        const world = new World('spatial-mixer-budget-dedupe');
        world.resources.set(GameDataResource, {
            data: { Sound: { getCached: () => blaster } },
        } as never);
        await world.addPlugin(SoundPlugin);
        world.resources.set(VolumeResource, { volume: 0.8 });
        world.entities.set('player', new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, movement(0, 0, 0, 0)));

        let fakeNow = 60_000;
        spyOn(Date, 'now').and.callFake(() => fakeNow);

        // Fill all 4 per-ID voices with close player shots
        for (let i = 0; i < MAX_VOICES_PER_SOUND_ID; i++) {
            fakeNow += SOUND_DEDUPE_WINDOW_MS + 10;
            SoundEvent.emit(world.emit.bind(world), { id: 'nova:206', position: { x: 0, y: 0 } });
            world.step();
        }
        expect(mock.sources.length).toBe(MAX_VOICES_PER_SOUND_ID);

        // Advance past dedupe window, then fire a distant shot -> dropped by per-ID voice budget
        fakeNow += SOUND_DEDUPE_WINDOW_MS + 10;
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:206', position: { x: 1_400, y: 0 } });
        world.step();
        expect(mock.sources.length).toBe(MAX_VOICES_PER_SOUND_ID);

        // Free all 4 close voices, then fire another distant shot 5ms later:
        // must play because the dropped shot did NOT poison dedupe!
        for (const s of mock.sources) {
            s.onended?.();
        }
        fakeNow += 5;
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:206', position: { x: 1_400, y: 0 } });
        world.step();
        expect(mock.sources.length).toBe(MAX_VOICES_PER_SOUND_ID + 1);

        world.removePlugin(SoundPlugin);
    });

    it('keeps local player weapons at full centered volume while attenuating, panning, and low-passing off-screen enemy blasters', async () => {
        const mock = createMockAudioContext();
        const blaster = makeMockWebAudioSound(mock.ctx, 'blaster');
        const explosion = makeMockWebAudioSound(mock.ctx, 'explosion');
        const world = new World('spatial-other-ship-blasters');
        world.resources.set(GameDataResource, {
            data: {
                Sound: {
                    getCached: (id: string) => (id === 'nova:302' ? explosion : blaster),
                },
            },
        } as never);
        await world.addPlugin(SoundPlugin);
        world.resources.set(VolumeResource, { volume: 0.8 });
        world.entities.set('player', new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, movement(0, 0, 0, 0)));

        let fakeNow = 70_000;
        spyOn(Date, 'now').and.callFake(() => fakeNow);

        // 1. Local player fires from wing-mounted exit point (+55u) -> full 1.0 loudness, centered (no panner/lowpass)
        SoundEvent.emit(world.emit.bind(world), {
            id: 'nova:200',
            position: { x: 55, y: 0 },
            source: 'player',
        });
        world.step();
        expect(mock.sources.length).toBe(1);
        expect(mock.gains[3]!.gain.value).toBeCloseTo(1, 4);
        expect(mock.panners.length).toBe(0);
        // Only the bus EMP filter exists so far (filters[0])
        expect(mock.filters.length).toBe(1);

        // 2. Off-screen enemy blaster at +750u -> steeply attenuated with non-player scale, hard-right panned, low-passed
        fakeNow += SOUND_DEDUPE_WINDOW_MS + 10;
        SoundEvent.emit(world.emit.bind(world), {
            id: 'nova:200',
            position: { x: 750, y: 0 },
            source: 'enemy-right',
        });
        world.step();
        expect(mock.sources.length).toBe(2);
        expect(mock.gains[4]!.gain.value).toBeCloseTo(worldSoundAttenuation(750, true), 4);
        expect(mock.gains[4]!.gain.value).toBeLessThan(0.35);
        expect(mock.panners[0]!.pan.value).toBeCloseTo(SOUND_MAX_STEREO_PAN, 4);
        expect(mock.filters[1]!.frequency.value).toBeCloseTo(worldSoundLowpassHz(750), 1);

        // 3. Off-screen enemy blaster at -1000u -> further attenuated, hard-left panned, deeper low-pass
        fakeNow += SOUND_DEDUPE_WINDOW_MS + 10;
        SoundEvent.emit(world.emit.bind(world), {
            id: 'nova:200',
            position: { x: -1_000, y: 0 },
            source: 'enemy-left',
        });
        world.step();
        expect(mock.sources.length).toBe(3);
        expect(mock.gains[5]!.gain.value).toBeCloseTo(worldSoundAttenuation(1_000, true), 4);
        expect(mock.gains[5]!.gain.value).toBeLessThan(0.22);
        expect(mock.panners[1]!.pan.value).toBeCloseTo(-SOUND_MAX_STEREO_PAN, 4);
        expect(mock.filters[2]!.frequency.value).toBeCloseTo(worldSoundLowpassHz(1_000), 1);

        // 4. Far off-screen enemy blaster at +1400u -> quiet directional ambience (~7.5%)
        fakeNow += SOUND_DEDUPE_WINDOW_MS + 10;
        SoundEvent.emit(world.emit.bind(world), {
            id: 'nova:200',
            position: { x: 1_400, y: 0 },
            source: 'enemy-far',
        });
        world.step();
        expect(mock.sources.length).toBe(4);
        expect(mock.gains[6]!.gain.value).toBeCloseTo(worldSoundAttenuation(1_400, true), 4);
        expect(mock.gains[6]!.gain.value).toBeLessThan(0.09);
        expect(mock.panners[2]!.pan.value).toBeCloseTo(SOUND_MAX_STEREO_PAN, 4);
        expect(mock.filters[3]!.frequency.value).toBeCloseTo(worldSoundLowpassHz(1_400), 1);

        // 5. Explosion (no source) at 750u stays impactful at full distanceAttenuation (no 0.68 weapon headroom cut)
        fakeNow += SOUND_DEDUPE_WINDOW_MS + 10;
        SoundEvent.emit(world.emit.bind(world), {
            id: 'nova:302',
            position: { x: 750, y: 0 },
        });
        world.step();
        expect(mock.sources.length).toBe(5);
        expect(mock.gains[7]!.gain.value).toBeCloseTo(distanceAttenuation(750), 4);
        expect(mock.gains[7]!.gain.value).toBeGreaterThan(mock.gains[4]!.gain.value);

        world.removePlugin(SoundPlugin);
    });

    it('applies spatial attenuation, panning, lowpass, and non-player headroom to off-screen looping enemy beams while keeping player beam full volume', async () => {
        const mock = createMockAudioContext();
        const beamSound = makeMockWebAudioSound(mock.ctx, 'enemy-loop-beam');
        const world = new World('spatial-looping-enemy-vs-player-beam');
        world.resources.set(GameDataResource, {
            data: { Sound: { getCached: () => beamSound } },
        } as never);
        await world.addPlugin(SoundPlugin);
        world.resources.set(VolumeResource, { volume: 0.8 });
        world.entities.set('player', new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, movement(0, 0, 0, 0)));

        let fakeNow = 80_000;
        spyOn(Date, 'now').and.callFake(() => fakeNow);

        const beamData = {
            ...getDefaultBeamWeaponData(),
            sound: 'nova:235',
            loopSound: true,
        };
        // Off-screen enemy beam to the left (-750u) with OwnerComponent fallback
        world.entities.set('enemy-beam', new Entity('enemy-beam')
            .addComponent(BeamDataComponent, beamData)
            .addComponent(OwnerComponent, { owner: 'enemy-ship' })
            .addComponent(MovementStateComponent, movement(-750, 0, 0, 0)));
        world.step();

        expect(mock.sources.length).toBe(1);
        expect(mock.sources[0]!.loop).toBeTrue();
        expect(mock.gains[3]!.gain.value).toBeCloseTo(worldSoundAttenuation(750, true), 4);
        expect(mock.panners[0]!.pan.value).toBeCloseTo(-SOUND_MAX_STEREO_PAN, 4);
        expect(mock.filters[1]!.frequency.value).toBeCloseTo(worldSoundLowpassHz(750), 1);

        // Player fires the same looping beam from a wing mount (+50u) -> overrides to full 1.0, centered, 18 kHz!
        fakeNow += 16;
        world.entities.set('player-beam', new Entity('player-beam')
            .addComponent(BeamDataComponent, beamData)
            .addComponent(SourceComponent, 'player')
            .addComponent(MovementStateComponent, movement(50, 0, 0, 0)));
        world.step();

        expect(mock.sources.length).toBe(1);
        expect(mock.gains[3]!.gain.value).toBeCloseTo(1, 4);
        expect(mock.panners[0]!.pan.value).toBeCloseTo(0, 4);
        expect(mock.filters[1]!.frequency.value).toBeCloseTo(SOUND_LOWPASS_MAX_HZ, 1);

        // Player stops firing -> smoothly returns to the off-screen enemy beam's spatial mix
        world.entities.delete('player-beam');
        fakeNow += 16;
        world.step();
        expect(mock.gains[3]!.gain.value).toBeCloseTo(worldSoundAttenuation(750, true), 4);
        expect(mock.panners[0]!.pan.value).toBeCloseTo(-SOUND_MAX_STEREO_PAN, 4);
        expect(mock.filters[1]!.frequency.value).toBeCloseTo(worldSoundLowpassHz(750), 1);

        world.removePlugin(SoundPlugin);
    });

    it('dynamically updates fallback non-WebAudio looping beam volume with non-player headroom and distance', async () => {
        const play = jasmine.createSpy('play');
        const stop = jasmine.createSpy('stop');
        const fallbackSound = { volume: 1, play, stop };
        const world = new World('fallback-looping-beam-spatial');
        world.resources.set(GameDataResource, {
            data: { Sound: { getCached: () => fallbackSound } },
        } as never);
        await world.addPlugin(SoundPlugin);
        world.resources.set(VolumeResource, { volume: 0.8 });
        world.entities.set('player', new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, movement(0, 0, 0, 0)));

        const beamData = {
            ...getDefaultBeamWeaponData(),
            sound: 'nova:236',
            loopSound: true,
        };
        const enemyBeam = new Entity('enemy-beam')
            .addComponent(BeamDataComponent, beamData)
            .addComponent(SourceComponent, 'enemy-ship')
            .addComponent(MovementStateComponent, movement(750, 0, 0, 0));
        world.entities.set('enemy-beam', enemyBeam);
        world.step();

        expect(play).toHaveBeenCalledTimes(1);
        expect(fallbackSound.volume).toBeCloseTo(0.8 * worldSoundAttenuation(750, true), 4);

        // Enemy moves further off-screen to 1200u -> fallback volume smoothly updates down
        enemyBeam.components.get(MovementStateComponent)!.position = new Position(1_200, 0);
        world.step();
        expect(fallbackSound.volume).toBeCloseTo(0.8 * worldSoundAttenuation(1_200, true), 4);

        world.removePlugin(SoundPlugin);
    });

    it('keeps local player wing-mount looping beam centered with unity Doppler even when a point-blank enemy beam ties at 1.0 attenuation', async () => {
        const mock = createMockAudioContext();
        const beamSound = makeMockWebAudioSound(mock.ctx, 'tie-beam');
        const world = new World('spatial-loop-tie-player-wins');
        world.resources.set(GameDataResource, {
            data: { Sound: { getCached: () => beamSound } },
        } as never);
        await world.addPlugin(SoundPlugin);
        world.resources.set(VolumeResource, { volume: 0.8 });
        world.entities.set('player', new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, movement(0, 0, 0, 0)));
        world.entities.set('enemy', new Entity('enemy')
            .addComponent(MovementStateComponent, movement(-40, 0, 400, 0)));

        const beamData = {
            ...getDefaultBeamWeaponData(),
            sound: 'nova:237',
            loopSound: true,
        };
        // Point-blank enemy beam at -40u (attenuation 1.0, closer than player's +55u wing mount!)
        world.entities.set('enemy-beam', new Entity('enemy-beam')
            .addComponent(BeamDataComponent, beamData)
            .addComponent(OwnerComponent, { owner: 'enemy' })
            .addComponent(MovementStateComponent, movement(-40, 0, 0, 0)));
        // Player's own wing-mount beam at +55u (also attenuation 1.0)
        world.entities.set('player-beam', new Entity('player-beam')
            .addComponent(BeamDataComponent, beamData)
            .addComponent(SourceComponent, 'player')
            .addComponent(MovementStateComponent, movement(55, 0, 0, 0)));

        world.step();

        expect(mock.sources.length).toBe(1);
        expect(mock.gains[3]!.gain.value).toBeCloseTo(1, 4);
        expect(mock.panners[0]!.pan.value).toBeCloseTo(0, 4);
        expect(mock.sources[0]!.playbackRate.value).toBeCloseTo(1, 4);

        // Even a direct event-driven point-blank enemy loop emission must not pan or Doppler-shift the player's loop
        SoundEvent.emit(world.emit.bind(world), {
            id: 'nova:237',
            loop: true,
            position: { x: -40, y: 0 },
            velocity: { x: 400, y: 0 },
            source: 'enemy',
        });
        world.step();
        expect(mock.panners[0]!.pan.value).toBeCloseTo(0, 4);
        expect(mock.sources[0]!.playbackRate.value).toBeCloseTo(1, 4);

        // When player stops firing, enemy beam takes over and resolves OwnerComponent ship velocity for Doppler!
        world.entities.delete('player-beam');
        world.step();
        expect(mock.panners[0]!.pan.value).toBeLessThan(0);
        expect(mock.sources[0]!.playbackRate.value).toBeGreaterThan(1.05);

        world.removePlugin(SoundPlugin);
    });

    it('updates HTMLAudioMedia-shaped fallback IMediaInstance volume on spatial updates and setMasterVolume()', async () => {
        const instance = {
            volume: 1,
            stop: jasmine.createSpy('instance-stop'),
        };
        const htmlAudioSound = {
            media: { kind: 'html-audio' },
            volume: 1,
            play: jasmine.createSpy('play').and.callFake((opts?: { volume?: number }) => {
                if (opts?.volume !== undefined) {
                    instance.volume = opts.volume;
                }
                return instance;
            }),
            stop: jasmine.createSpy('sound-stop'),
        };
        const world = new World('html-audio-fallback-spatial');
        world.resources.set(GameDataResource, {
            data: { Sound: { getCached: () => htmlAudioSound } },
        } as never);
        await world.addPlugin(SoundPlugin);
        world.resources.set(VolumeResource, { volume: 0.8 });
        world.entities.set('player', new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, movement(0, 0, 0, 0)));

        const beamData = {
            ...getDefaultBeamWeaponData(),
            sound: 'nova:238',
            loopSound: true,
        };
        const enemyBeam = new Entity('enemy-beam')
            .addComponent(BeamDataComponent, beamData)
            .addComponent(SourceComponent, 'enemy-ship')
            .addComponent(MovementStateComponent, movement(750, 0, 0, 0));
        world.entities.set('enemy-beam', enemyBeam);
        world.step();

        expect(htmlAudioSound.play).toHaveBeenCalledTimes(1);
        expect(instance.volume).toBeCloseTo(0.8 * worldSoundAttenuation(750, true), 4);
        // Never mutates shared sound.volume when sound.media is present
        expect(htmlAudioSound.volume).toBe(1);

        // Moving further away updates active IMediaInstance volume dynamically
        enemyBeam.components.get(MovementStateComponent)!.position = new Position(1_200, 0);
        world.step();
        expect(instance.volume).toBeCloseTo(0.8 * worldSoundAttenuation(1_200, true), 4);

        // Changing master volume immediately rescales the active HTMLAudio IMediaInstance
        const prevVol = getMasterVolume();
        try {
            setMasterVolume(0.25);
            expect(instance.volume).toBeCloseTo(0.25 * worldSoundAttenuation(1_200, true), 4);
        } finally {
            setMasterVolume(prevVol);
        }

        world.removePlugin(SoundPlugin);
        expect(instance.stop).toHaveBeenCalledTimes(1);
    });
});

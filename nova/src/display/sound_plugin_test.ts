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
    newTargeters,
} from './sound_plugin';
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
    soundDistance,
    worldSoundVolume,
} from './sound_attenuation';
import { getDefaultProjectileWeaponData } from
    'novadatainterface/WeaponData';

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
        expect(worldSoundVolume(1, new Position(1_380, -2_000), here)).toBe(1);
    });

    it('softens distant combat smoothly with curved rolloff and silences past 3600u', () => {
        const player = new Position(0, 0);
        expect(worldSoundVolume(1, new Position(3_600, 0), player)).toBe(0);
        expect(worldSoundVolume(1, new Position(5_000, 0), player)).toBe(0);
        const midRange = worldSoundVolume(1, new Position(1_500, 0), player);
        expect(midRange).toBeCloseTo(0.391, 2);
        const farRange = worldSoundVolume(1, new Position(2_400, 0), player);
        expect(farRange).toBeCloseTo(0.114, 2);
        expect(farRange).toBeLessThan(midRange);
    });

    it('scales the master volume rather than replacing it', () => {
        const quiet = worldSoundVolume(0.5, new Position(1_500, 0),
            new Position(0, 0));
        expect(quiet).toBeCloseTo(0.5 * distanceAttenuation(1_500), 4);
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

import 'jasmine';
import { Entity } from 'nova_ecs/entity';
import { DefaultMap } from 'nova_ecs/utils';
import { World } from 'nova_ecs/world';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { ControlStateEvent } from '../nova_plugin/control_state_event';
import { getDefaultWeaponLocalState, WeaponsComponent } from '../nova_plugin/fire_weapon_plugin';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { ArenaProtectionComponent } from '../nova_plugin/arena_protection_component';
import { SoundEvent } from '../nova_plugin/sound_event';
import {
    ActiveSecondaryWeapon,
    ChangeSecondaryEvent,
    ControlPlayerWeapons,
    SyncActiveSecondaryWeaponSystem,
} from '../nova_plugin/weapon_plugin';
import { WeaponsStateComponent } from '../nova_plugin/weapons_state';
import {
    buildDockingImpulseBuffer,
    classifySoundDspRoute,
    connectVoiceToDspBus,
    EMP_MUFFLE_IDLE_HZ,
    EMP_MUFFLE_LOW_HZ,
    explosionDelaySendGain,
    getOrCreateSfxDspBus,
    playSpaceportCueViaDspBus,
    triggerEmpAudioMuffle,
} from './sound_dsp';
import { SoundPlugin, VolumeResource } from './sound_plugin';

interface MockAudioParam {
    value: number;
    calls: Array<{ method: string; args: number[] }>;
    setValueAtTime(v: number, t: number): void;
    setTargetAtTime(v: number, t: number, tc: number): void;
    linearRampToValueAtTime(v: number, t: number): void;
    exponentialRampToValueAtTime(v: number, t: number): void;
    cancelScheduledValues(t: number): void;
}

function makeParam(initial = 0): MockAudioParam {
    const param: MockAudioParam = {
        value: initial,
        calls: [],
        setValueAtTime(v: number, t: number) {
            param.value = v;
            param.calls.push({ method: 'setValueAtTime', args: [v, t] });
        },
        setTargetAtTime(v: number, t: number, tc: number) {
            param.value = v;
            param.calls.push({ method: 'setTargetAtTime', args: [v, t, tc] });
        },
        linearRampToValueAtTime(v: number, t: number) {
            param.value = v;
            param.calls.push({ method: 'linearRampToValueAtTime', args: [v, t] });
        },
        exponentialRampToValueAtTime(v: number, t: number) {
            param.value = v;
            param.calls.push({ method: 'exponentialRampToValueAtTime', args: [v, t] });
        },
        cancelScheduledValues(t: number) {
            param.calls.push({ method: 'cancelScheduledValues', args: [t] });
        },
    };
    return param;
}

interface MockNode {
    readonly kind: string;
    readonly connections: MockNode[];
    disconnected: boolean;
    connect(target: MockNode): MockNode;
    disconnect(): void;
    gain?: MockAudioParam;
    frequency?: MockAudioParam;
    Q?: MockAudioParam;
    type?: string;
    delayTime?: MockAudioParam;
    pan?: MockAudioParam;
    buffer?: unknown;
    threshold?: MockAudioParam;
    knee?: MockAudioParam;
    ratio?: MockAudioParam;
    attack?: MockAudioParam;
    release?: MockAudioParam;
    loop?: boolean;
    playbackRate?: { value: number };
    onended?: () => void;
    start?: (when?: number) => void;
    stop?: (when?: number) => void;
}

function makeNode(kind: string, extra: Partial<MockNode> = {}): MockNode {
    const node: MockNode = {
        kind,
        connections: [],
        disconnected: false,
        connect(target: MockNode) {
            node.connections.push(target);
            return target;
        },
        disconnect() {
            node.disconnected = true;
            node.connections.length = 0;
        },
        ...extra,
    };
    return node;
}

function makeMockAudioContext(options: {
    omitDelay?: boolean;
    omitConvolver?: boolean;
    omitBiquad?: boolean;
    omitPanner?: boolean;
} = {}) {
    const destination = makeNode('destination');
    const created: MockNode[] = [];
    const ctx: Record<string, unknown> = {
        state: 'running',
        currentTime: 10.0,
        sampleRate: 44_100,
        destination,
        resume: () => Promise.resolve(),
        createGain: () => {
            const n = makeNode('gain', { gain: makeParam(1) });
            created.push(n);
            return n;
        },
        createBufferSource: () => {
            const n = makeNode('source', {
                loop: false,
                playbackRate: { value: 1 },
                start: () => undefined,
                stop: () => undefined,
            });
            created.push(n);
            return n;
        },
        createDynamicsCompressor: () => {
            const n = makeNode('compressor', {
                threshold: makeParam(-14),
                knee: makeParam(18),
                ratio: makeParam(4),
                attack: makeParam(0.004),
                release: makeParam(0.12),
            });
            created.push(n);
            return n;
        },
        createBuffer: (channels: number, length: number) => {
            const chs = Array.from({ length: channels }, () => new Float32Array(length));
            return {
                numberOfChannels: channels,
                length,
                getChannelData: (idx: number) => chs[idx]!,
            };
        },
    };
    if (!options.omitBiquad) {
        ctx.createBiquadFilter = () => {
            const n = makeNode('biquad', {
                type: 'lowpass',
                frequency: makeParam(20_000),
                Q: makeParam(0.7),
            });
            created.push(n);
            return n;
        };
    }
    if (!options.omitDelay) {
        ctx.createDelay = () => {
            const n = makeNode('delay', { delayTime: makeParam(0) });
            created.push(n);
            return n;
        };
    }
    if (!options.omitConvolver) {
        ctx.createConvolver = () => {
            const n = makeNode('convolver');
            created.push(n);
            return n;
        };
    }
    if (!options.omitPanner) {
        ctx.createStereoPanner = () => {
            const n = makeNode('panner', { pan: makeParam(0) });
            created.push(n);
            return n;
        };
    }
    return {
        ctx: ctx as unknown as AudioContext,
        created,
        destination,
    };
}

describe('sound_dsp WebAudio immersion pipeline', () => {
    it('classifies cockpit warnings, heavy explosions, cloak cues, docking reverb, and world weapons cleanly', () => {
        expect(classifySoundDspRoute('nova:371', false, false)).toBe('cockpit');
        expect(classifySoundDspRoute('nova:153', false, false)).toBe('cockpit');
        expect(classifySoundDspRoute('nova:300', true, false)).toBe('explosion');
        expect(classifySoundDspRoute('nova:303', true, false)).toBe('explosion');
        expect(classifySoundDspRoute('nova:200', true, false)).toBe('world');
        expect(classifySoundDspRoute('nova:381', false, false)).toBe('cloak');
        expect(classifySoundDspRoute('nova:380', true, false)).toBe('cloak');
        expect(classifySoundDspRoute('nova:390', false, false)).toBe('docking');
        expect(classifySoundDspRoute('nova:600', false, true)).toBe('docking');
        expect(classifySoundDspRoute('nova:600', false, false)).toBe('cockpit');
    });

    it('scales explosion delay send higher for distant capital booms than close small impacts', () => {
        const closeSmall = explosionDelaySendGain('nova:302', 1.0);
        const farCapital = explosionDelaySendGain('nova:300', 0.35);
        expect(closeSmall).toBeGreaterThan(0.05);
        expect(farCapital).toBeGreaterThan(closeSmall);
        expect(explosionDelaySendGain('nova:300', 0)).toBe(0);
    });

    it('synthesizes a non-zero deterministic stereo docking impulse buffer', () => {
        const { ctx } = makeMockAudioContext();
        const impulseA = buildDockingImpulseBuffer(ctx)!;
        const impulseB = buildDockingImpulseBuffer(ctx)!;
        expect(impulseA.numberOfChannels).toBe(2);
        const leftA = impulseA.getChannelData(0);
        const rightA = impulseA.getChannelData(1);
        const leftB = impulseB.getChannelData(0);
        let peak = 0;
        let stereoDiff = 0;
        for (let i = 0; i < leftA.length; i++) {
            expect(leftA[i]).toBe(leftB[i]);
            peak = Math.max(peak, Math.abs(leftA[i]!));
            stereoDiff += Math.abs(leftA[i]! - rightA[i]!);
        }
        expect(peak).toBeGreaterThan(0.2);
        expect(stereoDiff).toBeGreaterThan(0.5);
    });

    it('isolates cockpit warnings from world compressor/EMP muffle and feeds situational DSP sends', () => {
        const { ctx } = makeMockAudioContext();
        const bus = getOrCreateSfxDspBus(ctx, 0.5);
        const worldInput = bus.input as unknown as MockNode;
        const cockpitInput = bus.cockpitInput as unknown as MockNode;
        const masterGain = bus.masterGain as unknown as MockNode;

        // Cockpit input connects straight to masterGain, bypassing empFilter and compressor
        expect(cockpitInput.connections).toEqual([masterGain]);
        // World input goes through empFilter -> compressor -> masterGain
        expect(worldInput.connections[0]!.kind).toBe('biquad');
        expect(worldInput.connections[0]!.connections[0]!.kind).toBe('compressor');
        expect(bus.explosionSend).toBeDefined();
        expect(bus.cloakSend).toBeDefined();
        expect(bus.dockingSend).toBeDefined();

        // Heavy explosion feeds both compressed world bus and explosionSend
        const expVoiceGain = ctx.createGain();
        const expSend = connectVoiceToDspBus({
            ctx,
            bus,
            gainNode: expVoiceGain,
            id: 'nova:300',
            attenuation: 0.4,
            hasPosition: true,
            spaceportOpen: false,
            loop: false,
        });
        expect(expSend).toBeDefined();
        expect((expVoiceGain as unknown as MockNode).connections).toContain(worldInput);
        expect((expSend as unknown as MockNode).connections).toContain(bus.explosionSend as unknown as MockNode);

        // Cloak cue feeds cockpit dry bus + cloakSend
        const cloakGain = ctx.createGain();
        const cloakSend = connectVoiceToDspBus({
            ctx,
            bus,
            gainNode: cloakGain,
            id: 'nova:381',
            attenuation: 1,
            hasPosition: false,
            spaceportOpen: false,
            loop: false,
        });
        expect(cloakSend).toBeDefined();
        expect((cloakGain as unknown as MockNode).connections).toContain(cockpitInput);
        expect((cloakSend as unknown as MockNode).connections).toContain(bus.cloakSend as unknown as MockNode);

        // Regular world blaster stays dry (no send GainNode allocated)
        const blasterGain = ctx.createGain();
        const blasterSend = connectVoiceToDspBus({
            ctx,
            bus,
            gainNode: blasterGain,
            id: 'nova:200',
            attenuation: 0.8,
            hasPosition: true,
            spaceportOpen: false,
            loop: false,
        });
        expect(blasterSend).toBeUndefined();
        expect((blasterGain as unknown as MockNode).connections).toEqual([worldInput]);
    });

    it('sweeps EMP low-pass down and back up on EMP stun and debounces rapid re-triggers', () => {
        const { ctx } = makeMockAudioContext();
        const bus = getOrCreateSfxDspBus(ctx, 0.5);
        expect(triggerEmpAudioMuffle(ctx, 1.0)).toBeTrue();
        // Immediate re-trigger within 250ms debounce is ignored
        expect(triggerEmpAudioMuffle(ctx, 1.0)).toBeFalse();

        const empFilter = bus.empFilter as unknown as MockNode;
        const freqCalls = empFilter.frequency!.calls;
        expect(freqCalls.some(c => c.method === 'exponentialRampToValueAtTime' && c.args[0] === EMP_MUFFLE_LOW_HZ)).toBeTrue();
        expect(freqCalls.some(c => c.method === 'exponentialRampToValueAtTime' && c.args[0] === EMP_MUFFLE_IDLE_HZ)).toBeTrue();
    });

    it('degrades gracefully when optional WebAudio DSP constructors are unavailable', () => {
        const { ctx } = makeMockAudioContext({
            omitDelay: true,
            omitConvolver: true,
            omitBiquad: true,
            omitPanner: true,
        });
        const bus = getOrCreateSfxDspBus(ctx, 0.4);
        expect(bus.explosionSend).toBeUndefined();
        expect(bus.cloakSend).toBeUndefined();
        expect(bus.dockingSend).toBeUndefined();
        expect(bus.empFilter).toBeUndefined();
        expect(triggerEmpAudioMuffle(ctx, 1.0)).toBeFalse();
    });

    it('routes Spaceport UI cues through the docking reverb bus via playSpaceportCueViaDspBus', () => {
        const { ctx, created } = makeMockAudioContext();
        const fakeSound = {
            media: {
                buffer: ctx.createBuffer(1, 128, 44_100),
                context: { audioContext: ctx },
            },
        };
        expect(playSpaceportCueViaDspBus(fakeSound, 'nova:600', 0.4)).toBeTrue();
        expect(created.some(n => n.kind === 'convolver')).toBeTrue();
    });

    it('triggers EMP audio muffle on rising weaponsJammedSec and plays manual secondary cycle ticks in SoundPlugin', () => {
        const { ctx } = makeMockAudioContext();
        const fakeBuffer = ctx.createBuffer(1, 64, 44_100);
        const fakeSound = {
            media: {
                buffer: fakeBuffer,
                context: { audioContext: ctx },
            },
            play: jasmine.createSpy('play'),
        };
        const world = new World('sound-dsp-ecs-test');
        world.resources.set(GameDataResource, {
            data: {
                Sound: {
                    getCached: () => fakeSound,
                    get: () => Promise.resolve(fakeSound),
                },
            },
        } as never);
        world.addPlugin(SoundPlugin);
        world.resources.get(VolumeResource)!.volume = 0.5;

        // Prime activeContexts by playing one cue through SoundEvent
        world.emit(SoundEvent, { id: 'nova:150' });
        world.step();

        // Add player ship and trigger EMP jam rising edge
        const player = new Entity('player');
        player.components.set(PlayerShipSelector, undefined);
        player.components.set(ArenaProtectionComponent, {
            spawnProtected: false,
            safeOrbit: true,
            weaponsJammedSec: 1,
        });
        world.entities.set('p1', player);
        world.step();

        const bus = getOrCreateSfxDspBus(ctx, 0.5);
        const empFilter = bus.empFilter as unknown as MockNode;
        expect(empFilter.frequency!.calls.some(
            c => c.method === 'exponentialRampToValueAtTime' && c.args[0] === EMP_MUFFLE_LOW_HZ,
        )).toBeTrue();

        // Verify SecondaryCycleSoundSystem emits nova:152 ONLY on manual cycling
        const emittedIds: string[] = [];
        world.events.get(SoundEvent).subscribe(ev => emittedIds.push(ev.id));
        world.emit(ChangeSecondaryEvent, { secondary: 'nova:134', autoSelected: true, manual: false });
        world.step();
        expect(emittedIds).toEqual([]);

        world.emit(ChangeSecondaryEvent, { secondary: 'nova:134', autoSelected: true, manual: true });
        world.step();
        expect(emittedIds).toEqual(['nova:152']);

        world.removePlugin(SoundPlugin);
    });

    it('keeps ActiveSecondaryWeapon.manual non-sticky so auto-sync after manual cycling does not play nova:152', () => {
        const { ctx } = makeMockAudioContext();
        const fakeBuffer = ctx.createBuffer(1, 64, 44_100);
        const fakeSound = {
            media: {
                buffer: fakeBuffer,
                context: { audioContext: ctx },
            },
            play: jasmine.createSpy('play'),
        };
        const missileA = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:134',
            name: 'Rocket',
            fireGroup: 'secondary' as const,
            ammoType: 'unlimited' as const,
        };
        const missileB = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:135',
            name: 'Torpedo',
            fireGroup: 'secondary' as const,
            ammoType: 'unlimited' as const,
        };
        const weaponsById = new Map([
            [missileA.id, missileA],
            [missileB.id, missileB],
        ]);

        const world = new World('secondary-manual-nonsticky-test');
        world.resources.set(GameDataResource, {
            data: {
                Sound: {
                    getCached: () => fakeSound,
                    get: () => Promise.resolve(fakeSound),
                },
                Weapon: {
                    getCached: (id: string) => weaponsById.get(id),
                    get: (id: string) => Promise.resolve(weaponsById.get(id)),
                },
            },
        } as never);
        world.addSystem(SyncActiveSecondaryWeaponSystem);
        world.addSystem(ControlPlayerWeapons);
        world.addPlugin(SoundPlugin);
        world.resources.get(VolumeResource)!.volume = 0.5;

        const player = new Entity('player');
        player.components.set(PlayerShipSelector, undefined);
        player.components.set(ActiveSecondaryWeapon, { secondary: null, autoSelected: false });
        player.components.set(WeaponsStateComponent, new Map([
            [missileA.id, { count: 1, firing: false }],
            [missileB.id, { count: 1, firing: false }],
        ]));
        player.components.set(WeaponsComponent, new DefaultMap(getDefaultWeaponLocalState));
        world.entities.set('p1', player);

        const soundIds: string[] = [];
        world.events.get(SoundEvent).subscribe(ev => soundIds.push(ev.id));

        // Initial automatic selection by SyncActiveSecondaryWeaponSystem -> no manual tick
        world.step();
        expect(player.components.get(ActiveSecondaryWeapon)?.secondary).toBe(missileA.id);
        expect(soundIds).toEqual([]);

        // Manual cycle (W / nextSecondary) -> emits nova:152 ONCE, leaves component.manual = false
        world.emit(ControlStateEvent, new Map([['nextSecondary', 'start']]));
        world.step();
        expect(player.components.get(ActiveSecondaryWeapon)?.secondary).toBe(missileB.id);
        expect(player.components.get(ActiveSecondaryWeapon)?.manual).toBeFalse();
        expect(soundIds).toEqual(['nova:152']);

        // Remove active secondary so SyncActiveSecondaryWeaponSystem auto-switches back to missileA -> NO nova:152!
        soundIds.length = 0;
        player.components.get(WeaponsStateComponent)!.set(missileB.id, { count: 0, firing: false });
        world.step();
        expect(player.components.get(ActiveSecondaryWeapon)?.secondary).toBe(missileA.id);
        expect(soundIds).toEqual([]);

        world.removePlugin(SoundPlugin);
    });
});

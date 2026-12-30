import 'jasmine';
import { Entity } from 'nova_ecs/entity';
import { DefaultMap } from 'nova_ecs/utils';
import { World } from 'nova_ecs/world';
import { getDefaultBeamWeaponData, getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { MockGameData } from 'novadatainterface/MockGameData';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { AnimationComponent } from '../nova_plugin/animation_plugin';
import { BeamDataComponent } from '../nova_plugin/beam_plugin';
import { ControlStateEvent } from '../nova_plugin/control_state_event';
import { EntityBudgetPlugin } from '../nova_plugin/entity_budget';
import {
    FireWeaponPlugin,
    getDefaultWeaponLocalState,
    SourceComponent,
    WeaponEntries,
    WeaponsComponent,
} from '../nova_plugin/fire_weapon_plugin';
import { ProjectilePlugin } from '../nova_plugin/projectile_plugin';
import { PlatformResource } from '../nova_plugin/platform_plugin';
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
    buildAmbientNoiseBuffer,
    buildDockingImpulseBuffer,
    classifySoundDspRoute,
    connectVoiceToDspBus,
    disposeAmbientSpaceAudio,
    EMP_MUFFLE_IDLE_HZ,
    EMP_MUFFLE_LOW_HZ,
    explosionDelaySendGain,
    getOrCreateAmbientSpaceAudio,
    getOrCreateSfxDspBus,
    heavyWeaponDelaySendGain,
    playSpaceportCueViaDspBus,
    triggerEmpAudioMuffle,
} from './sound_dsp';
import { SoundPlugin, VolumeResource } from './sound_plugin';
import {
    SOUND_LOWPASS_MAX_HZ,
    SOUND_MAX_STEREO_PAN,
    SOUND_STEREO_PAN_WIDTH,
    worldSoundAttenuation,
    worldSoundLowpassHz,
    worldSoundPan,
} from './sound_attenuation';
import { MovementPhysicsComponent, MovementStateComponent, MovementType } from 'nova_ecs/plugins/movement_plugin';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Angle } from 'nova_ecs/datatypes/angle';
import { ShipComponent } from '../nova_plugin/ship_component';
import { RealmModeResource } from '../nova_plugin/realm';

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
                playbackRate: makeParam(1),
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
                gain: makeParam(0),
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
    ctx.createOscillator = () => {
        const n = makeNode('oscillator', {
            type: 'sine',
            frequency: makeParam(60),
            start: () => undefined,
            stop: () => undefined,
        });
        created.push(n);
        return n;
    };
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

    it('routes heavy ordnance & energy lances through the distant heavyWeaponSend reflection bus', () => {
        expect(heavyWeaponDelaySendGain('nova:215', 0.35)).toBeGreaterThan(heavyWeaponDelaySendGain('nova:215', 1.0));
        expect(heavyWeaponDelaySendGain('nova:200', 0.5)).toBe(0);

        const { ctx } = makeMockAudioContext();
        const bus = getOrCreateSfxDspBus(ctx, 0.7);
        expect(bus.heavyWeaponSend).toBeDefined();

        const railGain = ctx.createGain();
        const railSend = connectVoiceToDspBus({
            ctx,
            bus,
            gainNode: railGain,
            id: 'nova:215',
            attenuation: 0.45,
            hasPosition: true,
            spaceportOpen: false,
            loop: false,
        });
        expect(railSend).toBeDefined();
        expect((railSend as unknown as MockNode).connections).toContain(bus.heavyWeaponSend as unknown as MockNode);

        // Light blaster stays dry without heavyWeaponSend
        const lightGain = ctx.createGain();
        const lightSend = connectVoiceToDspBus({
            ctx,
            bus,
            gainNode: lightGain,
            id: 'nova:200',
            attenuation: 0.45,
            hasPosition: true,
            spaceportOpen: false,
            loop: false,
        });
        expect(lightSend).toBeUndefined();
    });

    it('synthesizes seamless ambient space audio (hull speed, solar corona, Spaceport hangar) and disposes cleanly', () => {
        const { ctx, created } = makeMockAudioContext();
        const noiseBuf = buildAmbientNoiseBuffer(ctx)!;
        expect(noiseBuf.numberOfChannels).toBe(2);
        const ch0 = noiseBuf.getChannelData(0);
        // Seamless loop boundary check: no sharp jump across wrap seam
        expect(Math.abs(ch0[0]! - ch0[ch0.length - 1]!)).toBeLessThan(0.25);

        const bus = getOrCreateSfxDspBus(ctx, 0.6);
        const ambient = getOrCreateAmbientSpaceAudio(ctx, bus)!;
        expect(ambient).toBeDefined();

        const oscNodes = created.filter(n => n.kind === 'oscillator');
        expect(oscNodes.length).toBe(2);

        // Standard hull flying near solar corona
        ambient.update({
            speedRatio: 0.8,
            solarProximity: 0.9,
            isVellos: false,
            spaceportOpen: false,
            playerPresent: true,
        });
        expect(oscNodes[0]!.frequency!.value).toBeLessThan(100);

        // Vell-os hull shifts up to crystalline harmonic register
        ambient.update({
            speedRatio: 0.8,
            solarProximity: 0,
            isVellos: true,
            spaceportOpen: false,
            playerPresent: true,
        });
        expect(oscNodes[0]!.frequency!.value).toBeGreaterThan(140);

        disposeAmbientSpaceAudio(ctx);
        for (const osc of oscNodes) {
            expect(osc.disconnected).toBeTrue();
        }
    });

    it('applies velocity Doppler pitch shift and proximity low-shelf weight in SoundPlugin and tears down ambient bed on remove', () => {
        const { ctx, created } = makeMockAudioContext();
        const fakeBuffer = ctx.createBuffer(1, 64, 44_100);
        const fakeSound = {
            media: { buffer: fakeBuffer, context: { audioContext: ctx } },
            play: () => undefined,
            stop: () => undefined,
            volume: 1,
        };

        const world = new World('audio-depth-e2e');
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.resources.set(GameDataResource, {
            data: {
                Sound: {
                    getCached: () => fakeSound,
                    get: () => Promise.resolve(fakeSound),
                },
            },
        } as never);
        world.addPlugin(SoundPlugin);
        world.resources.get(VolumeResource)!.volume = 0.6;

        const player = new Entity('player');
        player.components.set(PlayerShipSelector, undefined);
        player.components.set(ShipComponent, { id: 'nova:174' });
        player.components.set(MovementStateComponent, {
            position: new Position(500, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        player.components.set(MovementPhysicsComponent, {
            acceleration: 600,
            maxVelocity: 600,
            turnRate: 6,
            movementType: MovementType.INERTIALESS,
        });
        world.entities.set('p1', player);

        // Emit a close heavy explosion approaching the player fast -> Doppler > 1 + lowshelf proximity node!
        SoundEvent.emit(world.emit.bind(world), {
            id: 'nova:300',
            position: { x: 600, y: 0 },
            velocity: { x: -450, y: 0 },
        });
        world.step();

        const sources = created.filter(n => n.kind === 'source' && !n.loop);
        expect(sources.length).toBe(1);
        expect(sources[0]!.playbackRate!.value).toBeGreaterThan(1.05);

        const lowShelves = created.filter(n => n.kind === 'biquad' && n.type === 'lowshelf');
        expect(lowShelves.length).toBe(1);
        expect(lowShelves[0]!.gain!.value).toBeGreaterThan(2.0);

        // AmbientSpaceAudioSystem spun up oscillators on the active context and cleans them up on removePlugin
        const oscs = created.filter(n => n.kind === 'oscillator');
        expect(oscs.length).toBe(2);
        world.removePlugin(SoundPlugin);
        for (const osc of oscs) {
            expect(osc.disconnected).toBeTrue();
        }
    });

    it('keeps unity Doppler for a player firing a forward-exit projectile weapon', async () => {
        const { ctx, created } = makeMockAudioContext();
        const fakeBuffer = ctx.createBuffer(1, 64, 44_100);
        const fakeSound = {
            media: { buffer: fakeBuffer, context: { audioContext: ctx } },
            play: () => undefined,
            stop: () => undefined,
            volume: 1,
        };
        const blaster = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:200',
            name: 'Heavy Blaster',
            sound: 'nova:200',
            loopSound: false,
            exitType: 'gun' as const,
            physics: { ...getDefaultProjectileWeaponData().physics, speed: 1_500 },
        };
        const gameData = new MockGameData();
        gameData.data.Weapon.map.set(blaster.id, blaster);
        (gameData.data as unknown as { Sound: unknown }).Sound = {
            getCached: () => fakeSound,
            get: () => Promise.resolve(fakeSound),
        };

        const world = new World('player-muzzle-doppler-test');
        world.resources.set(GameDataResource, gameData);
        world.resources.set(PlatformResource, 'browser');
        world.addPlugin(DeltaPlugin);
        world.resources.set(TimeResource, { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        world.addPlugin(EntityBudgetPlugin);
        await world.addPlugin(FireWeaponPlugin);
        await world.addPlugin(ProjectilePlugin);
        world.addPlugin(SoundPlugin);
        world.resources.get(VolumeResource)!.volume = 0.6;

        const shipAnim = {
            ...getDefaultShipData().animation,
            exitPoints: {
                ...getDefaultShipData().animation.exitPoints,
                gun: [[0, -40, 0]] as [number, number, number][],
            },
        };
        const player = new Entity('player');
        player.components.set(PlayerShipSelector, undefined);
        player.components.set(AnimationComponent, shipAnim);
        player.components.set(MovementStateComponent, {
            position: new Position(0, 0),
            velocity: new Vector(0, -350),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        world.entities.set('player', player);

        const entry = (await world.resources.get(WeaponEntries)!.get(blaster.id))!;
        entry.fireFromEntityDetailed('player', 1, false, 0);
        world.step();

        const oneShots = created.filter(n => n.kind === 'source' && !n.loop);
        expect(oneShots.length).toBe(1);
        // Must stay around unity (0.96..1.04 micro-jitter), NOT pitch-shifted down to 0.90!
        expect(oneShots[0]!.playbackRate!.value).toBeGreaterThanOrEqual(0.95);
        expect(oneShots[0]!.playbackRate!.value).toBeLessThanOrEqual(1.05);

        world.removePlugin(SoundPlugin);
    });

    it('resolves parent ship velocity for looping beams so moving player beams stay at 1.0 and approaching enemy beams shift up', () => {
        const { ctx, created } = makeMockAudioContext();
        const fakeBuffer = ctx.createBuffer(1, 64, 44_100);
        const fakeSound = {
            media: { buffer: fakeBuffer, context: { audioContext: ctx } },
            play: () => undefined,
            stop: () => undefined,
            volume: 1,
        };

        const world = new World('looping-beam-doppler-test');
        world.resources.set(GameDataResource, {
            data: {
                Sound: {
                    getCached: () => fakeSound,
                    get: () => Promise.resolve(fakeSound),
                },
            },
        } as never);
        world.addPlugin(SoundPlugin);
        world.resources.get(VolumeResource)!.volume = 0.6;

        const player = new Entity('player');
        player.components.set(PlayerShipSelector, undefined);
        player.components.set(MovementStateComponent, {
            position: new Position(0, 0),
            velocity: new Vector(500, 0),
            rotation: new Angle(Math.PI / 2),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        world.entities.set('player', player);

        // Player's own forward-exit looping beam has velocity (0, 0) on the beam entity itself
        const playerBeamData = {
            ...getDefaultBeamWeaponData(),
            id: 'nova:171',
            sound: 'nova:231',
            loopSound: true,
        };
        const playerBeam = new Entity('player-beam');
        playerBeam.components.set(BeamDataComponent, playerBeamData);
        playerBeam.components.set(SourceComponent, 'player');
        playerBeam.components.set(MovementStateComponent, {
            position: new Position(30, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(Math.PI / 2),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        world.entities.set('player-beam', playerBeam);

        // Enemy ship flying rapidly toward the stationary-relative-to-beam player
        const enemy = new Entity('enemy');
        enemy.components.set(MovementStateComponent, {
            position: new Position(500, 0),
            velocity: new Vector(-300, 0),
            rotation: new Angle(-Math.PI / 2),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        world.entities.set('enemy', enemy);

        const enemyBeamData = {
            ...getDefaultBeamWeaponData(),
            id: 'nova:174',
            sound: 'nova:235',
            loopSound: true,
        };
        const enemyBeam = new Entity('enemy-beam');
        enemyBeam.components.set(BeamDataComponent, enemyBeamData);
        enemyBeam.components.set(SourceComponent, 'enemy');
        enemyBeam.components.set(MovementStateComponent, {
            position: new Position(470, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(-Math.PI / 2),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        world.entities.set('enemy-beam', enemyBeam);

        world.step();

        // Filter out ambient noise loop (first 2 loops are player beam & enemy beam)
        const loopSources = created.filter(n => n.kind === 'source' && n.loop && n.buffer === fakeBuffer);
        expect(loopSources.length).toBe(2);
        // Player's own moving beam stays at exact 1.0 (NOT +12%), full loudness, centered pan, full bandwidth
        expect(loopSources[0]!.playbackRate!.value).toBeCloseTo(1.0, 4);
        // Enemy approaching at relative closing speed 800 u/s shifts upward, with non-player headroom & right pan
        expect(loopSources[1]!.playbackRate!.value).toBeGreaterThan(1.05);

        // Walk each beam voice's exact graph: source -> lowpass -> panner -> gain
        const playerLp = loopSources[0]!.connections[0]!;
        const playerPan = playerLp.connections[0]!;
        const playerGain = playerPan.connections[0]!;
        expect(playerLp.kind).toBe('biquad');
        expect(playerLp.frequency!.value).toBeCloseTo(SOUND_LOWPASS_MAX_HZ, 1);
        expect(playerPan.kind).toBe('panner');
        expect(playerPan.pan!.value).toBeCloseTo(0, 4);
        expect(playerGain.kind).toBe('gain');
        expect(playerGain.gain!.value).toBeCloseTo(1, 4);

        const enemyLp = loopSources[1]!.connections[0]!;
        const enemyPan = enemyLp.connections[0]!;
        const enemyGain = enemyPan.connections[0]!;
        expect(enemyLp.kind).toBe('biquad');
        expect(enemyLp.frequency!.value).toBeCloseTo(worldSoundLowpassHz(470), 1);
        expect(enemyPan.kind).toBe('panner');
        expect(enemyPan.pan!.value).toBeCloseTo(
            worldSoundPan({ x: 470, y: 0 }, { x: 0, y: 0 }, SOUND_STEREO_PAN_WIDTH, SOUND_MAX_STEREO_PAN),
            4,
        );
        expect(enemyGain.kind).toBe('gain');
        expect(enemyGain.gain!.value).toBeCloseTo(worldSoundAttenuation(470, true), 4);

        world.removePlugin(SoundPlugin);
    });

    it('disposes ambient oscillators when muted and recreates cleanly on unmute, and handles throwing createBuffer safely', () => {
        // 1. Throwing createBuffer must never escape getOrCreateAmbientSpaceAudio
        const throwing = makeMockAudioContext();
        (throwing.ctx as unknown as { createBuffer: () => never }).createBuffer = () => {
            throw new Error('AudioContext closed');
        };
        const throwBus = getOrCreateSfxDspBus(throwing.ctx, 0.5);
        expect(getOrCreateAmbientSpaceAudio(throwing.ctx, throwBus)).toBeUndefined();

        // 2. Mute -> dispose oscillators & sync masterGain to 0 -> unmute -> recreate cleanly
        const { ctx, created } = makeMockAudioContext();
        const fakeBuffer = ctx.createBuffer(1, 64, 44_100);
        const fakeSound = {
            media: { buffer: fakeBuffer, context: { audioContext: ctx } },
            play: () => undefined,
            stop: () => undefined,
            volume: 1,
        };
        const world = new World('ambient-mute-cycle-test');
        world.resources.set(GameDataResource, {
            data: {
                Sound: {
                    getCached: () => fakeSound,
                    get: () => Promise.resolve(fakeSound),
                },
            },
        } as never);
        world.addPlugin(SoundPlugin);
        const vol = world.resources.get(VolumeResource)!;
        vol.volume = 0.6;

        const player = new Entity('player');
        player.components.set(PlayerShipSelector, undefined);
        player.components.set(MovementStateComponent, {
            position: new Position(400, 0),
            velocity: new Vector(300, 0),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        world.entities.set('p1', player);

        // Prime active context via a sound cue
        SoundEvent.emit(world.emit.bind(world), { id: 'nova:150' });
        world.step();

        const firstOscs = created.filter(n => n.kind === 'oscillator');
        expect(firstOscs.length).toBe(2);
        expect(firstOscs.every(o => !o.disconnected)).toBeTrue();

        // Mute via VolumeResource -> oscillators must dispose and bus masterGain must drop to 0
        vol.volume = 0;
        world.step();
        expect(firstOscs.every(o => o.disconnected)).toBeTrue();
        const bus = getOrCreateSfxDspBus(ctx, 0);
        expect((bus.masterGain as unknown as MockNode).gain!.value).toBe(0);

        // Unmute -> fresh ambient oscillators recreate cleanly
        vol.volume = 0.5;
        world.step();
        const allOscs = created.filter(n => n.kind === 'oscillator');
        expect(allOscs.length).toBe(4);
        expect(allOscs.slice(2).every(o => !o.disconnected)).toBeTrue();

        world.removePlugin(SoundPlugin);
    });
});

import 'jasmine';
import { isRight } from 'nova_ecs/either';
import { Entity } from 'nova_ecs/entity';
import { SingletonComponent, World } from 'nova_ecs/world';
import { DeltaPlugin, DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import {
    MovementPhysicsComponent,
    MovementPlugin,
    MovementStateComponent,
    MovementType,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { System } from 'nova_ecs/system';
import { getDefaultPlanetData } from
    'novadatainterface/PlanetData';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { BoardingNoticeComponent } from './boarding_notice';
import { ControlStateEvent } from './control_state_event';
import { AppliedDamageEvent } from './damage_events';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { ShipComponent } from './ship_plugin';
import { Stat } from './stat';
import { SystemIdResource } from './system_id_resource';
import {
    LANDING_ASCENT_DURATION_MS,
    LANDING_DESCENT_DURATION_MS,
    LANDING_MAX_SPEED_SQUARED,
    LANDING_RANGE_SQUARED,
    VELLOS_LANDING_DESCENT_DURATION_MS,
    LandEvent,
    LandingResult,
    LandingResultEvent,
    LandingStateComponent,
    canInitiateLanding,
    chooseLandingCandidate,
    landingCapabilities,
    landingDecision,
    landingAction,
    landingResultMessage,
    PlanetComponent,
    PlanetPlugin,
    PlanetTargetComponent,
    PlanetType,
    resolveLandingCapabilities,
    updateLandingInput,
} from './planet_plugin';
import { makePlanet } from './make_planet';
import { createInitialPlayerState, PlayerStateComponent } from './player_state';

const earth = {
    uuid: 'planet nova:128',
    id: 'nova:128',
    name: 'Earth',
    distanceSquared: 2_500,
    canLand: true,
    inhabited: true,
};

describe('planet landing selection', () => {
    it('decodes old id-only planet descriptors', () => {
        const decoded = PlanetType.decode({ id: 'nova:128' });
        expect(isRight(decoded)).toBeTrue();
        if (isRight(decoded)) {
            expect(decoded.right).toEqual({ id: 'nova:128' });
        }
    });

    it('replicates authoritative landing metadata from server data', () => {
        const entity = makePlanet({
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            flags: 571_744_335,
            techLevel: 12,
            specialTech: [14, 20],
            canLand: true,
            inhabited: true,
        });
        expect(entity.components.get(PlanetComponent)).toEqual({
            id: 'nova:128',
            name: 'Earth',
            flags: 571_744_335,
            techLevel: 12,
            specialTech: [14, 20],
            canLand: true,
            inhabited: true,
        });
    });

    it('selects retail Earth as a valid landing target', () => {
        // Parsed retail spöb 128 has landing bit 0x1 and does not have the
        // uninhabited bit 0x20.
        const retailEarthFlags = 571_744_335;
        expect(retailEarthFlags & 0x1).toBe(0x1);
        expect(retailEarthFlags & 0x20).toBe(0);
        expect(chooseLandingCandidate([earth])).toEqual(earth);
        expect(landingAction(undefined, earth, 0)).toBe('select');
        expect(landingAction(earth.uuid, earth, 0)).toBe('land');
    });

    it('derives retail eligibility from raw flags when fields are absent', () => {
        expect(landingCapabilities({
            flags: 571_744_335,
            canLand: undefined,
            inhabited: undefined,
        })).toEqual({ canLand: true, inhabited: true });
        expect(landingCapabilities({
            // Retail Jupiter (spöb nova:159): uninhabited and not landable.
            flags: 32,
            canLand: undefined,
            inhabited: undefined,
        })).toEqual({ canLand: false, inhabited: false });
        expect(landingCapabilities({
            flags: undefined,
            canLand: undefined,
            inhabited: undefined,
        })).toEqual({ canLand: undefined, inhabited: undefined });
    });

    it('prefers current server metadata over stale local JSON', () => {
        expect(resolveLandingCapabilities({
            flags: 571_744_335,
            canLand: true,
            inhabited: true,
        }, {
            flags: 32,
            canLand: false,
            inhabited: false,
        })).toEqual({ canLand: true, inhabited: true });
        expect(resolveLandingCapabilities({
            flags: 32,
        }, {
            canLand: true,
            inhabited: true,
        })).toEqual({ canLand: false, inhabited: false });
        expect(resolveLandingCapabilities({
        }, {
            canLand: true,
            inhabited: true,
        })).toEqual({ canLand: true, inhabited: true });
    });

    it('requires a release before the second landing press', () => {
        const first = updateLandingInput(false, 'start');
        expect(first).toEqual({ held: true, begin: true });
        expect(updateLandingInput(first.held, 'start').begin).toBeFalse();
        expect(updateLandingInput(first.held, 'repeat').begin).toBeFalse();

        const released = updateLandingInput(first.held, false);
        expect(released.held).toBeFalse();
        expect(updateLandingInput(released.held, 'start').begin).toBeTrue();
    });

    it('targets the closest stellar but refuses one that is not landable', () => {
        const jupiter = { ...earth, uuid: 'jupiter', id: 'nova:159',
            distanceSquared: 10, canLand: false, inhabited: false };
        const target = chooseLandingCandidate([
            jupiter,
            { ...earth, uuid: 'wormhole', id: 'nova:465',
                distanceSquared: 20, inhabited: false },
            earth,
        ]);
        expect(target).toEqual(jupiter);
        expect(landingAction(jupiter.uuid, jupiter, 0)).toBe('refuse');
    });

    it('refuses landing outside range or above the speed limit', () => {
        expect(canInitiateLanding(earth, 0)).toBeTrue();
        expect(canInitiateLanding(
            { ...earth, distanceSquared: LANDING_RANGE_SQUARED },
            0,
        )).toBeTrue();
        expect(canInitiateLanding(
            { ...earth, distanceSquared: LANDING_RANGE_SQUARED + 1 },
            0,
        )).toBeFalse();
        expect(canInitiateLanding(
            earth,
            LANDING_MAX_SPEED_SQUARED,
        )).toBeTrue();
        expect(canInitiateLanding(
            earth,
            LANDING_MAX_SPEED_SQUARED + 1,
        )).toBeFalse();
    });

    it('returns a typed reason for every legitimate rejection and lands immediately on uninhabited stellars', () => {
        expect(landingDecision(
            earth.uuid,
            { ...earth, canLand: false },
            0,
        )).toEqual({ action: 'refuse', reason: 'cannot-land' });
        // Retail EV Nova (upstream bbb49a5 / uninhab): uninhabited landable
        // stellars (spöb Flags 0x21) have no traffic control, so the first
        // press answers immediately instead of asking for clearance.
        expect(landingDecision(
            undefined,
            { ...earth, inhabited: false },
            0,
        )).toEqual({ action: 'land' });
        expect(landingDecision(
            undefined,
            { ...earth, inhabited: false, distanceSquared: LANDING_RANGE_SQUARED + 1 },
            0,
        )).toEqual({ action: 'refuse', reason: 'too-far' });
        expect(landingDecision(
            undefined,
            { ...earth, inhabited: false },
            LANDING_MAX_SPEED_SQUARED + 1,
        )).toEqual({ action: 'refuse', reason: 'too-fast' });
        expect(landingDecision(
            undefined,
            { ...earth, inhabited: false, canLand: false },
            0,
        )).toEqual({ action: 'refuse', reason: 'cannot-land' });
        // Arena/Conquest modes keep uninhabited stellars non-landable with clearance press.
        expect(landingDecision(
            undefined,
            { ...earth, inhabited: false },
            0,
            { allowUninhabited: false },
        )).toEqual({ action: 'select' });
        expect(landingDecision(
            earth.uuid,
            { ...earth, inhabited: false },
            0,
            { allowUninhabited: false },
        )).toEqual({ action: 'refuse', reason: 'uninhabited' });
        expect(landingDecision(
            earth.uuid,
            { ...earth, distanceSquared: LANDING_RANGE_SQUARED + 1 },
            0,
        )).toEqual({ action: 'refuse', reason: 'too-far' });
        expect(landingDecision(
            earth.uuid,
            earth,
            LANDING_MAX_SPEED_SQUARED + 1,
        )).toEqual({ action: 'refuse', reason: 'too-fast' });
        expect(landingDecision(
            earth.uuid,
            { ...earth, canLand: undefined },
            0,
        )).toEqual({ action: 'refuse', reason: 'metadata-unavailable' });
    });

    it('maps landing results to visible sidebar copy', () => {
        expect(landingResultMessage({
            outcome: 'selected',
            planetName: 'Earth',
        })).toContain('press L again');
        expect(landingResultMessage({
            outcome: 'rejected',
            reason: 'too-far',
            planetName: 'Earth',
        })).toBe('Earth is too far away to land.');
        expect(landingResultMessage({
            outcome: 'rejected',
            reason: 'too-fast',
            planetName: 'Earth',
        })).toBe('Slow down before landing on Earth.');
        expect(landingResultMessage({
            outcome: 'rejected',
            reason: 'uninhabited',
            planetName: 'Luna',
        })).toBe('Luna has no usable spaceport.');
        expect(landingResultMessage({
            outcome: 'rejected',
            reason: 'metadata-unavailable',
            planetName: 'Earth',
        })).toBe('Landing data for Earth is unavailable.');
    });

    it('selects planets using stellar select controls in catalog order', async () => {
        const world = new World();
        const gameData: GameDataInterface = {
            data: {
                System: {
                    getCached: (id: string) => id === 'nova:sol' ? {
                        id: 'nova:sol',
                        planets: ['nova:earth', 'nova:mars', 'nova:moon'],
                    } as any : undefined,
                    get: async () => ({} as any),
                } as any,
                Planet: {
                    get: async () => ({} as any),
                } as any,
            } as any,
        } as any;
        world.resources.set(GameDataResource, gameData);
        world.resources.set(SystemIdResource, 'nova:sol');
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(PlanetPlugin);

        const earthEntity = new Entity()
            .addComponent(PlanetComponent, { id: 'nova:earth', name: 'Earth' })
            .addComponent(MovementStateComponent, { position: new Position(0, 0), velocity: new Vector(0, 0), rotation: new Angle(0), turning: 0, turnBack: false, accelerating: 0 });
        const marsEntity = new Entity()
            .addComponent(PlanetComponent, { id: 'nova:mars', name: 'Mars' })
            .addComponent(MovementStateComponent, { position: new Position(100, 0), velocity: new Vector(0, 0), rotation: new Angle(0), turning: 0, turnBack: false, accelerating: 0 });

        world.entities.set('earth', earthEntity);
        world.entities.set('mars', marsEntity);

        const player = new Entity()
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlanetTargetComponent, { target: undefined });
        world.entities.set('player', player);

        const controlState = new Map([['selectStellar2', 'start']]);
        world.emit(ControlStateEvent, controlState as any);
        world.step();

        expect(player.components.get(PlanetTargetComponent)?.target).toBe('mars');
    });

    it('skips and untargets stellars the local pilot destroyed', async () => {
        const world = new World();
        world.resources.set(GameDataResource, {
            data: {
                System: { getCached: () => ({ id: 'nova:sol', planets: ['nova:earth', 'nova:mars'] }) },
                Planet: { get: async () => ({}) },
            },
        } as any);
        world.resources.set(SystemIdResource, 'nova:sol');
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(PlanetPlugin);
        const movement = () => ({ position: new Position(0, 0), velocity: new Vector(0, 0),
            rotation: new Angle(0), turning: 0, turnBack: false, accelerating: 0 });
        world.entities.set('earth', new Entity()
            .addComponent(PlanetComponent, { id: 'nova:earth', name: 'Earth' })
            .addComponent(MovementStateComponent, movement()));
        world.entities.set('mars', new Entity()
            .addComponent(PlanetComponent, { id: 'nova:mars', name: 'Mars' })
            .addComponent(MovementStateComponent, movement()));
        const state = createInitialPlayerState();
        state.destroyedStellars = ['nova:earth'];
        const player = new Entity()
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, state)
            .addComponent(PlanetTargetComponent, { target: 'earth' });
        world.entities.set('player', player);
        world.step();
        expect(player.components.get(PlanetTargetComponent)?.target).toBeUndefined();

        world.emit(ControlStateEvent, new Map([['selectStellar1', 'start']]) as any);
        world.step();
        expect(player.components.get(PlanetTargetComponent)?.target).toBe('mars');
    });

    it('glides into the planet over 900ms before emitting LandEvent and ignores repeated L presses', async () => {
        const world = new World('landing-descent-test');
        const time = { time: 1_000, delta_ms: 150, delta_s: 0.15, frame: 0 };
        world.resources.set(TimeResource, time);
        world.resources.set(PlatformResource, 'browser');
        world.resources.set(GameDataResource, {
            data: {
                System: { getCached: () => undefined },
                Planet: { get: async () => ({}) },
            },
        } as any);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(PlanetPlugin);

        const landedEvents: Array<{ id: string; uuid: string; elapsedAtEvent?: number }> = [];
        const results: LandingResult[] = [];
        world.addSystem(new System({
            name: 'CaptureLandEvents',
            events: [LandEvent],
            args: [LandEvent, SingletonComponent] as const,
            step(ev) {
                landedEvents.push({
                    ...ev,
                    elapsedAtEvent: player.components.get(LandingStateComponent)?.elapsedMs,
                });
            },
        }));
        world.addSystem(new System({
            name: 'CaptureLandingResults',
            events: [LandingResultEvent],
            args: [LandingResultEvent, SingletonComponent] as const,
            step(ev) { results.push(ev); },
        }));

        world.entities.set('earth', new Entity('Earth')
            .addComponent(PlanetComponent, {
                id: 'nova:128',
                name: 'Earth',
                canLand: true,
                inhabited: true,
            })
            .addComponent(MovementStateComponent, {
                position: new Position(400, 100),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            }));

        const player = new Entity('player')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
            .addComponent(MovementStateComponent, {
                position: new Position(200, 100),
                velocity: new Vector(20, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            });
        world.entities.set('player', player);
        world.step(); // run providers

        // First L selects Earth
        world.emitNow(ControlStateEvent, new Map([['land', 'start']]) as any, ['player']);
        world.emitNow(ControlStateEvent, new Map([['land', false]]) as any, ['player']);
        expect(player.components.has(LandingStateComponent)).toBeFalse();

        // Second L initiates 900ms descent (does NOT emit LandEvent immediately!)
        world.emitNow(ControlStateEvent, new Map([['land', 'start']]) as any, ['player']);
        world.emitNow(ControlStateEvent, new Map([['land', false]]) as any, ['player']);
        const state = player.components.get(LandingStateComponent);
        expect(state).toBeDefined();
        expect(state?.phase).toBe('descending');
        expect(state?.durationMs).toBe(LANDING_DESCENT_DURATION_MS);
        expect(landedEvents.length).toBe(0);

        // Repeated L tap mid-descent must NOT abort or reset descent
        world.step(); // +150ms & flushes queued LandingResultEvent
        expect(results[results.length - 1]).toEqual({ outcome: 'descending', planetName: 'Earth' });
        world.emitNow(ControlStateEvent, new Map([['land', 'start']]) as any, ['player']);
        world.emitNow(ControlStateEvent, new Map([['land', false]]) as any, ['player']);
        expect(player.components.get(LandingStateComponent)?.elapsedMs).toBe(150);

        // Mid-way (450ms): ship has smoothly glided halfway toward Earth
        world.step(); // 300ms
        world.step(); // 450ms
        const midPos = player.components.get(MovementStateComponent)!.position;
        expect(midPos.x).toBeGreaterThan(250);
        expect(midPos.x).toBeLessThan(350);
        expect(landedEvents.length).toBe(0);

        // Complete the remaining 450ms -> snaps to planet and fires LandEvent SYNCHRONOUSLY
        // while LandingStateComponent is still at durationMs (preventing a 1-frame pop-back flash)!
        world.step(); // 600ms
        world.step(); // 750ms
        world.step(); // 900ms (fires LandEvent synchronously!)
        expect(player.components.has(LandingStateComponent)).toBeFalse();
        expect(player.components.get(MovementStateComponent)!.position.x).toBeCloseTo(400, 3);
        expect(landedEvents).toEqual([{
            id: 'nova:128',
            uuid: 'earth',
            elapsedAtEvent: LANDING_DESCENT_DURATION_MS,
        }]);
    });

    it('aborts landing descent immediately on manual pilot input or combat damage (AppliedDamageEvent & replicated HP drop)', async () => {
        const world = new World('landing-abort-test');
        const time = { time: 2_000, delta_ms: 100, delta_s: 0.1, frame: 0 };
        world.resources.set(TimeResource, time);
        world.resources.set(PlatformResource, 'browser');
        world.resources.set(GameDataResource, {
            data: { System: { getCached: () => undefined }, Planet: { get: async () => ({}) } },
        } as any);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(PlanetPlugin);

        const results: LandingResult[] = [];
        world.addSystem(new System({
            name: 'CaptureResults',
            events: [LandingResultEvent],
            args: [LandingResultEvent, SingletonComponent] as const,
            step(ev) { results.push(ev); },
        }));

        world.entities.set('earth', new Entity('Earth')
            .addComponent(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true })
            .addComponent(MovementStateComponent, {
                position: new Position(100, 0), velocity: new Vector(0, 0),
                rotation: new Angle(0), turning: 0, turnBack: false, accelerating: 0,
            }));

        const player = new Entity('player')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0), velocity: new Vector(0, 0),
                rotation: new Angle(0), turning: 0, turnBack: false, accelerating: 0,
            });
        world.entities.set('player', player);
        world.step();

        const startDescent = () => {
            player.components.get(PlanetTargetComponent)!.target = 'earth';
            world.emitNow(ControlStateEvent, new Map([['land', 'start']]) as any, ['player']);
            world.emitNow(ControlStateEvent, new Map([['land', false]]) as any, ['player']);
            expect(player.components.get(LandingStateComponent)?.phase).toBe('descending');
        };

        // 1. Manual thrust abort
        startDescent();
        world.emitNow(ControlStateEvent, new Map([['accelerate', 'start']]) as any, ['player']);
        expect(player.components.has(LandingStateComponent)).toBeFalse();
        world.step(); // flush queued LandingResultEvent
        expect(results[results.length - 1]).toEqual({ outcome: 'rejected', reason: 'aborted' });
        expect(landingResultMessage({ outcome: 'rejected', reason: 'aborted' })).toBe('Landing aborted.');

        // 2. AppliedDamageEvent abort
        startDescent();
        world.emitNow(AppliedDamageEvent, { shield: 15, armor: 0, damager: 'raider', fromExplosion: false }, ['player']);
        expect(player.components.has(LandingStateComponent)).toBeFalse();
        world.step();
        expect(results[results.length - 1]).toEqual({ outcome: 'rejected', reason: 'damaged' });
        expect(landingResultMessage({ outcome: 'rejected', reason: 'damaged' })).toBe('Landing aborted — under fire!');

        // 3. Client-side replicated shield drop abort
        startDescent();
        world.step();
        player.components.get(ShieldComponent)!.current = 80;
        world.step();
        expect(player.components.has(LandingStateComponent)).toBeFalse();
        world.step();
        expect(results[results.length - 1]).toEqual({ outcome: 'rejected', reason: 'damaged' });
    });

    it('interrupts a client-owned descending player on the server and posts a BoardingNoticeComponent', async () => {
        const world = new World('server-landing-interrupt-test');
        world.resources.set(TimeResource, { time: 5_000, delta_ms: 16, delta_s: 0.016, frame: 0 });
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, {
            data: { System: { getCached: () => undefined }, Planet: { get: async () => ({}) } },
        } as any);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(PlanetPlugin);

        const remotePlayer = new Entity('remote-player')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(MultiplayerData, { owner: 'client-42' })
            .addComponent(MovementStateComponent, {
                position: new Position(50, 0), velocity: new Vector(0, 0),
                rotation: new Angle(0), turning: 0, turnBack: false, accelerating: 0,
            })
            .addComponent(LandingStateComponent, {
                phase: 'descending' as const,
                planetId: 'nova:128',
                planetUuid: 'earth',
                planetX: 0,
                planetY: 0,
                startX: 50,
                startY: 0,
                startedAt: 4_800,
                elapsedMs: 200,
                durationMs: LANDING_DESCENT_DURATION_MS,
            });
        world.entities.set('remote-player', remotePlayer);
        world.step();

        world.emitNow(AppliedDamageEvent, { shield: 20, armor: 0, damager: 'attacker', fromExplosion: false }, ['remote-player']);
        expect(remotePlayer.components.has(LandingStateComponent)).toBeFalse();
        expect(remotePlayer.components.get(BoardingNoticeComponent)?.text).toBe('Landing aborted — under fire!');
    });

    it('preserves full movement control during ascending takeoff and sends zero per-tick DeltaMaker updates for elapsedMs', async () => {
        const world = new World('landing-takeoff-delta-test');
        const time = { time: 1_000, delta_ms: 160, delta_s: 0.16, frame: 0 };
        world.resources.set(TimeResource, time);
        world.resources.set(PlatformResource, 'browser');
        world.resources.set(GameDataResource, {
            data: { System: { getCached: () => undefined }, Planet: { get: async () => ({}) } },
        } as any);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(PlanetPlugin);

        const deltaMaker = world.resources.get(DeltaResource)!;
        const player = new Entity('player')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, {
                position: new Position(10, 20),
                velocity: new Vector(120, -40),
                rotation: new Angle(0.5),
                turning: 1,
                turnBack: false,
                accelerating: 1,
            })
            .addComponent(LandingStateComponent, {
                phase: 'ascending' as const,
                planetId: 'nova:128',
                planetUuid: 'earth',
                planetX: 10,
                planetY: 20,
                startX: 10,
                startY: 20,
                startedAt: 1_000,
                elapsedMs: 0,
                durationMs: LANDING_ASCENT_DURATION_MS,
            });
        world.entities.set('player', player);
        deltaMaker.track(player);
        // Prime initial snapshot baseline
        deltaMaker.getDelta(player);

        // Step once (+160ms): movement is untouched AND DeltaMaker emits zero delta for elapsedMs!
        world.step();
        const mov = player.components.get(MovementStateComponent)!;
        expect(mov.velocity.x).toBe(120);
        expect(mov.accelerating).toBe(1);
        expect(mov.turning).toBe(1);
        expect(player.components.get(LandingStateComponent)?.elapsedMs).toBe(160);
        const midDelta = deltaMaker.getDelta(player);
        expect(midDelta?.componentDeltas?.has(LandingStateComponent.name) ?? false).toBeFalse();

        // Advance remaining 320ms -> LandingStateComponent cleans up cleanly
        world.step(); // 320ms
        world.step(); // 480ms
        expect(player.components.has(LandingStateComponent)).toBeFalse();
        const removeDelta = deltaMaker.getDelta(player);
        expect(removeDelta?.removeComponents?.has(LandingStateComponent.name)).toBeTrue();
    });

    it('allows Vell-os hulls to initiate fast landing at any cruise speed while clearing inertialess targetSpeed and keeping range/hostility checks', async () => {
        expect(landingDecision(earth.uuid, earth, LANDING_MAX_SPEED_SQUARED * 10)).toEqual({
            action: 'refuse',
            reason: 'too-fast',
        });
        expect(landingDecision(earth.uuid, earth, LANDING_MAX_SPEED_SQUARED * 10, {
            ignoreSpeedLimit: true,
        })).toEqual({ action: 'land' });
        // Out-of-range and hostile ports MUST still be refused for Vell-os hulls at high speed!
        expect(landingDecision(
            earth.uuid,
            { ...earth, distanceSquared: LANDING_RANGE_SQUARED + 1 },
            LANDING_MAX_SPEED_SQUARED * 10,
            { ignoreSpeedLimit: true },
        )).toEqual({ action: 'refuse', reason: 'too-far' });
        expect(landingDecision(earth.uuid, earth, LANDING_MAX_SPEED_SQUARED * 10, {
            ignoreSpeedLimit: true,
            hostilePort: true,
        })).toEqual({ action: 'refuse', reason: 'hostile-port' });

        const world = new World('vellos-fast-landing');
        world.resources.set(TimeResource, { time: 2_000, delta_ms: 120, delta_s: 0.12, frame: 1 });
        world.resources.set(GameDataResource, {
            data: { System: { getCached: () => undefined }, Planet: { get: async () => ({}) } },
        } as any);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(PlanetPlugin);

        const planet = makePlanet({
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            canLand: true,
            inhabited: true,
        });
        planet.components.set(MovementStateComponent, {
            position: new Position(0, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            turning: 0,
            turnBack: false,
            accelerating: 0,
        });
        world.entities.set('earth', planet);

        const player = new Entity('vellos-player')
            .addComponent(ShipComponent, { id: 'nova:174' }) // Vell-os Arrow (inertialess)
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, { ...createInitialPlayerState(), shipId: 'nova:174' })
            .addComponent(PlanetTargetComponent, { target: 'earth' })
            .addComponent(MovementPhysicsComponent, {
                acceleration: 300,
                maxVelocity: 180,
                movementType: MovementType.INERTIALESS,
                turnRate: 4,
            })
            .addComponent(MovementStateComponent, {
                position: new Position(20, 0),
                velocity: new Vector(180, 0),
                rotation: new Angle(Math.PI / 2),
                turning: 0,
                turnBack: true,
                accelerating: 0,
                targetSpeed: 180,
            });
        world.entities.set('vellos-player', player);

        const landedIds: string[] = [];
        world.events.get(LandEvent).subscribe(({ id }) => landedIds.push(id));

        // Hydrate LandingInputComponent via initial step before pressing L
        world.step();
        // Reset position near Earth after initial cruise step
        player.components.get(MovementStateComponent)!.position = new Position(20, 0);
        player.components.get(MovementStateComponent)!.velocity = new Vector(180, 0);
        player.components.get(MovementStateComponent)!.targetSpeed = 180;

        world.emit(ControlStateEvent, new Map([['land', 'start']]));
        // First step triggers AttemptLandingSystem (starts 220ms descent, clears targetSpeed=0 & velocity=0)
        // and runs MovementSystem + LandingLifecycleSystem without re-accelerating!
        world.step();
        const landing = player.components.get(LandingStateComponent);
        const midMov = player.components.get(MovementStateComponent)!;
        expect(landing?.phase).toBe('descending');
        expect(landing?.durationMs).toBe(VELLOS_LANDING_DESCENT_DURATION_MS);
        expect(midMov.targetSpeed).toBe(0);
        expect(midMov.velocity.length).toBe(0);
        expect(midMov.turnBack).toBeFalse();

        // Aborting descent on a separate inertialess Vell-os must NOT rocket away from stale targetSpeed!
        world.emit(ControlStateEvent, new Map([['turnLeft', 'start']]));
        world.step();
        expect(player.components.has(LandingStateComponent)).toBeFalse();
        expect(player.components.get(MovementStateComponent)!.targetSpeed).toBe(0);
        expect(player.components.get(MovementStateComponent)!.velocity.length).toBe(0);

        // Re-initiate landing at full cruise speed and complete in two 120ms ticks (240ms >= 220ms)
        player.components.get(MovementStateComponent)!.velocity = new Vector(180, 0);
        player.components.get(MovementStateComponent)!.targetSpeed = 180;
        world.emit(ControlStateEvent, new Map([['land', false], ['turnLeft', false]]));
        world.step();
        player.components.get(MovementStateComponent)!.position = new Position(20, 0);
        world.emit(ControlStateEvent, new Map([['land', 'start']]));
        world.step(); // 120ms
        world.step(); // 240ms >= 220ms -> lands cleanly with targetSpeed=0
        expect(landedIds).toEqual(['nova:128']);
        expect(player.components.get(MovementStateComponent)!.targetSpeed).toBe(0);
        expect(player.components.get(MovementStateComponent)!.velocity.length).toBe(0);
    });
});

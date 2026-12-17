import 'jasmine';
import { Entity } from 'nova_ecs/entity';
import { PlanetComponent } from '../nova_plugin/planet_plugin';
import { ShipComponent } from '../nova_plugin/ship_plugin';
import { AnimationGraphicComponent } from './animation_graphic_plugin';
import {
    flightSceneReadiness,
    isFlightSceneReady,
    waitForFlightScene,
} from './flight_scene_ready';

function ship(id: string, drawn = false): Entity {
    const entity = new Entity();
    entity.components.set(ShipComponent, { id });
    if (drawn) {
        entity.components.set(AnimationGraphicComponent, { built: true, managed: { disposed: false } } as never);
    }
    return entity;
}

function planet(id: string, drawn = false): Entity {
    const entity = new Entity();
    entity.components.set(PlanetComponent, { id });
    if (drawn) {
        entity.components.set(AnimationGraphicComponent, { built: true, managed: { disposed: false } } as never);
    }
    return entity;
}

describe('flight scene readiness', () => {
    it('waits for the player hull and every planet in the system', () => {
        const entities = new Map<string, Entity>([
            ['player', ship('nova:128')],
            ['planet nova:128', planet('nova:128', true)],
        ]);
        const notYet = flightSceneReadiness(entities, 'player', 1);
        expect(notYet.playerReady).toBeFalse();
        expect(notYet.planetsReady).toBeTrue();
        expect(isFlightSceneReady(notYet)).toBeFalse();

        entities.set('player', ship('nova:128', true));
        expect(isFlightSceneReady(
            flightSceneReadiness(entities, 'player', 1))).toBeTrue();
    });

    it('keeps the scene closed while a planet sprite is still loading', () => {
        const entities = new Map<string, Entity>([
            ['player', ship('nova:128', true)],
            ['planet nova:128', planet('nova:128')],
            ['planet nova:129', planet('nova:129', true)],
        ]);
        const readiness = flightSceneReadiness(entities, 'player', 2);
        expect(readiness.planetsReady).toBeFalse();
        expect(isFlightSceneReady(readiness)).toBeFalse();
    });

    it('waits for nearby ships already in the world', () => {
        const entities = new Map<string, Entity>([
            ['player', ship('nova:128', true)],
            ['planet nova:128', planet('nova:128', true)],
            ['trader', ship('nova:129')],
        ]);
        expect(isFlightSceneReady(
            flightSceneReadiness(entities, 'player', 1))).toBeFalse();
    });

    it('does not mistake an attached but loading graphic for a drawn ship', () => {
        const player = ship('nova:128', true);
        player.components.get(AnimationGraphicComponent)!.built = false;
        expect(isFlightSceneReady(flightSceneReadiness(
            new Map([['player', player]]), 'player', 0))).toBeFalse();
    });

    it('does not accept a disposed graphic', () => {
        const player = ship('nova:128');
        player.components.set(AnimationGraphicComponent, {
            built: true, managed: { disposed: true },
        } as never);
        expect(isFlightSceneReady(flightSceneReadiness(
            new Map([['player', player]]), 'player', 0))).toBeFalse();
    });

    it('keeps pumping while unrelated async world work is pending', async () => {
        let now = 0;
        let steps = 0;
        const entities = new Map([['player', ship('nova:128')]]);
        const ready = await waitForFlightScene({
            step: () => {
                if (++steps === 3) entities.set('player', ship('nova:128', true));
            },
            afterStep: () => new Promise<void>(() => {}),
            entities: () => entities,
            playerUuid: 'player', expectedPlanetCount: 0,
            now: () => now, sleep: async ms => { now += ms; },
            timeoutMs: 1000,
        });
        expect(ready).toBeTrue();
        expect(steps).toBeGreaterThanOrEqual(3);
    });

    it('pumps until the scene is drawn and the snapshot has had a chance to arrive',
        async () => {
            const entities = new Map<string, Entity>([
                ['player', ship('nova:128')],
            ]);
            let now = 0;
            let steps = 0;
            let snapshotRequested = false;

            const ready = await waitForFlightScene({
                step: () => {
                    steps += 1;
                    if (steps === 1) {
                        snapshotRequested = true;
                    }
                    if (steps === 2) {
                        entities.set('player', ship('nova:128', true));
                        entities.set('planet nova:128', planet('nova:128', true));
                    }
                },
                entities: () => entities,
                playerUuid: 'player',
                expectedPlanetCount: 1,
                snapshotRequested: () => snapshotRequested,
                now: () => now,
                sleep: async ms => {
                    now += ms;
                },
                timeoutMs: 2_000,
                snapshotGraceMs: 30,
                stableFrames: 2,
            });

            expect(ready).toBeTrue();
            expect(steps).toBeGreaterThanOrEqual(2);
        });

    it('recovers cleanly when a server-destroyed planet leaves fewer planets than expected', async () => {
        const entities = new Map<string, Entity>([
            ['player', ship('nova:128', true)],
            ['planet nova:128', planet('nova:128', true)],
        ]);
        let now = 0;
        const ready = await waitForFlightScene({
            step: () => undefined,
            entities: () => entities,
            playerUuid: 'player',
            expectedPlanetCount: 2,
            snapshotRequested: () => true,
            now: () => now,
            sleep: async ms => {
                now += ms;
            },
            timeoutMs: 10_000,
            snapshotGraceMs: 250,
            stableFrames: 2,
        });
        expect(ready).toBeTrue();
        expect(now).toBeLessThan(4_000);
    });

    it('exits immediately and stops calling onProgress when shouldAbort returns true', async () => {
        const entities = new Map<string, Entity>([
            ['player', ship('nova:128', false)],
        ]);
        let now = 0;
        let steps = 0;
        let progressCalls = 0;
        let aborted = false;
        const ready = await waitForFlightScene({
            step: () => {
                steps += 1;
                if (steps === 2) {
                    aborted = true;
                }
            },
            entities: () => entities,
            playerUuid: 'player',
            expectedPlanetCount: 1,
            now: () => now,
            sleep: async ms => {
                now += ms;
            },
            timeoutMs: 10_000,
            shouldAbort: () => aborted,
            onProgress: () => {
                progressCalls += 1;
            },
        });
        expect(ready).toBeFalse();
        expect(steps).toBe(2);
        expect(progressCalls).toBe(1);
    });
});

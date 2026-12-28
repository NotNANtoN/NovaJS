import 'jasmine';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { isPolarisHullId, isVellosHullId, usesChemicalExhaust } from '../nova_plugin/fuel';
import { ShipExhaustParticleSystem } from './particles_plugin';
import { computeVellosGlowAlpha, ShipAnimationSystem } from './ship_animation_plugin';

describe('ShipAnimationSystem', () => {
    function makeMockSprite() {
        return {
            pixiSprite: {
                visible: false,
                alpha: 1,
                blendMode: 'normal',
                tint: 0xffffff,
            },
        };
    }

    function makeMockAnimation() {
        const sprites = new Map<string, any>([
            ['baseImage', makeMockSprite()],
            ['glowImage', makeMockSprite()],
            ['shieldImage', makeMockSprite()],
            ['lightImage', makeMockSprite()],
            ['weapImage', makeMockSprite()],
        ]);
        return { sprites } as any;
    }

    const ship = { id: 'test_ship' } as any;
    const weaponsState = new Map<string, any>();
    const gameData = {
        data: {
            Weapon: {
                getCached: () => undefined,
            },
        },
    } as any;
    const time = { time: 1000, delta_ms: 16, delta_s: 0.016, frame: 60 };
    const ionized = false;
    const ionizationColor = { color: 0x888888 } as any;

    it('illuminates glowImage with additive blend when accelerating', () => {
        const animation = makeMockAnimation();
        const glowSprite = animation.sprites.get('glowImage')!.pixiSprite;

        // Not accelerating -> hidden
        ShipAnimationSystem.step(
            ship, weaponsState, gameData, animation, time, ionized, ionizationColor,
            { accelerating: 0 } as any, undefined, undefined, undefined, undefined,
        );
        expect(glowSprite.visible).toBe(false);

        // Accelerating -> visible, blendMode 'add', alpha > 0
        ShipAnimationSystem.step(
            ship, weaponsState, gameData, animation, time, ionized, ionizationColor,
            { accelerating: 1 } as any, undefined, undefined, undefined, undefined,
        );
        expect(glowSprite.visible).toBe(true);
        expect(glowSprite.blendMode).toBe('add');
        expect(glowSprite.alpha).toBeGreaterThan(0.5);
    });

    it('drives Vell-os blue glow proportionally to cruise speed even with thrust released, and hides on disabled/destroying hulls', () => {
        const animation = makeMockAnimation();
        const glowSprite = animation.sprites.get('glowImage')!.pixiSprite;
        const vellosArrow = { id: 'nova:174' } as any;
        const phys = { maxVelocity: 127.5 } as any;

        // At rest -> hidden
        ShipAnimationSystem.step(
            vellosArrow, weaponsState, gameData, animation, { ...time, time: 0 }, ionized, ionizationColor,
            { accelerating: 0, velocity: new Vector(0, 0) } as any, undefined, phys, undefined, undefined,
        );
        expect(glowSprite.visible).toBe(false);

        // Cruising slowly with thrust released -> dimly visible
        ShipAnimationSystem.step(
            vellosArrow, weaponsState, gameData, animation, { ...time, time: 0 }, ionized, ionizationColor,
            { accelerating: 0, velocity: new Vector(30, 0) } as any, undefined, phys, undefined, undefined,
        );
        expect(glowSprite.visible).toBe(true);
        expect(glowSprite.blendMode).toBe('add');
        const slowAlpha = glowSprite.alpha;
        expect(slowAlpha).toBeGreaterThan(0.1);
        expect(slowAlpha).toBeLessThan(0.6);

        // Cruising at full speed with thrust released -> bright blue glow
        ShipAnimationSystem.step(
            vellosArrow, weaponsState, gameData, animation, { ...time, time: 0 }, ionized, ionizationColor,
            { accelerating: 0, velocity: new Vector(127.5, 0) } as any, undefined, phys, undefined, undefined,
        );
        expect(glowSprite.visible).toBe(true);
        expect(glowSprite.alpha).toBeGreaterThan(slowAlpha);
        expect(glowSprite.alpha).toBeGreaterThan(0.85);

        // Unhydrated MovementPhysicsComponent falls back cleanly without throwing
        ShipAnimationSystem.step(
            vellosArrow, weaponsState, gameData, animation, { ...time, time: 0 }, ionized, ionizationColor,
            { accelerating: 0, velocity: new Vector(127.5, 0) } as any, undefined, undefined, undefined, undefined,
        );
        expect(glowSprite.visible).toBe(true);
        expect(glowSprite.alpha).toBeGreaterThan(0.8);

        // Disabled drifting Vell-os hull -> glow turns off
        ShipAnimationSystem.step(
            vellosArrow, weaponsState, gameData, animation, { ...time, time: 0 }, ionized, ionizationColor,
            { accelerating: 0, velocity: new Vector(127.5, 0) } as any, undefined, phys, true as any, undefined,
        );
        expect(glowSprite.visible).toBe(false);

        // Exploding / destroying drifting Vell-os hull -> glow turns off
        ShipAnimationSystem.step(
            vellosArrow, weaponsState, gameData, animation, { ...time, time: 0 }, ionized, ionizationColor,
            { accelerating: 0, velocity: new Vector(127.5, 0) } as any, undefined, phys, undefined, true as any,
        );
        expect(glowSprite.visible).toBe(false);

        // Helper monotonicity & non-finite timeMs safety
        expect(computeVellosGlowAlpha(0, 127.5, false, 0)).toBe(0);
        expect(computeVellosGlowAlpha(127.5, 127.5, false, 0))
            .toBeGreaterThan(computeVellosGlowAlpha(40, 127.5, false, 0));
        expect(Number.isFinite(computeVellosGlowAlpha(100, 127.5, false, Number.NaN))).toBeTrue();
        expect(computeVellosGlowAlpha(100, 127.5, false, Number.NaN)).toBeGreaterThan(0.5);
    });

    it('suppresses chemical exhaust and RCS puffs on Vell-os and Polaris hulls while keeping them on conventional hulls', () => {
        expect(isVellosHullId('nova:174')).toBeTrue();
        expect(isPolarisHullId('nova:159')).toBeTrue(); // Dragon
        expect(isPolarisHullId('nova:180')).toBeTrue(); // Rebel Dragon
        expect(isPolarisHullId('nova:164')).toBeTrue(); // Raven
        expect(isPolarisHullId('nova:256')).toBeTrue(); // Playable Polaris Zephyr
        expect(isPolarisHullId('nova:172')).toBeFalse(); // Federation RAGE Gunboat

        expect(usesChemicalExhaust('nova:173')).toBeFalse(); // Vell-os Dart
        expect(usesChemicalExhaust('nova:174')).toBeFalse(); // Vell-os Arrow
        expect(usesChemicalExhaust('nova:175')).toBeFalse(); // Vell-os Javelin
        expect(usesChemicalExhaust('nova:159')).toBeFalse(); // Polaris Dragon
        expect(usesChemicalExhaust('nova:186')).toBeFalse(); // Polaris Zephyr (variant)
        expect(usesChemicalExhaust('nova:256')).toBeFalse(); // Polaris Zephyr (playable)
        expect(usesChemicalExhaust('nova:128')).toBeTrue();  // Shuttle
        expect(usesChemicalExhaust('nova:172')).toBeTrue();  // Fed RAGE Gunboat

        const runExhaust = (shipId: string) => {
            const added: unknown[] = [];
            const container = { addParticle: (p: unknown) => added.push(p) } as any;
            const activeList: any[] = [];
            const movement = {
                position: new Position(0, 0),
                velocity: new Vector(40, 0),
                rotation: new Angle(0),
                accelerating: 1,
                turning: 1,
            } as any;
            ShipExhaustParticleSystem.step(
                { id: shipId } as any,
                movement,
                container,
                activeList,
                { time: 1000, delta_ms: 16, delta_s: 0.016, frame: 4 },
                undefined,
            );
            return activeList.length;
        };

        expect(runExhaust('nova:174')).toBe(0); // Vell-os Arrow
        expect(runExhaust('nova:159')).toBe(0); // Polaris Dragon
        expect(runExhaust('nova:128')).toBeGreaterThan(0); // Shuttle emits exhaust + RCS
    });

    it('flashes shieldImage with additive blend when taking shield damage and fades over time', () => {
        const animation = makeMockAnimation();
        const shieldSprite = animation.sprites.get('shieldImage')!.pixiSprite;
        const shieldStat = { current: 100, max: 100 };

        // Initial state at full shields -> hidden
        ShipAnimationSystem.step(
            ship, weaponsState, gameData, animation, { ...time, time: 1000 }, ionized, ionizationColor,
            undefined, shieldStat as any, undefined, undefined, undefined,
        );
        expect(shieldSprite.visible).toBe(false);

        // Takes damage (100 -> 80) -> shield flash triggers
        shieldStat.current = 80;
        ShipAnimationSystem.step(
            ship, weaponsState, gameData, animation, { ...time, time: 1050 }, ionized, ionizationColor,
            undefined, shieldStat as any, undefined, undefined, undefined,
        );
        expect(shieldSprite.visible).toBe(true);
        expect(shieldSprite.blendMode).toBe('add');
        expect(shieldSprite.alpha).toBeGreaterThan(0);

        // After flash duration (160ms after 1050ms = 1210ms) -> hidden again
        ShipAnimationSystem.step(
            ship, weaponsState, gameData, animation, { ...time, time: 1250 }, ionized, ionizationColor,
            undefined, shieldStat as any, undefined, undefined, undefined,
        );
        expect(shieldSprite.visible).toBe(false);
    });

    it('blinks running lights periodically', () => {
        const animation = makeMockAnimation();
        const lightSprite = animation.sprites.get('lightImage')!.pixiSprite;

        // At time = 500 (500 % 2000 < 1000) -> on
        ShipAnimationSystem.step(
            ship, weaponsState, gameData, animation, { ...time, time: 500 }, ionized, ionizationColor,
            undefined, undefined, undefined, undefined, undefined,
        );
        expect(lightSprite.visible).toBe(true);

        // At time = 1500 (1500 % 2000 >= 1000) -> off
        ShipAnimationSystem.step(
            ship, weaponsState, gameData, animation, { ...time, time: 1500 }, ionized, ionizationColor,
            undefined, undefined, undefined, undefined, undefined,
        );
        expect(lightSprite.visible).toBe(false);
    });
});

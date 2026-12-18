import 'jasmine';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { BOUNDARY, Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import {
    MovementPhysics,
    MovementPhysicsComponent,
    MovementState,
    MovementStateComponent,
    MovementType,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import {
    addAllySeparationHazard,
    addExplosionHazard,
    addProjectileHazard,
    clearContextRings,
    CONTEXT_DIRECTIONS,
    evaluateCombatTacticSteering,
    getAiManeuverState,
    normalizeAngleDiff,
    resolveContextSteering,
    selectOrbitSignWithHysteresis,
} from './ai_steering';
import { BayPlugin } from './bay_plugin';
import {
    FEDERATION_GOVT,
    scoreEnemyTargetUtility,
} from './conquest_config';
import {
    DamagedEvent,
    DeathPlugin,
    DisabledComponent,
} from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { AttackIntentComponent, OwnerComponent, SourceComponent } from './fire_weapon_plugin';
import { approachTarget, fleeFromTarget } from './flight_controller';
import { GameDataResource } from './game_data_resource';
import { GovernmentData } from './govt_relations';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import {
    ChooseRandomTargetAI,
    ChooseRandomTargetComponent,
    FollowAI,
    FollowComponent,
    GovtComponent,
    makeNpc,
    NpcCombatRoleComponent,
    NpcFleeComponent,
    NpcPlugin,
    ShootAllWeaponsAI,
    ShootAllWeaponsComponent,
} from './npc_plugin';
import { RETALIATION_SWITCH_COOLDOWN_MS } from './npc_hostility';
import { PatrolComponent, PatrolPlugin } from './patrol_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { ProjectileComponent } from './projectile_data';
import { applyFlightCommand, steerTowardPoint } from './ship_actions';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import { Stat } from './stat';
import { TargetComponent } from './target_component';
import { NpcWeaponFuelComponent, NpcWeaponFuelRechargeSystem } from './weapon_plugin';
import { WeaponsStateComponent } from './weapons_state';

const FIGHTER_PHYSICS: MovementPhysics = {
    acceleration: 240,
    maxVelocity: 360,
    movementType: MovementType.INERTIAL,
    turnRate: 4.0,
};

function movAt(x: number, y: number, rotation = 0, vx = 0, vy = 0): MovementState {
    return {
        accelerating: 0,
        position: new Position(x, y),
        rotation: new Angle(rotation),
        turnBack: false,
        turning: 0,
        velocity: new Vector(vx, vy),
    };
}

describe('16-Direction Context Steering & Core AI Mechanics', () => {
    it('executes dogfight committed timed breakaway arcs without 3-tick flickering', () => {
        const interest = new Float32Array(CONTEXT_DIRECTIONS);
        const danger = new Float32Array(CONTEXT_DIRECTIONS);
        const entityKey = {};
        const state = getAiManeuverState(entityKey, 'fighter-1');
        const out = { headingRad: 0, throttle: 0, score: 0, maxDanger: 0, hasDirection: false };

        // 1. Far flank approach (650u away, target due East = +PI/2): sweeps off-axis by ±25°-42°
        clearContextRings(interest, danger);
        evaluateCombatTacticSteering({
            tactic: 'dogfight',
            selfUuid: 'fighter-1',
            state,
            nowMs: 1_000,
            toTargetX: 650,
            toTargetY: 0,
            distance: 650,
            toTargetAngleRad: Math.PI / 2,
            leadAngleRad: Math.PI / 2,
            currentHeadingRad: Math.PI / 2,
            closingSpeed: 100,
            maxVelocity: 360,
            effectiveRange: 500,
            baseStandoff: 300,
            shipMass: 20,
            interest,
            danger,
            out,
        });
        const flankDiff = Math.abs(normalizeAngleDiff(Math.PI / 2, out.headingRad));
        expect(flankDiff).toBeGreaterThan(0.35);
        expect(flankDiff).toBeLessThan(0.95);

        // 2. Closing inside 140u triggers a committed 1.8s–2.5s breakaway arc (~135° away)
        clearContextRings(interest, danger);
        evaluateCombatTacticSteering({
            tactic: 'dogfight',
            selfUuid: 'fighter-1',
            state,
            nowMs: 2_000,
            toTargetX: 110,
            toTargetY: 0,
            distance: 110,
            toTargetAngleRad: Math.PI / 2,
            leadAngleRad: Math.PI / 2,
            currentHeadingRad: Math.PI / 2,
            closingSpeed: 180,
            maxVelocity: 360,
            effectiveRange: 500,
            baseStandoff: 300,
            shipMass: 20,
            interest,
            danger,
            out,
        });
        expect(state.breakawayUntil).toBeGreaterThanOrEqual(3_800);
        expect(state.breakawayUntil).toBeLessThanOrEqual(4_500);
        const breakawayAngleDiff = Math.abs(normalizeAngleDiff(Math.PI / 2, out.headingRad));
        expect(breakawayAngleDiff).toBeGreaterThan(1.8);

        // 3. Even 1 second later at 200u (outside breakaway trigger dist), fighter STAYS committed to breakaway!
        clearContextRings(interest, danger);
        evaluateCombatTacticSteering({
            tactic: 'dogfight',
            selfUuid: 'fighter-1',
            state,
            nowMs: 3_000,
            toTargetX: 200,
            toTargetY: 0,
            distance: 200,
            toTargetAngleRad: Math.PI / 2,
            leadAngleRad: Math.PI / 2,
            currentHeadingRad: out.headingRad,
            closingSpeed: -120,
            maxVelocity: 360,
            effectiveRange: 500,
            baseStandoff: 300,
            shipMass: 20,
            interest,
            danger,
            out,
        });
        expect(Math.abs(normalizeAngleDiff(Math.PI / 2, out.headingRad))).toBeGreaterThan(1.8);
    });

    it('kites tangentially for turreted skirmishers, drifts-and-shoots for fixed-forward skirmishers, and backpedals when rushed inside 0.55x range', () => {
        const interest = new Float32Array(CONTEXT_DIRECTIONS);
        const danger = new Float32Array(CONTEXT_DIRECTIONS);
        const state = getAiManeuverState({}, 'skirmisher-1');
        const out = { headingRad: 0, throttle: 0, score: 0, maxDanger: 0, hasDirection: false };

        // 1. Turreted skirmisher (hasFixedForwardPrimary: false) at 0.8 * 800 = 640u, target East (+PI/2): orbits tangentially
        clearContextRings(interest, danger);
        evaluateCombatTacticSteering({
            tactic: 'skirmish',
            selfUuid: 'skirmisher-1',
            state,
            nowMs: 1_000,
            toTargetX: 640,
            toTargetY: 0,
            distance: 640,
            toTargetAngleRad: Math.PI / 2,
            leadAngleRad: Math.PI / 2,
            currentHeadingRad: 0,
            closingSpeed: 0,
            maxVelocity: 260,
            effectiveRange: 800,
            baseStandoff: 600,
            shipMass: 450,
            hasFixedForwardPrimary: false,
            interest,
            danger,
            out,
        });
        const tangentOffset = Math.abs(normalizeAngleDiff(Math.PI / 2, out.headingRad));
        expect(tangentOffset).toBeGreaterThan(1.1);
        expect(tangentOffset).toBeLessThan(2.0);

        // 2. Fixed-forward/beam skirmisher in firing envelope [440, 800]: coasts (throttle = 0) and aims straight at leadAngleRad!
        clearContextRings(interest, danger);
        evaluateCombatTacticSteering({
            tactic: 'skirmish',
            selfUuid: 'skirmisher-1',
            state,
            nowMs: 1_100,
            toTargetX: 640,
            toTargetY: 0,
            distance: 640,
            toTargetAngleRad: Math.PI / 2,
            leadAngleRad: Math.PI / 2,
            currentHeadingRad: 0,
            closingSpeed: 0,
            maxVelocity: 260,
            effectiveRange: 800,
            baseStandoff: 600,
            shipMass: 450,
            hasFixedForwardPrimary: true,
            interest,
            danger,
            out,
        });
        expect(Math.abs(normalizeAngleDiff(Math.PI / 2, out.headingRad))).toBeLessThan(0.01);
        expect(out.throttle).toBe(0);

        // 3. Enemy rushes inside 0.55 * 800 = 440u (at 300u): skirmisher thrusts AWAY (~-PI/2)
        clearContextRings(interest, danger);
        evaluateCombatTacticSteering({
            tactic: 'skirmish',
            selfUuid: 'skirmisher-1',
            state,
            nowMs: 1_200,
            toTargetX: 300,
            toTargetY: 0,
            distance: 300,
            toTargetAngleRad: Math.PI / 2,
            leadAngleRad: Math.PI / 2,
            currentHeadingRad: -Math.PI / 2,
            closingSpeed: 150,
            maxVelocity: 260,
            effectiveRange: 800,
            baseStandoff: 600,
            shipMass: 450,
            hasFixedForwardPrimary: true,
            interest,
            danger,
            out,
        });
        const awayErr = Math.abs(normalizeAngleDiff(-Math.PI / 2, out.headingRad));
        expect(awayErr).toBeLessThan(0.5);
    });

    it('holds committed CW/CCW orbit direction with hysteresis in broadside tactic without flickering', () => {
        const state = getAiManeuverState({}, 'carrier-1');
        // Initial heading slightly favors CW (+1) relative to target due East (PI/2 -> CW tangent = PI)
        const sign1 = selectOrbitSignWithHysteresis(state, Math.PI - 0.1, Math.PI / 2, 1_000);
        expect(sign1).toBe(1);

        // Small jitter crossing the radial bisector (heading = PI/2 - 0.15) within lock window MUST NOT flip!
        const sign2 = selectOrbitSignWithHysteresis(state, Math.PI / 2 - 0.15, Math.PI / 2, 1_500);
        expect(sign2).toBe(1);

        // Even after lock expires, small edge bias (< 0.85 rad margin) MUST NOT flip!
        const sign3 = selectOrbitSignWithHysteresis(state, Math.PI / 2 - 0.15, Math.PI / 2, 4_000);
        expect(sign3).toBe(1);

        // Only a decisive alignment with the opposite tangent after lock expires flips cleanly
        const sign4 = selectOrbitSignWithHysteresis(state, 0.0, Math.PI / 2, 4_100);
        expect(sign4).toBe(-1);
    });

    it('jukes incoming hostile projectiles, avoids dying ship explosions, and separates from close allies via the danger ring', () => {
        const interest = new Float32Array(CONTEXT_DIRECTIONS);
        const danger = new Float32Array(CONTEXT_DIRECTIONS);
        const out = { headingRad: 0, throttle: 0, score: 0, maxDanger: 0, hasDirection: false };

        // 1. Incoming projectile straight ahead from North (0, -180) flying South (0, +500) -> tca = 0.36s
        clearContextRings(interest, danger);
        // Ship wants to fly North (0 rad), but projectile is incoming along North!
        interest[0] = 1.0;
        const hitHazard = addProjectileHazard(
            interest, danger,
            0, 0, 0, 0, 22,
            0, -180, 0, 500,
        );
        expect(hitHazard).toBeTrue();
        resolveContextSteering(interest, danger, 0, out);
        // Must deflect sharply off North (0 rad) to juke the shot!
        expect(Math.abs(normalizeAngleDiff(0, out.headingRad))).toBeGreaterThan(0.75);

        // 2. Dying capital ship directly ahead (North at y = -120) -> steers away
        clearContextRings(interest, danger);
        interest[0] = 0.9;
        expect(addExplosionHazard(interest, danger, 0, 0, 0, -120, 320)).toBeTrue();
        resolveContextSteering(interest, danger, 0, out);
        expect(Math.abs(normalizeAngleDiff(0, out.headingRad))).toBeGreaterThan(1.4);

        // 3. Friendly ship stacked right next to us on the East (+40, 0) -> separates away from East
        clearContextRings(interest, danger);
        interest[4] = 0.7; // East
        expect(addAllySeparationHazard(interest, danger, 0, 0, 40, 0)).toBeTrue();
        resolveContextSteering(interest, danger, Math.PI / 2, out);
        expect(Math.abs(normalizeAngleDiff(Math.PI / 2, out.headingRad))).toBeGreaterThan(0.9);
    });

    it('steers across toroidal ±BOUNDARY wraps in approachTarget, fleeFromTarget, and FollowAI', () => {
        // Ship at +9920, target at -9920 -> shortest wrapped displacement is +160 (East = +PI/2), NOT -19840 (West)!
        const selfMov = movAt(BOUNDARY - 80, 0, Math.PI / 2);
        const targetMov = movAt(-BOUNDARY + 80, 0, 0);
        const cmd = approachTarget(selfMov, targetMov, FIGHTER_PHYSICS, { standoff: 0 });
        expect(cmd.turnTo).not.toBeNull();
        expect(Math.abs(normalizeAngleDiff(Math.PI / 2, cmd.turnTo!.angle))).toBeLessThan(0.1);

        // Fleeing from target at -9920 while at +9920 should fly West (-PI/2) away from the wrapped neighbor!
        const fleeCmd = fleeFromTarget(selfMov, targetMov, FIGHTER_PHYSICS, { distance: 500 });
        expect(fleeCmd.turnTo).not.toBeNull();
        expect(Math.abs(normalizeAngleDiff(-Math.PI / 2, fleeCmd.turnTo!.angle))).toBeLessThan(0.1);

        // Full FollowAI world test across ±BOUNDARY
        const world = new World('wrapped-follow-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, {
            data: { Weapon: { getCached: () => undefined } },
        } as unknown as GameDataInterface);
        world.addSystem(FollowAI);

        const npc = new Entity('npc')
            .addComponent(MovementStateComponent, movAt(BOUNDARY - 120, 0, Math.PI / 2))
            .addComponent(MovementPhysicsComponent, FIGHTER_PHYSICS)
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(),
                inherentAI: 3,
                physics: { ...getDefaultShipData().physics, mass: 20, turnRate: 4.0 },
            })
            .addComponent(TargetComponent, { target: 'target' })
            .addComponent(FollowComponent, undefined)
            .addComponent(MultiplayerData, { owner: 'server' });
        const target = new Entity('target')
            .addComponent(MovementStateComponent, movAt(-BOUNDARY + 120, 0));
        world.entities.set('npc', npc);
        world.entities.set('target', target);

        world.step();
        const turnTo = npc.components.get(MovementStateComponent)!.turnTo as Angle;
        expect(turnTo).toBeInstanceOf(Angle);
        // Wrapped distance is 240u due East (+PI/2) -> fighter aims East, NOT West!
        expect(Math.abs(normalizeAngleDiff(Math.PI / 2, turnTo.angle))).toBeLessThan(0.25);
    });

    it('never forces fullThrust accelerating = 1 when nose is misaligned (> pi/3) or when braking near a destination', () => {
        // Nose facing South (PI), target due North (0 rad) -> misaligned by PI (> PI/3)
        const misaligned = movAt(0, 800, Math.PI);
        applyFlightCommand(
            misaligned,
            { turnTo: new Angle(0), accelerating: 0, turnBack: false },
            { fullThrust: true },
        );
        expect(misaligned.accelerating).toBe(0);

        // Fast ship approaching planet at (0, 0) from (0, 120) moving North at 350 u/s:
        // approachTarget wants to reverse/brake; steerTowardPoint(fullThrust: true) MUST NOT slingshot!
        const fastApproacher = movAt(0, 120, 0, 0, -350);
        steerTowardPoint(fastApproacher, new Position(0, 0), FIGHTER_PHYSICS, { fullThrust: true });
        expect(fastApproacher.accelerating).toBe(0);
    });

    it('advances patrol waypoints smoothly at cruise speed without stopping to speed <= 20', async () => {
        const world = new World('smooth-patrol-test');
        world.resources.set(PlatformResource, 'node');
        await world.addPlugin(PatrolPlugin);

        const patroller = new Entity('patroller')
            .addComponent(PatrolComponent, {
                guardPost: [0, 0],
                radius: 900,
                waypoint: [0, -900],
                direction: 1,
            })
            .addComponent(NpcCombatRoleComponent, 'military')
            // Passing within waypoint tolerance at high cruise speed (220 u/s)!
            .addComponent(MovementStateComponent, movAt(30, -900, Math.PI / 2, 220, 0))
            .addComponent(MovementPhysicsComponent, FIGHTER_PHYSICS)
            .addComponent(MultiplayerData, { owner: 'server' });
        world.entities.set('patroller', patroller);

        world.step();

        const patrol = patroller.components.get(PatrolComponent)!;
        // Must have advanced immediately to the next waypoint without braking to speed <= 20!
        expect(patrol.waypoint![0]).toBeGreaterThan(500);
        expect(patroller.components.get(MovementStateComponent)!.turnBack).toBeFalse();
    });

    it('matches moving carrier velocity when returning bay fighters dock via ReturnAI', async () => {
        const { FireWeaponPlugin } = await import('./fire_weapon_plugin');
        const { ReturnComponent } = await import('./bay_plugin');
        const world = new World('bay-return-velocity-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, { data: { Weapon: { getCached: () => undefined } } } as unknown as GameDataInterface);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(TimePlugin);
        await world.addPlugin(FireWeaponPlugin);
        await world.addPlugin(BayPlugin);

        const carrier = new Entity('carrier')
            .addComponent(MovementStateComponent, movAt(0, 0, Math.PI / 2, 60, 0))
            .addComponent(MultiplayerData, { owner: 'server' });
        // Fighter is close to carrier (-50, 0) but moving way too fast (+350 u/s East) toward it:
        // velocity-matching ReturnAI must turn to brake instead of holding accelerating = 1 straight past it!
        const fighter = new Entity('fighter')
            .addComponent(MovementStateComponent, movAt(-50, 0, Math.PI / 2, 350, 0))
            .addComponent(MovementPhysicsComponent, FIGHTER_PHYSICS)
            .addComponent(OwnerComponent, { owner: 'carrier' })
            .addComponent(SourceComponent, 'carrier')
            .addComponent(ReturnComponent, undefined)
            .addComponent(MultiplayerData, { owner: 'server' });
        world.entities.set('carrier', carrier);
        world.entities.set('fighter', fighter);

        world.step();
        const fMov = fighter.components.get(MovementStateComponent)!;
        // Must output an Angle heading (braking West = -PI/2) and withhold thrust while turning around!
        expect(fMov.turnTo).toBeInstanceOf(Angle);
        expect(Math.abs(normalizeAngleDiff(-Math.PI / 2, (fMov.turnTo as Angle).angle))).toBeLessThan(0.2);
        expect(fMov.accelerating).toBe(0);
    });
});

describe('Smart Weapon Discipline, Anti-Dogpile & Anti-Stunlock', () => {
    it('respects turret blind spots, keeps turrets firing while retreating, and holds direct fire when an ally is in line of fire', () => {
        const weaponsData: Record<string, unknown> = {
            frontGun: {
                id: 'frontGun',
                type: 'ProjectileWeaponData',
                fireGroup: 'primary',
                guidance: 'unguided',
                physics: { speed: 600 },
                shotDuration: 2_000,
                damage: { shield: 15, armor: 15 },
            },
            blindTurret: {
                id: 'blindTurret',
                type: 'ProjectileWeaponData',
                fireGroup: 'primary',
                guidance: 'turret',
                turretBlindSpots: { front: false, side: false, back: true },
                physics: { speed: 600 },
                shotDuration: 2_000,
                damage: { shield: 15, armor: 15 },
            },
            rearTurret: {
                id: 'rearTurret',
                type: 'ProjectileWeaponData',
                fireGroup: 'primary',
                guidance: 'turret',
                physics: { speed: 600 },
                shotDuration: 2_000,
                damage: { shield: 15, armor: 15 },
            },
        };
        const gameData = {
            data: { Weapon: { getCached: (id: string) => weaponsData[id] } },
        } as unknown as GameDataInterface;

        const world = new World('weapon-discipline-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, gameData);
        world.addSystem(ShootAllWeaponsAI);

        const weapons = new Map([
            ['frontGun', { count: 1, firing: false }],
            ['blindTurret', { count: 1, firing: false }],
            ['rearTurret', { count: 1, firing: false }],
        ]);
        // Shooter at (0, 0) facing North (0 rad), enemy due South (0, +250) -> behind shooter!
        const shooter = new Entity('shooter')
            .addComponent(MovementStateComponent, movAt(0, 0, 0))
            .addComponent(ShipComponent, { id: 'nova:141' })
            .addComponent(GovtComponent, { id: FEDERATION_GOVT })
            .addComponent(WeaponsStateComponent, weapons)
            .addComponent(TargetComponent, { target: 'enemy' })
            .addComponent(ShootAllWeaponsComponent, undefined)
            .addComponent(NpcFleeComponent, { threat: 'enemy', distance: 500, reason: 'retreat' as const })
            .addComponent(MultiplayerData, { owner: 'server' });
        const enemy = new Entity('enemy')
            .addComponent(MovementStateComponent, movAt(0, 250, 0))
            .addComponent(ShipComponent, { id: 'nova:154' })
            .addComponent(GovtComponent, { id: 129 });
        world.entities.set('shooter', shooter);
        world.entities.set('enemy', enemy);

        world.step();
        // While retreating: forward gun stays off, back-blind turret respects its rear blind spot,
        // and 360° rearTurret KEEPS FIRING defensively!
        expect(weapons.get('frontGun')!.firing).toBeFalse();
        expect(weapons.get('blindTurret')!.firing).toBeFalse();
        expect(weapons.get('rearTurret')!.firing).toBeTrue();

        // Now place a friendly Federation ship directly between shooter (0, 0) and enemy (0, 250) at (0, 120):
        const ally = new Entity('ally')
            .addComponent(MovementStateComponent, movAt(0, 120, 0))
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(GovtComponent, { id: FEDERATION_GOVT });
        world.entities.set('ally', ally);

        world.step();
        // Friendly-fire LOF check must hold fire so we don't shoot through our ally's back!
        expect(weapons.get('rearTurret')!.firing).toBeFalse();
    });

    it('conserves heavy torpedoes against dying ships and slow unguided rockets against fast receding targets', () => {
        const weaponsData: Record<string, unknown> = {
            heavyTorp: {
                id: 'heavyTorp',
                type: 'ProjectileWeaponData',
                fireGroup: 'secondary',
                guidance: 'guided',
                exitType: 'guided',
                physics: { speed: 320 },
                shotDuration: 4_000,
                damage: { shield: 90, armor: 90 },
            },
            slowRocket: {
                id: 'slowRocket',
                type: 'ProjectileWeaponData',
                fireGroup: 'secondary',
                guidance: 'rocket',
                physics: { speed: 200 },
                shotDuration: 3_000,
                damage: { shield: 35, armor: 35 },
            },
        };
        const gameData = {
            data: { Weapon: { getCached: (id: string) => weaponsData[id] } },
        } as unknown as GameDataInterface;

        const world = new World('ordnance-conservation-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, gameData);
        world.addSystem(ShootAllWeaponsAI);

        const weapons = new Map([
            ['heavyTorp', { count: 1, firing: false }],
            ['slowRocket', { count: 1, firing: false }],
        ]);
        const shooter = new Entity('shooter')
            .addComponent(MovementStateComponent, movAt(0, 0, Math.PI / 2))
            .addComponent(ShipComponent, { id: 'nova:141' })
            .addComponent(WeaponsStateComponent, weapons)
            .addComponent(TargetComponent, { target: 'enemy' })
            .addComponent(ShootAllWeaponsComponent, undefined)
            .addComponent(MultiplayerData, { owner: 'server' });
        // Enemy is nearly dead (< 15% armor, tiny HP) AND receding at 220 u/s (outrunning 200 u/s rocket!)
        const enemy = new Entity('enemy')
            .addComponent(MovementStateComponent, movAt(250, 0, Math.PI / 2, 220, 0))
            .addComponent(ShipComponent, { id: 'nova:154' })
            .addComponent(ShieldComponent, new Stat({ current: 0, max: 300, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 300, recharge: 0 }));
        world.entities.set('shooter', shooter);
        world.entities.set('enemy', enemy);

        world.step();
        expect(weapons.get('heavyTorp')!.firing).toBeFalse();
        expect(weapons.get('slowRocket')!.firing).toBeFalse();
    });

    it('passively recharges NpcWeaponFuelComponent for NPCs so energy weapons do not run permanently dry', () => {
        const world = new World('npc-fuel-recharge-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, {
            time: 1_000,
            delta_ms: 500,
            delta_s: 0.5,
            frame: 1,
        });
        world.addSystem(NpcWeaponFuelRechargeSystem);

        const npc = new Entity('energy-npc')
            .addComponent(NpcWeaponFuelComponent, { current: 0 })
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), fuelCapacity: 400 })
            .addComponent(MultiplayerData, { owner: 'server' });
        world.entities.set('energy-npc', npc);

        world.step();
        expect(npc.components.get(NpcWeaponFuelComponent)!.current).toBeGreaterThan(0);
    });

    it('prevents ProvocationSystem stunlock when two players alternate hits and ignores disabled targets in ChooseRandomTargetAI', async () => {
        const gov128: GovernmentData = {
            id: 'nova:128', name: 'Fed', prefix: '', classes: [1], allies: [], enemies: [2],
        };
        const gov129: GovernmentData = {
            id: 'nova:129', name: 'Enemy', prefix: '', classes: [2], allies: [], enemies: [1],
        };
        const gameData = {
            data: {
                Govt: {
                    get: async (id: string) => id === 'nova:128' ? gov128 : gov129,
                    getCached: (id: string) => id === 'nova:128' ? gov128 : gov129,
                },
                Weapon: { getCached: () => undefined },
            },
        } as unknown as GameDataInterface;

        const world = new World('anti-stunlock-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, gameData);
        const time = { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 };
        world.resources.set(TimeResource, time);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(DeathPlugin);
        await world.addPlugin(NpcPlugin);

        const p1 = new Entity('player-1')
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(MovementStateComponent, movAt(100, 0))
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MultiplayerData, { owner: 'p1' });
        const p2 = new Entity('player-2')
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(MovementStateComponent, movAt(-100, 0))
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MultiplayerData, { owner: 'p2' });
        const victim = makeNpc({ ...getDefaultShipData(), id: 'nova:141', name: 'Destroyer' })
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(NpcCombatRoleComponent, 'military')
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(ChooseRandomTargetComponent, { interval: 5_000 })
            .addComponent(ShieldComponent, new Stat({ current: 500, max: 500, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 500, max: 500, recharge: 0 }));

        const shot1 = new Entity('shot-1')
            .addComponent(SourceComponent, 'player-1')
            .addComponent(AttackIntentComponent, { target: 'victim' })
            .addComponent(ProjectileComponent, { id: 'w1' });
        const shot2 = new Entity('shot-2')
            .addComponent(SourceComponent, 'player-2')
            .addComponent(AttackIntentComponent, { target: 'victim' })
            .addComponent(ProjectileComponent, { id: 'w1' });

        world.entities.set('player-1', p1);
        world.entities.set('player-2', p2);
        world.entities.set('victim', victim);
        world.entities.set('shot-1', shot1);
        world.entities.set('shot-2', shot2);

        // Hit 1 from player-1 locks onto player-1
        world.emitNow(DamagedEvent, {
            damage: { shield: 20, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'shot-1',
        }, ['victim']);
        expect(victim.components.get(TargetComponent)!.target).toBe('player-1');

        // Alternating hit from player-2 200ms later MUST NOT stunlock-flip target!
        time.time = 1_200;
        world.emitNow(DamagedEvent, {
            damage: { shield: 20, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'shot-2',
        }, ['victim']);
        expect(victim.components.get(TargetComponent)!.target).toBe('player-1');

        // After cooldown elapses AND player-2 deals clearly higher damage (>= 1.5x), target switches cleanly!
        time.time = 1_000 + RETALIATION_SWITCH_COOLDOWN_MS + 100;
        world.emitNow(DamagedEvent, {
            damage: { shield: 40, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'shot-2',
        }, ['victim']);
        expect(victim.components.get(TargetComponent)!.target).toBe('player-2');

        // Disabled target test in ChooseRandomTargetAI (remove provoked players first):
        world.entities.delete('player-1');
        world.entities.delete('player-2');
        const disabledEnemy = new Entity('disabled-enemy')
            .addComponent(ShipComponent, { id: 'nova:155' })
            .addComponent(MovementStateComponent, movAt(50, 0))
            .addComponent(GovtComponent, { id: 129 })
            .addComponent(DisabledComponent, true)
            .addComponent(MultiplayerData, { owner: 'server' });
        const liveEnemy = new Entity('live-enemy')
            .addComponent(ShipComponent, { id: 'nova:155' })
            .addComponent(MovementStateComponent, movAt(400, 0))
            .addComponent(GovtComponent, { id: 129 })
            .addComponent(MultiplayerData, { owner: 'server' });
        const hunter = new Entity('hunter')
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), id: 'nova:144', name: 'Hunter', inherentAI: 3 })
            .addComponent(MovementStateComponent, movAt(0, 0))
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(NpcCombatRoleComponent, 'military')
            .addComponent(TargetComponent, { target: 'disabled-enemy' })
            .addComponent(ChooseRandomTargetComponent, { interval: 0, nextTime: 0 })
            .addComponent(MultiplayerData, { owner: 'server' });
        // Mark hunter as NpcAI
        const hunterNpc = makeNpc({ ...getDefaultShipData(), id: 'nova:144', name: 'Hunter', inherentAI: 3 });
        for (const [c, v] of hunterNpc.components) {
            if (!hunter.components.has(c)) hunter.components.set(c, v);
        }
        world.entities.set('disabled-enemy', disabledEnemy);
        world.entities.set('live-enemy', liveEnemy);
        world.entities.set('hunter', hunter);
        // Prime both self (128) and enemy (129) government caches
        world.step();
        await new Promise(resolve => setTimeout(resolve, 0));
        time.time += 1_000;
        world.step();
        await new Promise(resolve => setTimeout(resolve, 0));
        time.time += 1_000;
        world.step();
        expect(ChooseRandomTargetAI).toBeDefined();
        expect(hunter.components.get(TargetComponent)!.target).toBe('live-enemy');
    });

    it('applies anti-dogpile saturation penalty, target-switch hysteresis, and cruiser-vs-shuttle priority in scoreEnemyTargetUtility', () => {
        // 1. Anti-dogpile: an unengaged enemy at 400u beats a heavily dogpiled enemy (3 attackers) at 320u
        const dogpiled = scoreEnemyTargetUtility({
            distance: 320,
            selfTier: 3,
            targetTier: 3,
            targetHealthRatio: 1,
            isSquadTarget: false,
            isLastAttacker: false,
            alreadyTargetedByCount: 3,
        });
        const unengaged = scoreEnemyTargetUtility({
            distance: 400,
            selfTier: 3,
            targetTier: 3,
            targetHealthRatio: 1,
            isSquadTarget: false,
            isLastAttacker: false,
            alreadyTargetedByCount: 0,
        });
        expect(unengaged).toBeGreaterThan(dogpiled);

        // 2. Hysteresis: current target beats a slightly closer rival
        const currentScore = scoreEnemyTargetUtility({
            distance: 380,
            selfTier: 3,
            targetTier: 3,
            targetHealthRatio: 1,
            isSquadTarget: false,
            isLastAttacker: false,
            isCurrentTarget: true,
        });
        const slightlyCloser = scoreEnemyTargetUtility({
            distance: 320,
            selfTier: 3,
            targetTier: 3,
            targetHealthRatio: 1,
            isSquadTarget: false,
            isLastAttacker: false,
            isCurrentTarget: false,
        });
        expect(currentScore).toBeGreaterThan(slightlyCloser);

        // 3. Cruiser (Tier 5) prioritizes an enemy Cruiser (Tier 5) over a harmless Shuttle (Tier 0)
        const vsCruiser = scoreEnemyTargetUtility({
            distance: 500,
            selfTier: 5,
            targetTier: 5,
            targetHealthRatio: 1,
            targetPower: 14,
            isSquadTarget: false,
            isLastAttacker: false,
        });
        const vsShuttle = scoreEnemyTargetUtility({
            distance: 350,
            selfTier: 5,
            targetTier: 0,
            targetHealthRatio: 1,
            targetPower: 1,
            isSquadTarget: false,
            isLastAttacker: false,
        });
        expect(vsCruiser).toBeGreaterThan(vsShuttle);
    });

    it('fires fixed forward beam/gun weapons during skirmish drift-and-shoot kiting in FollowAI + ShootAllWeaponsAI', async () => {
        const world = new World('skirmish-beam-firing-test');
        const beamWeapon = {
            type: 'BeamWeaponData',
            id: 'nova:beam-1',
            name: 'Polaris Beam',
            fireGroup: 'primary',
            guidance: 'beam',
            beamAnimation: { length: 800, width: 4, beamColor: 0xff0000, coronaColor: 0xffffff, coronaFalloff: 2 },
            damage: { shield: 20, armor: 20 },
            reload: 100,
        };
        const gameData = {
            data: {
                Weapon: {
                    getCached: (id: string) => (id === 'nova:beam-1' ? beamWeapon : undefined),
                },
            },
        } as unknown as GameDataInterface;
        world.resources.set(GameDataResource, gameData);
        world.resources.set(PlatformResource, 'node');
        await world.addPlugin(TimePlugin);
        world.addSystem(FollowAI);
        world.addSystem(ShootAllWeaponsAI);

        const time = world.resources.get(TimeResource)!;
        time.time = 5_000;

        // Skirmisher escort with fixed forward beam at 600u (inside [440, 800] firing envelope), facing East (+PI/2)
        const skirmisherWeapons = new Map([
            ['nova:beam-1', { count: 1, firing: false, target: undefined as string | undefined }],
        ]);
        const skirmisherMov = movAt(0, 0, Math.PI / 2, 0, 0);
        const skirmisher = new Entity('skirmisher')
            .addComponent(ShipComponent, { id: 'nova:145' })
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(),
                id: 'nova:145',
                name: 'Beam Escort',
                inherentAI: 3,
                physics: { ...getDefaultShipData().physics, mass: 450, turnRate: 2.5, speed: 260 },
            })
            .addComponent(MovementStateComponent, skirmisherMov)
            .addComponent(MovementPhysicsComponent, { ...FIGHTER_PHYSICS, maxVelocity: 260, turnRate: 2.5 })
            .addComponent(FollowComponent, undefined)
            .addComponent(ShootAllWeaponsComponent, undefined)
            .addComponent(TargetComponent, { target: 'enemy-1' })
            .addComponent(WeaponsStateComponent, skirmisherWeapons as never)
            .addComponent(MultiplayerData, { owner: 'server' });

        const enemy = new Entity('enemy-1')
            .addComponent(ShipComponent, { id: 'nova:155' })
            .addComponent(MovementStateComponent, movAt(600, 0, -Math.PI / 2))
            .addComponent(MultiplayerData, { owner: 'server' });

        world.entities.set('skirmisher', skirmisher);
        world.entities.set('enemy-1', enemy);

        world.step();
        // Must aim straight down the East lead angle (+PI/2), coast (accelerating === 0), and FIRE the fixed beam!
        expect(skirmisherMov.turnTo instanceof Angle).toBeTrue();
        expect(Math.abs(normalizeAngleDiff(Math.PI / 2, (skirmisherMov.turnTo as Angle).angle))).toBeLessThan(0.05);
        expect(skirmisherMov.accelerating).toBe(0);
        expect(skirmisherWeapons.get('nova:beam-1')!.firing).toBeTrue();

        // When enemy rushes inside 0.55 * 800 = 440u (at 300u), skirmisher breaks away West (~-PI/2) to kite!
        enemy.components.get(MovementStateComponent)!.position = new Position(300, 0);
        time.time += 100;
        world.step();
        expect(skirmisherMov.turnTo instanceof Angle).toBeTrue();
        expect(Math.abs(normalizeAngleDiff(-Math.PI / 2, (skirmisherMov.turnTo as Angle).angle))).toBeLessThan(0.6);
    });
});

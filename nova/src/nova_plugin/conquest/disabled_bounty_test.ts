import 'jasmine';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { ArenaProtectionComponent } from '../arena_protection_component';
import {
    ConquestBotComponent,
    ConquestBotState,
    FEDERATION_GOVT,
    AURORAN_GOVT,
    evaluateShipCombatProfile,
} from '../conquest_config';
import { DisabledComponent } from '../death_plugin';
import { ArmorComponent, ShieldComponent } from '../health_plugin';
import { GovtComponent } from '../npc_components';
import { ShipComponent } from '../ship_component';
import { Stat } from '../stat';
import { TargetComponent } from '../target_component';
import { ConquestShipsRows } from './runtime';
import {
    assessLocalForceBalanceInto,
    BotTacticalCache,
    buildTacticalShipSummaries,
} from './tactical_assess';

function makeBotState(overrides: Partial<ConquestBotState> = {}): ConquestBotState {
    return {
        callsign: 'Hunter-1',
        botId: 'bot-1',
        factionGovt: FEDERATION_GOVT,
        homeSystem: 'nova:130',
        archetype: 'interceptor',
        personality: 'raider',
        tier: 3,
        gatheredCredits: 0,
        carriedCargo: [],
        ownedOutfits: {},
        mode: 'attack',
        lastModeSwitchAt: 0,
        upgradePending: false,
        ...overrides,
    };
}

function makeShipRow(opts: {
    uuid: string;
    x: number;
    y: number;
    shipId?: string;
    govt: number;
    tier: number;
    disabled?: boolean;
    shield?: number;
    armor?: number;
    spawnProtected?: boolean;
    safeOrbit?: boolean;
}): ConquestShipsRows[number] {
    const botState = makeBotState({
        botId: opts.uuid,
        factionGovt: opts.govt,
        tier: opts.tier,
    });
    const mov = {
        position: new Position(opts.x, opts.y),
        velocity: new Vector(0, 0),
        rotation: new Angle(0),
        accelerating: 0,
        turning: 0,
        turnBack: false,
    };
    const shield = new Stat({
        current: opts.shield ?? (opts.disabled ? 0 : 200),
        max: 200,
        min: 0,
        recharge: 0,
    });
    const armor = new Stat({
        current: opts.armor ?? (opts.disabled ? 30 : 200),
        max: 200,
        min: 0,
        recharge: 0,
    });
    const prot = (opts.spawnProtected !== undefined || opts.safeOrbit !== undefined)
        ? { spawnProtected: Boolean(opts.spawnProtected), safeOrbit: Boolean(opts.safeOrbit) }
        : undefined;
    return [
        opts.uuid,
        mov,
        { id: opts.shipId ?? 'nova:133' },
        { owner: 'server' },
        { id: opts.govt },
        undefined,
        opts.disabled ? true : undefined,
        botState,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        shield,
        armor,
        undefined,
        undefined,
        undefined,
        undefined,
        prot,
    ];
}

function makeEmptyCache(): BotTacticalCache {
    return {
        friendlyPower: 0,
        enemyPower: 0,
        maxEnemyTier: 0,
        bestEnemyUuid: undefined,
        closestEnemyUuid: undefined,
        closestEnemyDistSq: Infinity,
        retreatRecommended: false,
        assessedAt: 0,
        lastAttacker: undefined,
        provocationSig: 0,
        shipCount: 0,
    };
}

describe('Conquest bot disabled bounty finishing & safe-orbit respect', () => {
    it('finishes a disabled enemy for the bounty when uncontested, without treating it as a combat threat', () => {
        const selfBot = makeBotState({ botId: 'hunter', factionGovt: FEDERATION_GOVT, tier: 3 });
        const selfEnt = new Entity();
        selfEnt.components.set(ConquestBotComponent, selfBot);
        selfEnt.components.set(TargetComponent, { target: 'stranded-enemy' });
        selfEnt.components.set(ShipComponent, { id: 'nova:133' });
        selfEnt.components.set(GovtComponent, { id: FEDERATION_GOVT });
        selfEnt.components.set(MultiplayerData, { owner: 'server' });
        selfEnt.components.set(MovementStateComponent, {
            position: new Position(0, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        selfEnt.components.set(ShieldComponent, new Stat({ current: 200, max: 200, min: 0, recharge: 0 }));
        selfEnt.components.set(ArmorComponent, new Stat({ current: 200, max: 200, min: 0, recharge: 0 }));

        const rows: ConquestShipsRows = [
            makeShipRow({ uuid: 'hunter', x: 0, y: 0, govt: FEDERATION_GOVT, tier: 3 }),
            makeShipRow({ uuid: 'stranded-enemy', x: 300, y: 0, govt: AURORAN_GOVT, tier: 3, disabled: true }),
        ];
        buildTacticalShipSummaries(rows, 10_000);

        const out = makeEmptyCache();
        const selfProfile = evaluateShipCombatProfile({ shipId: 'nova:133', botTier: 3 });
        assessLocalForceBalanceInto(
            out,
            'hunter',
            selfBot,
            0,
            0,
            selfEnt,
            3,
            100,
            undefined,
            'nova:130',
            undefined,
            10_000,
            true,
            selfProfile,
        );

        expect(out.bestWinnableTargetUuid).toBe('stranded-enemy');
        expect(out.bestWinnableTargetIsDisabled).toBeTrue();
        // Disabled hulk must NOT count as active threat or enemy power
        expect(out.directThreatPower).toBe(0);
        expect(out.enemyPower).toBe(0);
    });

    it('prioritizes an active live combatant over a disabled hulk when actively fighting', () => {
        const selfBot = makeBotState({ botId: 'hunter', factionGovt: FEDERATION_GOVT, tier: 3 });
        const selfEnt = new Entity();
        selfEnt.components.set(ConquestBotComponent, selfBot);
        selfEnt.components.set(TargetComponent, { target: 'stranded-enemy' });
        selfEnt.components.set(DisabledComponent, false);

        const rows: ConquestShipsRows = [
            makeShipRow({ uuid: 'hunter', x: 0, y: 0, govt: FEDERATION_GOVT, tier: 3 }),
            makeShipRow({ uuid: 'stranded-enemy', x: 380, y: 0, govt: AURORAN_GOVT, tier: 3, disabled: true }),
            makeShipRow({ uuid: 'live-fighter', x: 420, y: 60, govt: AURORAN_GOVT, tier: 2, disabled: false }),
        ];
        buildTacticalShipSummaries(rows, 10_000);

        const out = makeEmptyCache();
        const selfProfile = evaluateShipCombatProfile({ shipId: 'nova:133', botTier: 3 });
        assessLocalForceBalanceInto(
            out,
            'hunter',
            selfBot,
            0,
            0,
            selfEnt,
            3,
            100,
            undefined,
            'nova:130',
            undefined,
            10_000,
            true,
            selfProfile,
        );

        expect(out.bestWinnableTargetUuid).toBe('live-fighter');
        expect(out.bestWinnableTargetIsDisabled).toBeFalse();
        expect(out.directThreatPower).toBeGreaterThan(0);
    });

    it('avoids targeting peaceful Tier 0 Shuttles sheltered inside safe-orbit aura', () => {
        const selfBot = makeBotState({ botId: 'tier1-bot', factionGovt: FEDERATION_GOVT, tier: 1 });
        const selfEnt = new Entity();
        selfEnt.components.set(ConquestBotComponent, selfBot);
        selfEnt.components.set(TargetComponent, { target: undefined });
        selfEnt.components.set(ArenaProtectionComponent, { spawnProtected: false, safeOrbit: false });

        const rows: ConquestShipsRows = [
            makeShipRow({ uuid: 'tier1-bot', x: 0, y: 0, shipId: 'nova:129', govt: FEDERATION_GOVT, tier: 1 }),
            makeShipRow({
                uuid: 'orbit-shuttle',
                x: 250,
                y: 0,
                shipId: 'nova:128',
                govt: AURORAN_GOVT,
                tier: 0,
                spawnProtected: false,
                safeOrbit: true,
            }),
        ];
        buildTacticalShipSummaries(rows, 10_000);

        const out = makeEmptyCache();
        const selfProfile = evaluateShipCombatProfile({ shipId: 'nova:129', botTier: 1 });
        assessLocalForceBalanceInto(
            out,
            'tier1-bot',
            selfBot,
            0,
            0,
            selfEnt,
            1,
            40,
            undefined,
            'nova:130',
            undefined,
            10_000,
            true,
            selfProfile,
        );

        expect(out.bestWinnableTargetUuid).toBeUndefined();
    });

    it('prevents Tier 0 Shuttles, light ships vs heavy capitals, and safe-orbit poachers from chasing disabled wrecks', () => {
        // 1. Tier 0 Shuttle must NOT target disabled ships (stays focused on gathering & keeps spawn protection)
        const shuttleBot = makeBotState({ botId: 'shuttle-bot', factionGovt: FEDERATION_GOVT, tier: 0, mode: 'gather' });
        const shuttleEnt = new Entity();
        shuttleEnt.components.set(ConquestBotComponent, shuttleBot);
        shuttleEnt.components.set(TargetComponent, { target: undefined });

        buildTacticalShipSummaries([
            makeShipRow({ uuid: 'shuttle-bot', x: 0, y: 0, shipId: 'nova:128', govt: FEDERATION_GOVT, tier: 0 }),
            makeShipRow({ uuid: 'disabled-viper', x: 300, y: 0, shipId: 'nova:144', govt: AURORAN_GOVT, tier: 2, disabled: true }),
        ], 10_000);
        const shuttleOut = makeEmptyCache();
        assessLocalForceBalanceInto(
            shuttleOut, 'shuttle-bot', shuttleBot, 0, 0, shuttleEnt, 0, 20, undefined,
            'nova:130', undefined, 10_000, true, evaluateShipCombatProfile({ shipId: 'nova:128', botTier: 0 }),
        );
        expect(shuttleOut.bestWinnableTargetUuid).toBeUndefined();

        // 2. Tier 1 light ship must NOT stall on a disabled Tier 5 capital whose shields still regenerate
        const lightBot = makeBotState({ botId: 'light-bot', factionGovt: FEDERATION_GOVT, tier: 1, mode: 'gather' });
        const lightEnt = new Entity();
        lightEnt.components.set(ConquestBotComponent, lightBot);
        lightEnt.components.set(TargetComponent, { target: undefined });

        buildTacticalShipSummaries([
            makeShipRow({ uuid: 'light-bot', x: 0, y: 0, shipId: 'nova:129', govt: FEDERATION_GOVT, tier: 1 }),
            makeShipRow({ uuid: 'disabled-cap', x: 300, y: 0, shipId: 'nova:140', govt: AURORAN_GOVT, tier: 5, disabled: true }),
        ], 10_000);
        const lightOut = makeEmptyCache();
        assessLocalForceBalanceInto(
            lightOut, 'light-bot', lightBot, 0, 0, lightEnt, 1, 40, undefined,
            'nova:130', undefined, 10_000, true, evaluateShipCombatProfile({ shipId: 'nova:129', botTier: 1 }),
        );
        expect(lightOut.bestWinnableTargetUuid).toBeUndefined();

        // 3. Tier 3 hunter must NOT poach an unengaged disabled ship drifting inside a port's safe-orbit aura
        const hunterBot = makeBotState({ botId: 'hunter-bot', factionGovt: FEDERATION_GOVT, tier: 3, mode: 'gather' });
        const hunterEnt = new Entity();
        hunterEnt.components.set(ConquestBotComponent, hunterBot);
        hunterEnt.components.set(TargetComponent, { target: undefined });

        buildTacticalShipSummaries([
            makeShipRow({ uuid: 'hunter-bot', x: 0, y: 0, shipId: 'nova:133', govt: FEDERATION_GOVT, tier: 3 }),
            makeShipRow({ uuid: 'orbit-wreck', x: 300, y: 0, shipId: 'nova:133', govt: AURORAN_GOVT, tier: 3, disabled: true, safeOrbit: true }),
        ], 10_000);
        const hunterOut = makeEmptyCache();
        assessLocalForceBalanceInto(
            hunterOut, 'hunter-bot', hunterBot, 0, 0, hunterEnt, 3, 100, undefined,
            'nova:130', undefined, 10_000, true, evaluateShipCombatProfile({ shipId: 'nova:133', botTier: 3 }),
        );
        expect(hunterOut.bestWinnableTargetUuid).toBeUndefined();
    });

    it('masks HAUL_DOCK and healthy RETREAT_DOCK right after undocking and at max tier so bots never yo-yo land/undock', async () => {
        const { stepRlMacroDecision } = await import('./rl_tactical_bridge');
        const { Stat } = await import('../stat');
        const botState = makeBotState({
            botId: 'rich-max-bot',
            factionGovt: FEDERATION_GOVT,
            tier: 7,
            mode: 'gather',
        });
        botState.gatheredCredits = 500_000;
        const botEnt = new Entity();
        botEnt.components.set(ConquestBotComponent, botState);
        const brain: import('../conquest_config').ConquestBotBrain = {
            avoidPlanetId: 'nova:128',
            avoidPlanetUntil: 32_000,
            landingRetryAfter: 20_000,
        };
        const targetComp: { target?: string } = {};
        let enteredRetreat = false;
        let switchedTo: string | undefined;
        const handled = stepRlMacroDecision({
            botEntity: botEnt,
            botUuid: 'rich-max-bot',
            botState,
            brain,
            movement: {
                position: new Position(1_480, 0),
                velocity: new Vector(45, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            },
            tactical: makeEmptyCache(),
            selfProfile: evaluateShipCombatProfile({ shipId: 'nova:140', botTier: 7 }),
            selfShield: new Stat({ current: 1000, max: 1000, min: 0, recharge: 0 }),
            selfArmor: new Stat({ current: 1000, max: 1000, min: 0, recharge: 0 }),
            selfOutfits: undefined,
            asteroids: [],
            ores: [],
            systemPlanets: [{
                id: 'nova:128',
                name: 'Earth',
                position: new Position(1_450, 0),
                radius: 80,
                canLand: true,
                inhabited: true,
                isStation: false,
            }],
            cargoCap: 50,
            carriedTons: 0,
            estimatedCargoCredits: 0,
            // Max tier -> no more upgrades available
            minUpgradeCost: Infinity,
            nowMs: 11_000,
            targetComp,
            weapons: undefined,
            systemId: 'nova:130',
            botIdForTelemetry: 'rich-max-bot',
            switchBotMode: (_st, mode) => {
                switchedTo = mode;
                botState.mode = mode;
            },
            clearHarvestBeam: () => undefined,
            enterRetreat: () => {
                enteredRetreat = true;
            },
            ensureShipSummaries: () => undefined,
        });
        expect(handled).toBeTrue();
        expect(enteredRetreat).toBeFalse();
        expect(switchedTo).not.toBe('haul');
        expect(botState.mode).not.toBe('haul');
        expect(botState.mode).not.toBe('retreat');
    });

    it('prevents gather<->haul oscillation across multiple ticks on post-undock cooldown and at max tier', async () => {
        const { stepConquestTacticalAI } = await import('./tactical_ai');
        const { createConquestRuntimeState } = await import('./runtime');
        const { ConquestBotBrainComponent, hullTiersForBot } = await import('../conquest_config');
        const { LandingStateComponent } = await import('../planet_plugin');
        const { MovementType } = await import('nova_ecs/plugins/movement_plugin');

        const mockGameData = {
            data: {
                Outfit: {
                    getCached: (id: string) => ({
                        id,
                        name: id,
                        price: 20_000,
                        max: 1,
                        mass: 1,
                        functions: {},
                    }),
                },
                Ship: {
                    getCached: () => undefined,
                },
                System: {
                    getCached: () => undefined,
                },
            },
        } as unknown as import('novadatainterface/GameDataInterface').GameDataInterface;

        const earthPlanet = {
            id: 'nova:128',
            name: 'Earth',
            position: new Position(0, 0),
            radius: 80,
            canLand: true,
            inhabited: true,
            isStation: false,
        };
        const physics = {
            acceleration: 200,
            maxVelocity: 300,
            turnRate: 3,
            movementType: MovementType.INERTIAL,
        };

        const runScenario = (opts: {
            tier: number;
            initialMode: 'gather' | 'haul';
            posX: number;
            credits: number;
            ownedOutfits: Record<string, number>;
            landingRetryAfter?: number;
            ascending?: boolean;
            ticks: number;
        }) => {
            const botUuid = 'bot-loop-test';
            const botState = makeBotState({
                botId: botUuid,
                factionGovt: FEDERATION_GOVT,
                tier: opts.tier,
                mode: opts.initialMode,
                gatheredCredits: opts.credits,
                ownedOutfits: { ...opts.ownedOutfits },
                carriedCargo: [],
            });
            const movement = {
                position: new Position(opts.posX, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            };
            const targetComp: { target: string | undefined } = { target: undefined };
            const shield = new Stat({ current: 400, max: 400, min: 0, recharge: 0 });
            const armor = new Stat({ current: 400, max: 400, min: 0, recharge: 0 });
            const botEnt = new Entity();
            botEnt.components.set(ConquestBotComponent, botState);
            botEnt.components.set(MovementStateComponent, movement);
            botEnt.components.set(ShipComponent, { id: 'nova:133' });
            botEnt.components.set(GovtComponent, { id: FEDERATION_GOVT });
            botEnt.components.set(MultiplayerData, { owner: 'server' });
            botEnt.components.set(TargetComponent, targetComp);
            botEnt.components.set(ShieldComponent, shield);
            botEnt.components.set(ArmorComponent, armor);
            botEnt.components.set(ConquestBotBrainComponent, {
                avoidPlanetId: 'nova:128',
                avoidPlanetUntil: 30_000,
                landingRetryAfter: opts.landingRetryAfter,
            });
            if (opts.ascending) {
                botEnt.components.set(LandingStateComponent, {
                    phase: 'ascending' as const,
                    planetId: 'nova:128',
                    planetUuid: 'planet nova:128',
                    planetX: 0,
                    planetY: 0,
                    startX: opts.posX,
                    startY: 0,
                    startedAt: 10_900,
                    elapsedMs: 100,
                    durationMs: 900,
                });
            }

            const entities = new Map<string, Entity>();
            entities.set(botUuid, botEnt);
            const runtime = createConquestRuntimeState();
            const modes: string[] = [];
            let startedDescending = false;

            for (let tick = 0; tick < opts.ticks; tick++) {
                const nowMs = 11_000 + tick * 200;
                stepConquestTacticalAI({
                    gameData: mockGameData,
                    systemId: 'nova:130',
                    time: { time: nowMs, delta_ms: 200, delta_s: 0.2, frame: tick },
                    entities,
                    bots: [[
                        botUuid,
                        botState,
                        movement,
                        physics,
                        { id: 'nova:133' },
                        targetComp,
                        undefined,
                        undefined,
                        shield,
                        armor,
                        botEnt,
                        undefined,
                        undefined,
                    ]],
                    asteroids: [],
                    ores: [],
                    projectiles: [],
                    ships: [makeShipRow({
                        uuid: botUuid,
                        x: movement.position.x,
                        y: movement.position.y,
                        govt: FEDERATION_GOVT,
                        tier: opts.tier,
                    })],
                    provocations: undefined,
                    runtime,
                    systemPlanets: [earthPlanet],
                    sectorOwner: 'federation',
                });
                modes.push(botState.mode);
                if (botEnt.components.get(LandingStateComponent)?.phase === 'descending') {
                    startedDescending = true;
                }
            }
            return { modes, startedDescending, movement };
        };

        // 1. Freshly undocked bot on landingRetryAfter cooldown with credits >= minUpgradeCost:
        //    must immediately exit 'haul' to 'gather', never oscillate back to 'haul', and never descend!
        const cooldownRun = runScenario({
            tier: 1,
            initialMode: 'haul',
            posX: 40,
            credits: 100_000,
            ownedOutfits: {},
            landingRetryAfter: 20_000,
            ticks: 8,
        });
        expect(cooldownRun.modes).toEqual(['gather', 'gather', 'gather', 'gather', 'gather', 'gather', 'gather', 'gather']);
        expect(cooldownRun.startedDescending).toBeFalse();

        // 2. Ascending bot right on top of Earth (even with no landingRetryAfter) must not begin descending!
        const ascendingRun = runScenario({
            tier: 1,
            initialMode: 'gather',
            posX: 20,
            credits: 100_000,
            ownedOutfits: {},
            landingRetryAfter: undefined,
            ascending: true,
            ticks: 3,
        });
        expect(ascendingRun.startedDescending).toBeFalse();

        // 3. Max-tier bot with unbought outfits and expired cooldown:
        //    enters 'haul' on tick 1 and stays in 'haul' without gather<->haul oscillation!
        const maxTier = hullTiersForBot(FEDERATION_GOVT, 'interceptor').length - 1;
        const maxTierUnboughtRun = runScenario({
            tier: maxTier,
            initialMode: 'gather',
            posX: 600,
            credits: 100_000,
            ownedOutfits: {},
            landingRetryAfter: undefined,
            ticks: 6,
        });
        expect(maxTierUnboughtRun.modes).toEqual(['haul', 'haul', 'haul', 'haul', 'haul', 'haul']);

        // 4. Max-tier bot with ALL outfits already maxed and 0 cargo:
        //    stays in 'gather' and never enters 'haul' or docks!
        const allOutfitsMaxed: Record<string, number> = {
            'conquest:mining_tractor': 1,
            'conquest:seismic_drill': 1,
            'conquest:shield_overcharger': 1,
            'conquest:hull_nanites': 1,
            'conquest:hyperthrusters': 1,
        };
        const fullyMaxedRun = runScenario({
            tier: maxTier,
            initialMode: 'gather',
            posX: 40,
            credits: 500_000,
            ownedOutfits: allOutfitsMaxed,
            landingRetryAfter: undefined,
            ticks: 6,
        });
        expect(fullyMaxedRun.modes).toEqual(['gather', 'gather', 'gather', 'gather', 'gather', 'gather']);
        expect(fullyMaxedRun.startedDescending).toBeFalse();
    });

    it('prevents FFA Carriers, bay fighters, and hired escorts from targeting own fleet or arena-protected ships', async () => {
        const { OwnerComponent, SourceComponent } = await import('../fire_weapon_plugin');
        const { isLiveCombatTarget } = await import('../bay_plugin');
        const {
            FollowAI,
            isSameFleetOwner,
            ShootAllWeaponsAI,
        } = await import('../npc_fighter_ai');
        const {
            FollowComponent,
            NpcAIComponent,
            NpcFleeComponent,
            ShootAllWeaponsComponent,
        } = await import('../npc_components');
        const {
            EscortDefenseSystem,
            EscortOrderComponent,
            HiredEscortComponent,
        } = await import('../escort_plugin');
        const { stripProtectedTargetForAttacker } = await import('../arena_protection_component');
        const { stepRlMacroDecision } = await import('./rl_tactical_bridge');
        const {
            MACRO_MODE_ACT_DIM,
            MACRO_MODE_H1,
            MACRO_MODE_H2,
            MACRO_MODE_V9_OBS_DIM,
            DOCK_WAIT_OBS_DIM,
            DOCK_WAIT_H1,
            SHOPPER_FEAT_DIM,
            SHOPPER_H1,
            MacroModeAction,
        } = await import('./macro_policy_mlp');
        const { ConquestBotBrainComponent } = await import('../conquest_config');
        const { World } = await import('nova_ecs/world');
        const { MovementPhysicsComponent, MovementType } = await import('nova_ecs/plugins/movement_plugin');
        const { TimeResource } = await import('nova_ecs/plugins/time_plugin');
        const { PlatformResource } = await import('../platform_plugin');
        const { RealmModeResource } = await import('../realm');
        const { GameDataResource } = await import('../game_data_resource');
        const { WeaponsStateComponent } = await import('../weapons_state');
        const { PlayerStateComponent } = await import('../player_state');

        const carrierUuid = 'fed-carrier-1';
        const ownFighter1Uuid = 'own-viper-1';
        const ownFighter2Uuid = 'own-viper-2';
        const ownEscortUuid = 'own-escort-1';
        const rivalCarrierUuid = 'rival-carrier-2';
        const rivalFighterUuid = 'rival-viper-1';

        const carrierBot = makeBotState({
            botId: carrierUuid,
            factionGovt: FEDERATION_GOVT,
            tier: 7,
            mode: 'attack',
        });
        const carrierEnt = new Entity();
        carrierEnt.components.set(ConquestBotComponent, carrierBot);
        carrierEnt.components.set(ShipComponent, { id: 'nova:143' }); // Fed Carrier
        carrierEnt.components.set(TargetComponent, { target: undefined });
        carrierEnt.components.set(ConquestBotBrainComponent, {
            memoryByPilotKey: new Map([
                ['shuttle-grudge', {
                    lastSeenX: 250,
                    lastSeenY: 0,
                    lastSeenAt: 10_000,
                    cameFromAngle: 0,
                    lastCombatRating: 10,
                    attackedMeAt: 9_000,
                    grudgeUntil: 180_000,
                }],
                ['shuttle-safe-orbit-cargo', {
                    lastSeenX: 260,
                    lastSeenY: 0,
                    lastSeenAt: 10_000,
                    cameFromAngle: 0,
                    lastCombatRating: 10,
                    attackedMeAt: 9_000,
                    grudgeUntil: 180_000,
                }],
            ]),
        });

        const ownFighterRow = makeShipRow({
            uuid: ownFighter1Uuid,
            x: 120,
            y: 0,
            shipId: 'nova:144',
            govt: FEDERATION_GOVT,
            tier: 2,
        });
        const ownFighterRowOwned: ConquestShipsRows[number] = [
            ownFighterRow[0], ownFighterRow[1], ownFighterRow[2], ownFighterRow[3], ownFighterRow[4],
            ownFighterRow[5], ownFighterRow[6], undefined, { owner: carrierUuid }, ownFighterRow[9],
            ownFighterRow[10], ownFighterRow[11], ownFighterRow[12], ownFighterRow[13], ownFighterRow[14],
            ownFighterRow[15], ownFighterRow[16], ownFighterRow[17], ownFighterRow[18], ownFighterRow[19],
            ownFighterRow[20],
        ];
        const ownEscortRowBase = makeShipRow({
            uuid: ownEscortUuid,
            x: 140,
            y: 20,
            shipId: 'nova:133',
            govt: FEDERATION_GOVT,
            tier: 3,
        });
        const ownEscortRowOwned: ConquestShipsRows[number] = [
            ownEscortRowBase[0], ownEscortRowBase[1], ownEscortRowBase[2], ownEscortRowBase[3], ownEscortRowBase[4],
            ownEscortRowBase[5], ownEscortRowBase[6], undefined, undefined, { ownerUuid: carrierUuid, contractId: 'c1', slot: 0 },
            ownEscortRowBase[10], ownEscortRowBase[11], ownEscortRowBase[12], ownEscortRowBase[13], ownEscortRowBase[14],
            ownEscortRowBase[15], ownEscortRowBase[16], ownEscortRowBase[17], ownEscortRowBase[18], ownEscortRowBase[19],
            ownEscortRowBase[20],
        ];
        const rivalFighterRowBase = makeShipRow({
            uuid: rivalFighterUuid,
            x: 200,
            y: 0,
            shipId: 'nova:144',
            govt: AURORAN_GOVT,
            tier: 2,
        });
        const rivalFighterRowOwned: ConquestShipsRows[number] = [
            rivalFighterRowBase[0], rivalFighterRowBase[1], rivalFighterRowBase[2], rivalFighterRowBase[3], rivalFighterRowBase[4],
            rivalFighterRowBase[5], rivalFighterRowBase[6], undefined, { owner: rivalCarrierUuid }, rivalFighterRowBase[9],
            rivalFighterRowBase[10], rivalFighterRowBase[11], rivalFighterRowBase[12], rivalFighterRowBase[13], rivalFighterRowBase[14],
            rivalFighterRowBase[15], rivalFighterRowBase[16], rivalFighterRowBase[17], rivalFighterRowBase[18], rivalFighterRowBase[19],
            rivalFighterRowBase[20],
        ];
        const protectedShuttleRow = makeShipRow({
            uuid: 'shuttle-grudge',
            x: 250,
            y: 0,
            shipId: 'nova:128',
            govt: AURORAN_GOVT,
            tier: 0,
            spawnProtected: true,
        });
        const safeOrbitCargoShuttleRow = makeShipRow({
            uuid: 'shuttle-safe-orbit-cargo',
            x: 260,
            y: 0,
            shipId: 'nova:128',
            govt: AURORAN_GOVT,
            tier: 0,
            spawnProtected: false,
            safeOrbit: true,
        });

        // 1a. In FFA (isFfa = true), Carrier with only its own bay fighter + hired escort sees ZERO enemies,
        //     adds both to friendlyPower (> selfPower 300) and localAllyRating (> selfRating), and never targets them.
        buildTacticalShipSummaries([
            makeShipRow({ uuid: carrierUuid, x: 0, y: 0, shipId: 'nova:143', govt: FEDERATION_GOVT, tier: 7 }),
            ownFighterRowOwned,
            ownEscortRowOwned,
        ], 10_000);

        const outOwnOnly = makeEmptyCache();
        const carrierProfile = evaluateShipCombatProfile({ shipId: 'nova:143', botTier: 7 });
        assessLocalForceBalanceInto(
            outOwnOnly,
            carrierUuid,
            carrierBot,
            0,
            0,
            carrierEnt,
            7,
            300,
            undefined,
            'nova:130',
            undefined,
            10_000,
            true,
            carrierProfile,
        );
        expect(outOwnOnly.bestWinnableTargetUuid).toBeUndefined();
        expect(outOwnOnly.enemyPower).toBe(0);
        expect(outOwnOnly.directThreatPower).toBe(0);
        expect(outOwnOnly.friendlyPower).toBeGreaterThan(300);
        expect(outOwnOnly.localAllyRating).toBeGreaterThan(carrierProfile.combatRating);

        // 1b. Stale grudges against BOTH spawnProtected Shuttle AND safeOrbit Tier 0 Shuttle (carrying cargo)
        //     must yield NO winnable target for Tier 7 Carrier or Tier 1 attacker in safeOrbit!
        buildTacticalShipSummaries([
            makeShipRow({ uuid: carrierUuid, x: 0, y: 0, shipId: 'nova:143', govt: FEDERATION_GOVT, tier: 7 }),
            ownFighterRowOwned,
            protectedShuttleRow,
            safeOrbitCargoShuttleRow,
        ], 10_000);
        const outProtected = makeEmptyCache();
        assessLocalForceBalanceInto(
            outProtected, carrierUuid, carrierBot, 0, 0, carrierEnt, 7, 300,
            undefined, 'nova:130', undefined, 10_000, true, carrierProfile,
        );
        expect(outProtected.bestWinnableTargetUuid).toBeUndefined();

        const tier1Bot = makeBotState({ botId: 'tier1-grudge', factionGovt: FEDERATION_GOVT, tier: 1, mode: 'attack' });
        const tier1Ent = new Entity();
        tier1Ent.components.set(ConquestBotComponent, tier1Bot);
        tier1Ent.components.set(ShipComponent, { id: 'nova:129' });
        tier1Ent.components.set(TargetComponent, { target: undefined });
        tier1Ent.components.set(ConquestBotBrainComponent, {
            memoryByPilotKey: new Map([['shuttle-safe-prot', {
                lastSeenX: 250, lastSeenY: 0, lastSeenAt: 10_000, cameFromAngle: 0,
                lastCombatRating: 10, attackedMeAt: 9_000, grudgeUntil: 180_000,
            }]]),
        });
        buildTacticalShipSummaries([
            makeShipRow({ uuid: 'tier1-grudge', x: 0, y: 0, shipId: 'nova:129', govt: FEDERATION_GOVT, tier: 1 }),
            makeShipRow({ uuid: 'shuttle-safe-prot', x: 250, y: 0, shipId: 'nova:128', govt: AURORAN_GOVT, tier: 0, spawnProtected: true, safeOrbit: true }),
        ], 10_000);
        const outTier1 = makeEmptyCache();
        assessLocalForceBalanceInto(
            outTier1, 'tier1-grudge', tier1Bot, 0, 0, tier1Ent, 1, 40,
            undefined, 'nova:130', undefined, 10_000, true, evaluateShipCombatProfile({ shipId: 'nova:129', botTier: 1 }),
        );
        expect(outTier1.bestWinnableTargetUuid).toBeUndefined();

        // 2. Deterministic macroWeights strongly favoring ATTACK_OPPORTUNITY:
        //    stepRlMacroDecision MUST NOT target own bay fighter/escort/protected shuttle,
        //    and MUST target rival Carrier's bay fighter when present!
        const attackB3 = new Float32Array(MACRO_MODE_ACT_DIM);
        attackB3[MacroModeAction.ATTACK_OPPORTUNITY] = 10;
        const syntheticAttackWeights: import('./macro_policy_mlp').MacroPolicyRuntime = {
            version: 9,
            arch: 'mlp_tanh',
            trained: true,
            modeObsDim: MACRO_MODE_V9_OBS_DIM,
            dockObsDim: DOCK_WAIT_OBS_DIM,
            shopFeatDim: SHOPPER_FEAT_DIM,
            shopH1: SHOPPER_H1,
            modeW1: new Float32Array(MACRO_MODE_H1 * MACRO_MODE_V9_OBS_DIM),
            modeB1: new Float32Array(MACRO_MODE_H1),
            modeW2: new Float32Array(MACRO_MODE_H2 * MACRO_MODE_H1),
            modeB2: new Float32Array(MACRO_MODE_H2),
            modeW3: new Float32Array(MACRO_MODE_ACT_DIM * MACRO_MODE_H2),
            modeB3: attackB3,
            dockW1: new Float32Array(DOCK_WAIT_H1 * DOCK_WAIT_OBS_DIM),
            dockB1: new Float32Array(DOCK_WAIT_H1),
            dockW2: new Float32Array(2 * DOCK_WAIT_H1),
            dockB2: new Float32Array(2),
            shopW1: new Float32Array(SHOPPER_H1 * SHOPPER_FEAT_DIM),
            shopB1: new Float32Array(SHOPPER_H1),
            shopW2: new Float32Array(SHOPPER_H1),
            shopB2: new Float32Array(1),
        };

        const runMacroWithRows = (rows: ConquestShipsRows, nowMs: number) => {
            carrierBot.mode = 'gather';
            buildTacticalShipSummaries(rows, nowMs);
            const targetComp: { target?: string } = {};
            const handled = stepRlMacroDecision({
                botEntity: carrierEnt,
                botUuid: carrierUuid,
                botState: carrierBot,
                brain: carrierEnt.components.get(ConquestBotBrainComponent)!,
                movement: {
                    position: new Position(0, 0),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                },
                tactical: outOwnOnly,
                selfProfile: carrierProfile,
                selfShield: new Stat({ current: 1500, max: 1500, min: 0, recharge: 0 }),
                selfArmor: new Stat({ current: 1500, max: 1500, min: 0, recharge: 0 }),
                selfOutfits: undefined,
                asteroids: [],
                ores: [],
                systemPlanets: [{
                    id: 'nova:128',
                    name: 'Earth',
                    position: new Position(1000, 0),
                    radius: 80,
                    canLand: true,
                    inhabited: true,
                    isStation: false,
                }],
                cargoCap: 80,
                carriedTons: 0,
                estimatedCargoCredits: 0,
                minUpgradeCost: Infinity,
                nowMs,
                targetComp,
                weapons: undefined,
                systemId: 'nova:130',
                botIdForTelemetry: carrierUuid,
                macroWeights: syntheticAttackWeights,
                switchBotMode: (_st, mode) => {
                    carrierBot.mode = mode;
                },
                clearHarvestBeam: () => undefined,
                enterRetreat: () => undefined,
                ensureShipSummaries: () => undefined,
            });
            return { handled, target: targetComp.target };
        };

        const macroOwnOnly = runMacroWithRows([
            makeShipRow({ uuid: carrierUuid, x: 0, y: 0, shipId: 'nova:143', govt: FEDERATION_GOVT, tier: 7 }),
            ownFighterRowOwned,
            ownEscortRowOwned,
            protectedShuttleRow,
        ], 10_000);
        expect(macroOwnOnly.handled).toBeTrue();
        expect(macroOwnOnly.target).toBeUndefined();

        const macroWithRival = runMacroWithRows([
            makeShipRow({ uuid: carrierUuid, x: 0, y: 0, shipId: 'nova:143', govt: FEDERATION_GOVT, tier: 7 }),
            ownFighterRowOwned,
            rivalFighterRowOwned,
        ], 20_000);
        expect(macroWithRival.handled).toBeTrue();
        expect(macroWithRival.target).toBe(rivalFighterUuid);

        // 3. BayFighterSupervisor's isLiveCombatTarget & stripProtectedTargetForAttacker:
        //    - Rejects sibling fighters, hired escorts, orphaned Tier 2+ fighters vs spawnProtected,
        //      and safeOrbit+spawnProtected even for Tier 1 Carrier;
        //    - Unwraps Tier 1 Firebird bay fighter -> Tier 7 Aurora Carrier in stripProtectedTargetForAttacker!
        const ownFighter1Ent = new Entity();
        ownFighter1Ent.components.set(ShipComponent, { id: 'nova:144' }); // Fed Viper (Tier 2)
        ownFighter1Ent.components.set(OwnerComponent, { owner: carrierUuid });
        ownFighter1Ent.components.set(SourceComponent, carrierUuid);
        const ownFighter2Ent = new Entity();
        ownFighter2Ent.components.set(ShipComponent, { id: 'nova:144' });
        ownFighter2Ent.components.set(OwnerComponent, { owner: carrierUuid });
        ownFighter2Ent.components.set(SourceComponent, carrierUuid);
        const ownEscortEnt = new Entity();
        ownEscortEnt.components.set(ShipComponent, { id: 'nova:133' });
        ownEscortEnt.components.set(HiredEscortComponent, { ownerUuid: carrierUuid, contractId: 'c1', slot: 0 });
        const rivalFighterEnt = new Entity();
        rivalFighterEnt.components.set(ShipComponent, { id: 'nova:144' });
        rivalFighterEnt.components.set(OwnerComponent, { owner: rivalCarrierUuid });
        rivalFighterEnt.components.set(SourceComponent, rivalCarrierUuid);
        const protectedShuttleEnt = new Entity();
        protectedShuttleEnt.components.set(ShipComponent, { id: 'nova:128' });
        protectedShuttleEnt.components.set(ArenaProtectionComponent, { spawnProtected: true, safeOrbit: false });
        const safeOrbitProtShuttleEnt = new Entity();
        safeOrbitProtShuttleEnt.components.set(ShipComponent, { id: 'nova:128' });
        safeOrbitProtShuttleEnt.components.set(ArenaProtectionComponent, { spawnProtected: true, safeOrbit: true });
        const auroraCarrierEnt = new Entity();
        auroraCarrierEnt.components.set(ShipComponent, { id: 'nova:153' }); // Aurora Carrier (Tier 7)
        const firebirdFighterEnt = new Entity();
        firebirdFighterEnt.components.set(ShipComponent, { id: 'nova:155' }); // Firebird (Tier 1!)
        firebirdFighterEnt.components.set(OwnerComponent, { owner: 'aurora-carrier' });
        firebirdFighterEnt.components.set(SourceComponent, 'aurora-carrier');

        const worldEntities = new Map<string, Entity>([
            [carrierUuid, carrierEnt],
            [ownFighter1Uuid, ownFighter1Ent],
            [ownFighter2Uuid, ownFighter2Ent],
            [ownEscortUuid, ownEscortEnt],
            [rivalFighterUuid, rivalFighterEnt],
            ['shuttle-grudge', protectedShuttleEnt],
            ['shuttle-safe-prot', safeOrbitProtShuttleEnt],
            ['aurora-carrier', auroraCarrierEnt],
            ['firebird-1', firebirdFighterEnt],
        ]);
        expect(isLiveCombatTarget(worldEntities, ownFighter1Uuid, ownFighter2Uuid, carrierUuid)).toBeFalse();
        expect(isLiveCombatTarget(worldEntities, ownEscortUuid, ownFighter2Uuid, carrierUuid)).toBeFalse();
        expect(isLiveCombatTarget(worldEntities, 'shuttle-grudge', ownFighter2Uuid, carrierUuid)).toBeFalse();
        expect(isLiveCombatTarget(worldEntities, rivalFighterUuid, ownFighter2Uuid, carrierUuid)).toBeTrue();
        // Orphaned Tier 2 fighter (carrier deleted) must still reject spawnProtected target!
        worldEntities.delete(carrierUuid);
        expect(isLiveCombatTarget(worldEntities, 'shuttle-grudge', ownFighter2Uuid, carrierUuid)).toBeFalse();
        // Tier 1 Firebird of Tier 7 Aurora Carrier must have spawnProtected target stripped at launch!
        expect(stripProtectedTargetForAttacker('shuttle-grudge', worldEntities, firebirdFighterEnt, false)).toBeUndefined();
        // Safe-orbit + spawnProtected rejected even for a Tier 1 ship
        expect(isLiveCombatTarget(worldEntities, 'shuttle-safe-prot', 'firebird-1', 'tier1-host')).toBeFalse();

        expect(isSameFleetOwner(carrierUuid, undefined, ownFighter1Uuid, carrierUuid)).toBeTrue();
        expect(isSameFleetOwner(ownFighter2Uuid, carrierUuid, ownFighter1Uuid, carrierUuid)).toBeTrue();
        expect(isSameFleetOwner(ownFighter2Uuid, carrierUuid, carrierUuid, undefined)).toBeTrue();
        expect(isSameFleetOwner(carrierUuid, undefined, rivalFighterUuid, rivalCarrierUuid)).toBeFalse();

        // 4. Real ECS World execution: FollowAI, ShootAllWeaponsAI (Tier 1 Firebird of Tier 7 Carrier in FFA),
        //    and EscortDefenseSystem in FFA!
        const world = new World();
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.resources.set(TimeResource, { time: 10_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        world.resources.set(GameDataResource, {
            data: {
                Weapon: {
                    getCached: (id: string) => ({
                        id,
                        name: id,
                        type: 'ProjectileWeaponData',
                        guidance: 'turret',
                        shotSpeed: 600,
                        shotDuration: 1_500,
                        physics: { speed: 600 },
                        reload: 5,
                        damage: { shield: 10, armor: 10, ionization: 0, passThroughShield: 0 },
                    }),
                },
            },
        } as unknown as import('novadatainterface/GameDataInterface').GameDataInterface);
        world.addSystem(EscortDefenseSystem);
        world.addSystem(FollowAI);
        world.addSystem(ShootAllWeaponsAI);

        const mkMov = (x: number, y: number) => ({
            position: new Position(x, y),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        const mkPhys = () => ({
            acceleration: 200,
            maxVelocity: 300,
            turnRate: 3,
            movementType: MovementType.INERTIAL,
        });

        const playerFlagship = new Entity('player-flagship')
            .addComponent(ShipComponent, { id: 'nova:143' })
            .addComponent(MovementStateComponent, mkMov(0, 0))
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(PlayerStateComponent, {
                mode: 'ffa',
                pilotName: 'Tester',
                shipId: 'nova:143',
                credits: 0,
                kills: 0,
                holds: [],
                fuel: 100,
                outfits: {},
                escorts: [{ id: 'c1', shipId: 'nova:133', dailyPay: 0 }],
                activeMissions: [],
                completedMissions: [],
                legalRecords: {},
                systemId: 'nova:130',
            } as unknown as import('../player_state').PlayerState)
            .addComponent(TargetComponent, { target: 'ecs-shuttle-prot' })
            .addComponent(EscortOrderComponent, { mode: 'attack', targetUuid: 'ecs-shuttle-prot', sequence: 1 });

        const playerBayFighter = new Entity('player-bay-fighter')
            .addComponent(ShipComponent, { id: 'nova:155' }) // Tier 1 Firebird!
            .addComponent(MovementStateComponent, mkMov(100, 0))
            .addComponent(MovementPhysicsComponent, mkPhys())
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(OwnerComponent, { owner: 'player-flagship' })
            .addComponent(SourceComponent, 'player-flagship')
            .addComponent(FollowComponent, undefined)
            .addComponent(ShootAllWeaponsComponent, undefined)
            .addComponent(NpcFleeComponent, { threat: 'ecs-shuttle-prot', distance: 60, reason: 'retreat' as const })
            .addComponent(TargetComponent, { target: 'player-flagship' })
            .addComponent(WeaponsStateComponent, new Map([['nova:128', { count: 1, firing: true, ammo: 100 }]]));

        const playerHiredEscort = new Entity('player-hired-escort')
            .addComponent(ShipComponent, { id: 'nova:133' })
            .addComponent(MovementStateComponent, mkMov(80, 40))
            .addComponent(MovementPhysicsComponent, mkPhys())
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(HiredEscortComponent, { ownerUuid: 'player-flagship', contractId: 'c1', slot: 0 })
            .addComponent(NpcAIComponent, undefined)
            .addComponent(ShootAllWeaponsComponent, undefined)
            .addComponent(TargetComponent, { target: 'player-bay-fighter' })
            .addComponent(WeaponsStateComponent, new Map([['nova:128', { count: 1, firing: true, ammo: 100 }]]));

        const ecsProtShuttle = new Entity('ecs-shuttle-prot')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(MovementStateComponent, mkMov(160, 0))
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(NpcAIComponent, undefined)
            .addComponent(ArenaProtectionComponent, { spawnProtected: true, safeOrbit: false });

        world.entities.set('player-flagship', playerFlagship);
        world.entities.set('player-bay-fighter', playerBayFighter);
        world.entities.set('player-hired-escort', playerHiredEscort);
        world.entities.set('ecs-shuttle-prot', ecsProtShuttle);
        world.step();

        // Bay fighter clears self-fleet lock on flagship AND refuses to defensive-fire at flagship, escort, or spawnProtected Shuttle!
        expect(playerBayFighter.components.get(TargetComponent)?.target).toBeUndefined();
        expect(playerBayFighter.components.get(WeaponsStateComponent)?.get('nova:128')?.firing).toBeFalse();
        // Hired escort clears lock on flagship's bay fighter AND refuses attack order on spawnProtected Shuttle!
        expect(playerHiredEscort.components.get(TargetComponent)?.target).toBeUndefined();
        expect(playerHiredEscort.components.get(WeaponsStateComponent)?.get('nova:128')?.firing).toBeFalse();

        // Positive control: adding an unprotected rival proves BOTH findNearestDefensivePursuer and EscortDefenseSystem actually execute!
        const ecsRival = new Entity('ecs-rival')
            .addComponent(ShipComponent, { id: 'nova:133' })
            .addComponent(MovementStateComponent, mkMov(220, 0))
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(NpcAIComponent, undefined);
        world.entities.set('ecs-rival', ecsRival);
        playerFlagship.components.set(EscortOrderComponent, { mode: 'attack', targetUuid: 'ecs-rival', sequence: 2 });
        world.step();

        const bayWeapon = playerBayFighter.components.get(WeaponsStateComponent)?.get('nova:128');
        expect(bayWeapon?.firing).toBeTrue();
        expect(bayWeapon?.target).toBe('ecs-rival');
        expect(playerHiredEscort.components.get(TargetComponent)?.target).toBe('ecs-rival');
        expect(playerHiredEscort.components.get(WeaponsStateComponent)?.get('nova:128')?.firing).toBeTrue();
    });
});

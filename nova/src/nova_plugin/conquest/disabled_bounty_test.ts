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
});

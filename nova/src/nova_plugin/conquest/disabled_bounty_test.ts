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
});

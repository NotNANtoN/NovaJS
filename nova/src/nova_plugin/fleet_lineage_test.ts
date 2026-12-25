import 'jasmine';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import {
    areSameFleet,
    HiredEscortComponent,
    OwnerComponent,
    resolveFleetRootUuid,
    SourceComponent,
} from './fleet_lineage';
import {
    ArenaProtectionStateResource,
    createArenaProtectionState,
    markArenaShipSpawned,
    resolveAttackerShipEntity,
    resolveEffectiveAttackerTier,
} from './arena_protection_component';
import {
    CONQUEST_SOL_SYSTEM,
    ConquestBotComponent,
    FEDERATION_GOVT,
} from './conquest_config';
import { ConquestRuntimeResource, createConquestRuntimeState } from './conquest/runtime';
import { ConquestFriendlyFireSystem } from './conquest/salvage';
import {
    AppliedDamageEvent,
    DamagedEvent,
    DeathPlugin,
    LastAttackerComponent,
} from './death_plugin';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { PlatformResource } from './platform_plugin';
import { createInitialPlayerState, PlayerStateComponent } from './player_state';
import { ShipComponent } from './ship_plugin';
import { Stat } from './stat';
import { SystemIdResource } from './system_id_resource';

function makeShipEntity(name: string, shipId = 'nova:141'): Entity {
    return new Entity(name)
        .addComponent(ShipComponent, { id: shipId })
        .addComponent(MovementStateComponent, {
            position: new Position(0, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
}

describe('fleet_lineage unified fleet ownership', () => {
    it('unwraps multi-hop Source -> Owner -> HiredEscort chains and handles cycles safely', () => {
        const entities = new Map<string, Entity>();
        const flagship = makeShipEntity('flagship', 'nova:143');
        const escortCarrier = makeShipEntity('escort-carrier', 'nova:142')
            .addComponent(HiredEscortComponent, {
                ownerUuid: 'flagship',
                contractId: 'c-1',
                slot: 0,
            });
        const bayFighter = makeShipEntity('bay-fighter', 'nova:139')
            .addComponent(SourceComponent, 'escort-carrier')
            .addComponent(OwnerComponent, { owner: 'escort-carrier' });
        const shot = new Entity('shot')
            .addComponent(SourceComponent, 'bay-fighter')
            .addComponent(OwnerComponent, { owner: 'bay-fighter' });

        entities.set('flagship', flagship);
        entities.set('escort-carrier', escortCarrier);
        entities.set('bay-fighter', bayFighter);
        entities.set('shot', shot);

        expect(resolveFleetRootUuid('shot', entities)).toBe('flagship');
        expect(resolveFleetRootUuid('bay-fighter', entities)).toBe('flagship');
        expect(resolveFleetRootUuid('escort-carrier', entities)).toBe('flagship');
        expect(areSameFleet('shot', 'flagship', entities)).toBeTrue();
        expect(areSameFleet('bay-fighter', 'flagship', entities)).toBeTrue();
        expect(areSameFleet('bay-fighter', 'escort-carrier', entities)).toBeTrue();

        // Submunition whose parent projectile expired falls back to living OwnerComponent.
        const sub = new Entity('submunition')
            .addComponent(SourceComponent, 'expired-parent-projectile')
            .addComponent(OwnerComponent, { owner: 'bay-fighter' });
        entities.set('sub', sub);
        expect(resolveFleetRootUuid('sub', entities)).toBe('flagship');
        expect(areSameFleet('sub', 'flagship', entities)).toBeTrue();

        // Cycle safety: A -> B -> A terminates cleanly without infinite loop.
        const cycA = makeShipEntity('cycA').addComponent(SourceComponent, 'cycB');
        const cycB = makeShipEntity('cycB').addComponent(SourceComponent, 'cycA');
        entities.set('cycA', cycA);
        entities.set('cycB', cycB);
        expect(() => resolveFleetRootUuid('cycA', entities)).not.toThrow();
        expect(areSameFleet('cycA', 'cycB', entities)).toBeFalse();
    });

    it('attributes hired escort shots to the owning flagship for kill credit and arena protection', async () => {
        const world = new World('escort-attribution-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, { time: 5_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        const protectionState = createArenaProtectionState();
        world.resources.set(ArenaProtectionStateResource, protectionState);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(DeathPlugin);

        const ownerState = createInitialPlayerState();
        ownerState.gameMode = 'ffa';
        ownerState.kills = 10;
        // Tier 7 Federation Carrier
        const owner = makeShipEntity('player', 'nova:143')
            .addComponent(PlayerStateComponent, ownerState)
            .addComponent(MultiplayerData, { owner: 'peer-1' });
        const escort = makeShipEntity('escort', 'nova:128')
            .addComponent(HiredEscortComponent, {
                ownerUuid: 'player',
                contractId: 'c-1',
                slot: 0,
            })
            .addComponent(MultiplayerData, { owner: 'server' });
        const escortShot = new Entity('escort-shot')
            .addComponent(SourceComponent, 'escort')
            .addComponent(OwnerComponent, { owner: 'escort' });

        // Spawn-protected newbie Shuttle target
        const newbieState = createInitialPlayerState();
        newbieState.gameMode = 'ffa';
        newbieState.kills = 0;
        const newbie = makeShipEntity('newbie', 'nova:128')
            .addComponent(PlayerStateComponent, newbieState)
            .addComponent(MultiplayerData, { owner: 'peer-2' })
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 100, max: 100, recharge: 0 }));

        // Unprotected enemy target (to verify LastAttackerComponent credits owner)
        const enemyState = createInitialPlayerState();
        enemyState.gameMode = 'ffa';
        enemyState.kills = 5;
        const enemy = makeShipEntity('enemy', 'nova:141')
            .addComponent(PlayerStateComponent, enemyState)
            .addComponent(MultiplayerData, { owner: 'peer-3' })
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 100, max: 100, recharge: 0 }));

        world.entities.set('player', owner);
        world.entities.set('escort', escort);
        world.entities.set('escort-shot', escortShot);
        world.entities.set('newbie', newbie);
        world.entities.set('enemy', enemy);
        markArenaShipSpawned(protectionState, 'newbie', 4_000);

        const resolved = resolveAttackerShipEntity('escort-shot', world.entities, SourceComponent, OwnerComponent);
        expect(resolved?.uuid).toBe('player');
        expect(resolveEffectiveAttackerTier(world.entities, escort)).toBeGreaterThanOrEqual(2);

        // Hired Tier 0 escort of a Tier 7 flagship MUST be blocked from damaging spawn-protected newbie!
        world.emitNow(DamagedEvent, {
            damage: { shield: 40, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'escort-shot',
        }, ['newbie']);
        expect(newbie.components.get(ShieldComponent)!.current).toBe(100);

        // Hired escort hitting unprotected enemy credits owning flagship as LastAttacker!
        world.emitNow(DamagedEvent, {
            damage: { shield: 40, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'escort-shot',
        }, ['enemy']);
        expect(enemy.components.get(ShieldComponent)!.current).toBe(60);
        expect(enemy.components.get(LastAttackerComponent)).toBe('player');
    });

    it('ignores multi-hop own-fleet splashes in ConquestFriendlyFireSystem', async () => {
        const world = new World('ff-lineage-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(TimeResource, { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        const runtime = createConquestRuntimeState();
        world.resources.set(ConquestRuntimeResource, runtime);
        world.addSystem(ConquestFriendlyFireSystem);

        const carrierBot = makeShipEntity('carrier', 'nova:143')
            .addComponent(ConquestBotComponent, {
                callsign: 'Carrier-1',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 5,
                gatheredCredits: 0,
                mode: 'attack',
                lastModeSwitchAt: 0,
                upgradePending: false,
            })
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 100, max: 100, recharge: 0 }));
        const escort = makeShipEntity('escort', 'nova:142')
            .addComponent(HiredEscortComponent, { ownerUuid: 'carrier', contractId: 'c1', slot: 0 })
            .addComponent(ConquestBotComponent, {
                callsign: 'Escort-1',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 3,
                gatheredCredits: 0,
                mode: 'attack',
                lastModeSwitchAt: 0,
                upgradePending: false,
            });
        const bayFighter = makeShipEntity('bay', 'nova:139')
            .addComponent(SourceComponent, 'escort')
            .addComponent(OwnerComponent, { owner: 'escort' })
            .addComponent(ConquestBotComponent, {
                callsign: 'Bay-1',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 1,
                gatheredCredits: 0,
                mode: 'attack',
                lastModeSwitchAt: 0,
                upgradePending: false,
            });

        world.entities.set('carrier', carrierBot);
        world.entities.set('escort', escort);
        world.entities.set('bay', bayFighter);

        // 2-hop bay fighter (bay -> escort -> carrier) hits carrier: must NOT flag rogue!
        world.emitNow(AppliedDamageEvent, {
            shield: 80,
            armor: 0,
            damager: 'bay',
            fromExplosion: false,
        }, ['carrier']);

        expect(bayFighter.components.get(ConquestBotComponent)?.rogueUntil).toBeUndefined();
        expect(runtime.friendlyFireByPair.size).toBe(0);
    });
});

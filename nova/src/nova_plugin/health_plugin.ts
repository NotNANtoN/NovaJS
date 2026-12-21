import * as t from 'io-ts';
import { Component } from "nova_ecs/component";
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from "nova_ecs/plugins/delta_plugin";
import { excludeFromStateHash, replicationPolicies } from "nova_ecs/plugins/multiplayer_plugin";
import { TimeResource } from "nova_ecs/plugins/time_plugin";
import { System } from "nova_ecs/system";
import { PlatformPlugin, PlatformResource } from "./platform_plugin";
import { applyStatDelta, getStatDelta, PartialStat, stat, Stat } from "./stat";


export const ShieldComponent = new Component<Stat>('Shield');
export const ArmorComponent = new Component<Stat>('Armor');
export const IonizationComponent = new Component<Stat>('Ionization');

/** Fraction of max shield & max armor repaired per second while landed (full in 4s from empty). */
export const LANDED_REPAIR_RATE_PER_SEC = 0.25;
/** Fraction of ionization cleared per second while landed (clears rapidly while docked). */
export const LANDED_ION_DECAY_RATE_PER_SEC = 0.50;

export interface LandedRepairInput {
    shield: number;
    maxShield: number;
    armor: number;
    maxArmor: number;
    ionization?: number;
    maxIonization?: number;
    elapsedSec: number;
}

export interface LandedRepairResult {
    shield: number;
    armor: number;
    ionization: number;
    complete: boolean;
}

/**
 * Pure landed hull/shield/ionization repair progression shared by the
 * authoritative server ledger and the browser Spaceport repair ticker.
 */
export function computeLandedRepairedHealth(input: LandedRepairInput): LandedRepairResult {
    const elapsed = Number.isFinite(input.elapsedSec) && input.elapsedSec > 0 ? input.elapsedSec : 0;
    const maxShield = Number.isFinite(input.maxShield) && input.maxShield > 0 ? input.maxShield : 0;
    const maxArmor = Number.isFinite(input.maxArmor) && input.maxArmor > 0 ? input.maxArmor : 0;
    const curShield = Number.isFinite(input.shield)
        ? Math.min(maxShield, Math.max(0, input.shield))
        : maxShield;
    const curArmor = Number.isFinite(input.armor)
        ? Math.min(maxArmor, Math.max(0, input.armor))
        : maxArmor;
    const curIon = Number.isFinite(input.ionization ?? 0)
        ? Math.max(0, input.ionization ?? 0)
        : 0;
    const ionScale = Number.isFinite(input.maxIonization ?? 0) && (input.maxIonization ?? 0) > 0
        ? (input.maxIonization as number)
        : Math.max(curIon, 100);

    const nextShield = maxShield > 0
        ? Math.min(maxShield, curShield + maxShield * LANDED_REPAIR_RATE_PER_SEC * elapsed)
        : 0;
    const nextArmor = maxArmor > 0
        ? Math.min(maxArmor, curArmor + maxArmor * LANDED_REPAIR_RATE_PER_SEC * elapsed)
        : 0;
    const nextIon = Math.max(0, curIon - ionScale * LANDED_ION_DECAY_RATE_PER_SEC * elapsed);

    const shieldDone = maxShield <= 0 || nextShield >= maxShield - 1e-6;
    const armorDone = maxArmor <= 0 || nextArmor >= maxArmor - 1e-6;
    const ionDone = nextIon <= 1e-6;

    return {
        shield: shieldDone ? maxShield : nextShield,
        armor: armorDone ? maxArmor : nextArmor,
        ionization: ionDone ? 0 : nextIon,
        complete: shieldDone && armorDone && ionDone,
    };
}

// Health stats recharge at 60 Hz on the server while getStatDelta throttles
// recharge packets to 1 Hz; exclude them from 500ms state hashes so recharging
// shields in combat never trigger false-positive full-entity resync requests.
excludeFromStateHash(ShieldComponent.name);
excludeFromStateHash(ArmorComponent.name);
excludeFromStateHash(IonizationComponent.name);

replicationPolicies.register(ShieldComponent, {
    codec: stat,
    authority: 'server',
    acceptInitialOwnerState: true,
});
replicationPolicies.register(ArmorComponent, {
    codec: stat,
    authority: 'server',
    acceptInitialOwnerState: true,
});
replicationPolicies.register(IonizationComponent, {
    codec: stat,
    authority: 'server',
    acceptInitialOwnerState: true,
});

const healthStats = [ShieldComponent, ArmorComponent, IonizationComponent]
    .map(statComponent => [statComponent, new System({
        name: `${statComponent.name}Recharge`,
        args: [statComponent, TimeResource, PlatformResource] as const,
        step(stat, time, platform) {
            // Health is server authority, so a client recharging locally would
            // only fight the values it is sent.
            if (platform !== 'node') {
                return;
            }
            stat.step(time.delta_s);
        }
    })] as const);

export const IonizationColorComponent =
    new Component<{ color: number }>('IonizationColorComponent');
const IonizationColor = t.type({ color: t.number });
replicationPolicies.register(IonizationColorComponent, {
    codec: IonizationColor,
    authority: 'server',
});

export const HealthPlugin: Plugin = {
    name: "HealthPlugin",
    build(world) {
        if (!world.resources.has(PlatformResource)) {
            world.addPlugin(PlatformPlugin);
        }
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }

        for (const [healthComponent, healthRecharge] of healthStats) {
            deltaMaker.addComponent(healthComponent, {
                componentType: stat,
                deltaType: PartialStat,
                snapshotValue: s => {
                    s.markSent();
                    return s;
                },
                isSnapshotDirty: (_a, b) => b.hasPendingDelta(),
                getDelta: getStatDelta,
                applyDelta: applyStatDelta,
            });

            world.addSystem(healthRecharge);
        }
        deltaMaker.addComponent(IonizationColorComponent, {
            componentType: IonizationColor,
            snapshotValue: d => ({ color: d.color }),
            isSnapshotDirty: (a, b) => a.color !== b.color,
            getDelta: (a, b) => (
                a.color !== b.color
                    ? [{ op: 'replace' as const, path: ['color'], value: b.color }]
                    : undefined
            ),
        });
    }
}


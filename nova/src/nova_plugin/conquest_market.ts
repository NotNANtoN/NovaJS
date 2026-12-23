import * as t from 'io-ts';

export const MARKET_MIN_MULTIPLIER = 0.65;
export const MARKET_MAX_MULTIPLIER = 1.35;
export const MARKET_SATURATION_PER_TON = 0.04;
export const MARKET_CROSS_PORT_BOOST_FACTOR = 0.42;
export const MARKET_HALF_LIFE_MS = 90_000;
const MARKET_DECAY_LN2 = Math.LN2 / MARKET_HALF_LIFE_MS;
const MAX_TRACKED_PORTS = 16;
const MAX_TRACKED_COMMODITIES_PER_PORT = 12;

/**
 * Compact replicated market demand snapshot for a single port:
 * maps commodity name -> live price multiplier in `[0.65, 1.35]`.
 * Neutral `1.00` entries are omitted to keep network deltas minimal.
 */
export const MarketPortSnapshotCodec = t.type({
    planetId: t.string,
    multipliers: t.record(t.string, t.number),
});
export type MarketPortSnapshot = t.TypeOf<typeof MarketPortSnapshotCodec>;

export const MarketTrendEntryCodec = t.type({
    commodity: t.string,
    multiplier: t.number,
});
export type MarketTrendEntry = t.TypeOf<typeof MarketTrendEntryCodec>;

function clampMultiplier(value: number): number {
    if (!Number.isFinite(value)) return 1;
    const clamped = Math.max(MARKET_MIN_MULTIPLIER, Math.min(MARKET_MAX_MULTIPLIER, value));
    return Math.round(clamped * 100) / 100;
}

/**
 * Converts signed demand pressure (`pressure < 0` = oversupplied,
 * `pressure > 0` = high demand, `pressure === 0` = neutral) into a
 * live price multiplier in `[0.65, 1.35]`.
 */
export function pressureToMultiplier(pressure: number): number {
    if (!Number.isFinite(pressure) || pressure === 0) {
        return 1;
    }
    const clamped = Math.max(-1, Math.min(1, pressure));
    if (clamped < 0) {
        return clampMultiplier(1 + clamped * (1 - MARKET_MIN_MULTIPLIER));
    }
    return clampMultiplier(1 + clamped * (MARKET_MAX_MULTIPLIER - 1));
}

/**
 * Reads the live price multiplier for `commodity` at `planetId` from a
 * replicated `MarketPortSnapshot[]` array. Defaults to `1.0` when neutral.
 */
export function getMarketPriceMultiplier(
    marketPorts: readonly MarketPortSnapshot[] | undefined,
    planetId: string | undefined,
    commodity: string | undefined,
): number {
    if (!marketPorts || !planetId || !commodity) {
        return 1;
    }
    const port = marketPorts.find(p => p.planetId === planetId);
    if (!port) {
        return 1;
    }
    const value = port.multipliers[commodity];
    return typeof value === 'number' && Number.isFinite(value)
        ? clampMultiplier(value)
        : 1;
}

/**
 * Summarizes the top high-demand and oversupplied commodities at a port for
 * the `M` Mega-System Map Inspector Card.
 */
export function getTopMarketTrendsForPort(
    marketPorts: readonly MarketPortSnapshot[] | undefined,
    planetId: string | undefined,
    limit = 3,
): { highDemand: MarketTrendEntry[]; oversupplied: MarketTrendEntry[] } {
    if (!marketPorts || !planetId) {
        return { highDemand: [], oversupplied: [] };
    }
    const port = marketPorts.find(p => p.planetId === planetId);
    if (!port) {
        return { highDemand: [], oversupplied: [] };
    }
    const highDemand: MarketTrendEntry[] = [];
    const oversupplied: MarketTrendEntry[] = [];
    for (const [commodity, rawMult] of Object.entries(port.multipliers)) {
        const multiplier = clampMultiplier(rawMult);
        if (multiplier >= 1.03) {
            highDemand.push({ commodity, multiplier });
        } else if (multiplier <= 0.97) {
            oversupplied.push({ commodity, multiplier });
        }
    }
    highDemand.sort((a, b) => b.multiplier - a.multiplier || a.commodity.localeCompare(b.commodity));
    oversupplied.sort((a, b) => a.multiplier - b.multiplier || a.commodity.localeCompare(b.commodity));
    return {
        highDemand: highDemand.slice(0, limit),
        oversupplied: oversupplied.slice(0, limit),
    };
}

/**
 * Authoritative, exponential-decay Supply & Demand ledger held by
 * `ConquestMatchController`.
 *
 * Delivering bulk/industrial cargo to a port saturates local demand for that
 * commodity (driving price down toward `0.65×`) and lifts demand at competing
 * ports (driving prices up toward `1.35×`). All pressures smoothly decay back
 * toward `1.00×` with a 90-second half-life.
 */
export class ConquestMarketLedger {
    private readonly pressureByPort = new Map<string, Map<string, number>>();
    private readonly knownPorts = new Set<string>();
    private lastDecayAt: number | undefined;
    private lastSnapshotSignature = '';

    registerPort(planetId: string): void {
        if (!planetId) return;
        this.knownPorts.add(planetId);
    }

    reset(): void {
        this.pressureByPort.clear();
        this.lastDecayAt = undefined;
        this.lastSnapshotSignature = '';
    }

    getMultiplier(planetId: string, commodity: string, now?: number): number {
        if (now !== undefined) {
            this.decay(now);
        }
        const portMap = this.pressureByPort.get(planetId);
        if (!portMap) return 1;
        return pressureToMultiplier(portMap.get(commodity) ?? 0);
    }

    recordDelivery(
        planetId: string,
        commodity: string,
        tons: number,
        now: number,
        competingPortIds?: readonly string[],
    ): boolean {
        const cleanTons = Number.isFinite(tons) ? Math.max(0, tons) : 0;
        if (!planetId || !commodity || cleanTons <= 0) {
            return false;
        }
        this.decay(now);
        this.knownPorts.add(planetId);
        if (competingPortIds) {
            for (const otherId of competingPortIds) {
                if (otherId) this.knownPorts.add(otherId);
            }
        }

        const delta = Math.min(1, cleanTons * MARKET_SATURATION_PER_TON);
        const portMap = this.getOrCreatePortMap(planetId);
        const prev = portMap.get(commodity) ?? 0;
        const next = Math.max(-1, Math.min(1, prev - delta));
        this.setPressure(portMap, commodity, next);

        const others: string[] = [];
        for (const otherId of this.knownPorts) {
            if (otherId !== planetId) {
                others.push(otherId);
            }
        }
        if (others.length > 0) {
            const boostEach = Math.min(
                0.65,
                (delta * MARKET_CROSS_PORT_BOOST_FACTOR) / Math.max(1, others.length * 0.55),
            );
            for (const otherId of others) {
                const otherMap = this.getOrCreatePortMap(otherId);
                const otherPrev = otherMap.get(commodity) ?? 0;
                this.setPressure(otherMap, commodity, Math.max(-1, Math.min(1, otherPrev + boostEach)));
            }
        }

        return this.checkSnapshotChanged();
    }

    decay(now: number): boolean {
        if (!Number.isFinite(now)) {
            return false;
        }
        if (this.lastDecayAt === undefined) {
            this.lastDecayAt = now;
            return false;
        }
        const elapsed = now - this.lastDecayAt;
        if (elapsed < 1_000) {
            return false;
        }
        this.lastDecayAt = now;
        const factor = Math.exp(-MARKET_DECAY_LN2 * elapsed);

        for (const [portId, portMap] of this.pressureByPort) {
            for (const [commodity, pressure] of portMap) {
                const next = pressure * factor;
                if (Math.abs(next) < 0.025) {
                    portMap.delete(commodity);
                } else {
                    portMap.set(commodity, next);
                }
            }
            if (portMap.size === 0) {
                this.pressureByPort.delete(portId);
            }
        }

        return this.checkSnapshotChanged();
    }

    toSnapshot(): MarketPortSnapshot[] {
        const snapshots: MarketPortSnapshot[] = [];
        const portIds = [...this.pressureByPort.keys()].sort();
        for (const portId of portIds) {
            if (snapshots.length >= MAX_TRACKED_PORTS) break;
            const portMap = this.pressureByPort.get(portId)!;
            const entries = [...portMap.entries()]
                .map(([commodity, pressure]) => [commodity, pressureToMultiplier(pressure)] as const)
                .filter(([, mult]) => Math.abs(mult - 1) >= 0.02)
                .sort((a, b) => Math.abs(b[1] - 1) - Math.abs(a[1] - 1) || a[0].localeCompare(b[0]))
                .slice(0, MAX_TRACKED_COMMODITIES_PER_PORT);
            if (entries.length === 0) continue;
            const multipliers: Record<string, number> = {};
            for (const [commodity, mult] of entries) {
                multipliers[commodity] = mult;
            }
            snapshots.push({ planetId: portId, multipliers });
        }
        return snapshots;
    }

    private getOrCreatePortMap(planetId: string): Map<string, number> {
        let map = this.pressureByPort.get(planetId);
        if (!map) {
            if (this.pressureByPort.size >= MAX_TRACKED_PORTS) {
                const oldestKey = this.pressureByPort.keys().next().value;
                if (oldestKey !== undefined) {
                    this.pressureByPort.delete(oldestKey);
                }
            }
            map = new Map();
            this.pressureByPort.set(planetId, map);
        }
        return map;
    }

    private setPressure(portMap: Map<string, number>, commodity: string, value: number): void {
        if (Math.abs(value) < 0.025) {
            portMap.delete(commodity);
        } else {
            portMap.set(commodity, value);
        }
    }

    private checkSnapshotChanged(): boolean {
        const snap = this.toSnapshot();
        const sig = JSON.stringify(snap);
        if (sig === this.lastSnapshotSignature) {
            return false;
        }
        this.lastSnapshotSignature = sig;
        return true;
    }
}

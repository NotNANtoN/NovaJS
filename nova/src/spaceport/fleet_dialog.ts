import { OutfitData } from 'novadatainterface/OutfitData';
import { PlanetData } from 'novadatainterface/PlanetData';
import { ShipData } from 'novadatainterface/ShipData';
import { ammoOutfitIds } from 'novadatainterface/WeaponData';
import { Entity } from 'nova_ecs/entity';
import * as PIXI from 'pixi.js';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { sameResourceId } from '../common/resource_id';
import {
    combatShopTransaction,
    type CombatShopResult,
} from '../nova_plugin/combat_resources';
import {
    computeOutfitHangarDiscount,
    computeShipHangarDiscount,
    effectiveArenaOutfitPrice,
    effectiveArenaOutfitSellRefund,
} from '../nova_plugin/conquest_cargo';
import { isArenaMode, isFfaMegaMode } from '../nova_plugin/conquest_config';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import {
    MAXIMUM_ESCORTS,
    resolveEscortOutfitsRecord,
} from '../nova_plugin/escort_terms';
import { isInhabitedStellar, isVellosHullId } from '../nova_plugin/fuel';
import {
    ArmorComponent,
    computeLandedRepairedHealth,
    ShieldComponent,
} from '../nova_plugin/health_plugin';
import { applyOutfitPhysics, OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import { loadPlayerContribute } from '../nova_plugin/player_contribute';
import { EscortContract, PlayerState, PlayerStateComponent } from '../nova_plugin/player_state';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import { hasSpaceportService, isPurchaseAvailable } from './availability';
import { Button } from './button';
import { CLASSIC_MAC_FONT, CLASSIC_MAC_TITLE_FONT } from './classic_dialog';
import { Menu } from './menu';
import { formatPrice } from './outfitter';
import { SHIP_INFO_LAYOUT } from './ship_info_layout';
import { playSpaceportSound } from './spaceport_sound';

type FleetViewMode = 'roster' | 'buy_ship' | 'outfit';

const MAX_ROSTER_SLOTS = 1 + MAXIMUM_ESCORTS; // Flagship + 4 escorts = 5
const LIST_PAGE_SIZE = 7;

const COLOR_TEXT = 0xffffff;
const COLOR_MUTED = 0xb8bcc4;
const COLOR_DIM = 0x9ca3af;
const COLOR_GOLD = 0xe8df7a;
const COLOR_RED = 0xe05858;
const COLOR_SHIELD = 0x7aa6d8;
const COLOR_ARMOR = 0xc9b458;
const COLOR_BORDER = 0x4b525c;
const COLOR_BORDER_DIM = 0x2f3540;

function addMaskedText(
    parent: PIXI.Container,
    x: number,
    y: number,
    width: number,
    height: number,
    style: PIXI.TextStyleOptions,
    text = '',
): PIXI.Text {
    const node = new PIXI.Text({
        text,
        style: {
            ...style,
            wordWrap: true,
            wordWrapWidth: width,
        },
    });
    node.position.set(x, y);
    const mask = new PIXI.Graphics().rect(x, y, width, height).fill(0xffffff);
    node.mask = mask;
    parent.addChild(mask, node);
    return node;
}

function drawBar(
    gfx: PIXI.Graphics,
    x: number,
    y: number,
    w: number,
    h: number,
    ratio: number,
    fillColor: number,
): void {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
    gfx.rect(x, y, w, h).fill(0x12151b).stroke({ color: COLOR_BORDER, width: 1 });
    const innerW = Math.round((w - 2) * clamped);
    if (innerW > 0) {
        gfx.rect(x + 1, y + 1, innerW, Math.max(1, h - 2)).fill(fillColor);
    }
}

export interface FleetShipRowMetrics {
    readonly shieldPct: number;
    readonly armorPct: number;
    readonly repairing: boolean;
    readonly atCurrentPort: boolean;
    readonly locationLabel: string;
}

/**
 * Pure helper computing display telemetry for a fleet escort (applying local
 * gradual docking repair preview for ships docked at the current inhabited port).
 */
export function computeEscortDisplayMetrics(
    escort: EscortContract,
    shipData: ShipData | undefined,
    outfitsData: ReadonlyMap<string, OutfitData>,
    currentPlanetId: string | undefined,
    currentPlanetName: string,
    planetNames: ReadonlyMap<string, string>,
    canRepairHere: boolean,
    nowMs: number,
): FleetShipRowMetrics {
    const outfitsRec = resolveEscortOutfitsRecord(escort, shipData);
    const loaded: Array<readonly [OutfitData, number]> = [];
    for (const [id, count] of Object.entries(outfitsRec)) {
        const od = outfitsData.get(id);
        if (od && count > 0) loaded.push([od, count]);
    }
    const phys = shipData
        ? (loaded.length > 0 ? applyOutfitPhysics(shipData.physics, loaded) : shipData.physics)
        : undefined;
    const maxShield = Math.max(0, escort.maxShield ?? phys?.shield ?? 0);
    const maxArmor = Math.max(0, escort.maxArmor ?? phys?.armor ?? 0);
    const atCurrentPort = !escort.dockedAtPlanetId
        || (currentPlanetId !== undefined && sameResourceId(escort.dockedAtPlanetId, currentPlanetId));
    const elapsedSec = canRepairHere && atCurrentPort && escort.dockedAtMs !== undefined
        ? Math.max(0, (nowMs - escort.dockedAtMs) / 1000)
        : 0;
    const hasDamage = (escort.shield !== undefined && escort.shield < maxShield - 1e-6)
        || (escort.armor !== undefined && escort.armor < maxArmor - 1e-6)
        || (escort.ionization !== undefined && escort.ionization > 1e-6);
    const preview = hasDamage
        ? computeLandedRepairedHealth({
            shield: escort.shield ?? maxShield,
            maxShield,
            armor: escort.armor ?? maxArmor,
            maxArmor,
            ionization: escort.ionization ?? 0,
            maxIonization: 100,
            elapsedSec,
        })
        : { shield: maxShield, armor: maxArmor, ionization: 0, complete: true };

    const shieldPct = maxShield > 0 ? Math.min(100, Math.max(0, Math.round((preview.shield / maxShield) * 100))) : 100;
    const armorPct = maxArmor > 0 ? Math.min(100, Math.max(0, Math.round((preview.armor / maxArmor) * 100))) : 100;
    const repairing = canRepairHere && atCurrentPort && !preview.complete;
    const dockedName = escort.dockedAtPlanetId
        ? (planetNames.get(escort.dockedAtPlanetId) ?? escort.dockedAtPlanetId)
        : currentPlanetName;
    const locationLabel = atCurrentPort
        ? (repairing ? `Repairing at ${currentPlanetName} (+25%/s)` : `Docked at ${currentPlanetName} • Ready`)
        : `Docked at ${dockedName}${!preview.complete ? ' • Damaged' : ''}`;

    return { shieldPct, armorPct, repairing, atCurrentPort, locationLabel };
}

/**
 * Spaceport Fleet Command dialog built on retail EV Nova PICT 8507 (614×537):
 * - Left pane: Active Fleet Roster (Flagship + up to 4 escort slots) with live
 *   gradual repair bars, ownership/contract tags, and hub location.
 * - Right pane: Vessel Inspector with ship artwork, mass/mount/cargo specs,
 *   real-time Hull & Shield telemetry (+25%/s drydock repair — zero free heals),
 *   and mounted weapons/outfits/ammo readout.
 * - Seamless inline sub-views for buying owned escorts (`Buy Ship`) and
 *   outfitting/refilling individual escorts (`Outfit` / `Refill`), plus
 *   one-click `Flagship` swap to take the helm of any surviving escort docked here.
 */
export class FleetDialog extends Menu<Entity> {
    onFlagshipSwapped?: (result: CombatShopResult) => Promise<void>;
    onFleetMutated?: () => void;

    private planetData?: PlanetData;
    private viewMode: FleetViewMode = 'roster';
    /** 0 = Flagship, 1..N = escort index + 1 */
    private selectedRosterIndex = 0;
    private selectedBuyIndex = 0;
    private buyScrollOffset = 0;
    private selectedOutfitIndex = 0;
    private outfitScrollOffset = 0;
    private outfitTargetContractId?: string;
    private busy = false;
    private statusMessage = '';
    private statusColor = COLOR_GOLD;
    private renderSeq = 0;
    private repairTicker?: ReturnType<typeof setInterval>;

    private readonly shipCache = new Map<string, ShipData>();
    private readonly outfitCache = new Map<string, OutfitData>();
    private readonly planetNameCache = new Map<string, string>();
    private buyableShips: ShipData[] = [];
    private buyableOutfits: OutfitData[] = [];
    private activeAmmoIds = new Set<string>();

    private readonly titleText: PIXI.Text;
    private readonly headerText: PIXI.Text;
    private readonly leftPane = new PIXI.Container();
    private readonly rightPane = new PIXI.Container();
    private readonly statusText: PIXI.Text;
    private readonly infoWellText: PIXI.Text;

    private readonly flagshipBtn: Button;
    private readonly outfitBtn: Button;
    private readonly refillBtn: Button;
    private readonly buyShipBtn: Button;
    private readonly sellShipBtn: Button;
    private readonly doneBtn: Button;

    constructor(gameData: GameData, controlEvents: Observable<ControlEvent>) {
        super(gameData, SHIP_INFO_LAYOUT.background, controlEvents);

        this.titleText = new PIXI.Text({
            text: 'Fleet Command',
            style: {
                ...CLASSIC_MAC_TITLE_FONT,
                fontSize: 13,
                fontWeight: 'bold',
                fill: COLOR_TEXT,
                align: 'center',
            },
        });
        this.titleText.anchor.set(0.5, 0);
        this.titleText.position.set(0, -254);
        this.container.addChild(this.titleText);

        this.headerText = new PIXI.Text({
            text: '',
            style: {
                ...CLASSIC_MAC_FONT,
                fontSize: 10,
                fill: COLOR_MUTED,
                align: 'center',
            },
        });
        this.headerText.anchor.set(0.5, 0);
        this.headerText.position.set(0, -232);
        this.container.addChild(this.headerText);

        this.leftPane.position.set(-290, -208);
        this.leftPane.eventMode = 'static';
        this.leftPane.hitArea = new PIXI.Rectangle(0, 0, 254, 338);
        this.leftPane.on('wheel', (event: PIXI.FederatedWheelEvent) => {
            const delta = event.deltaY > 0 ? 1 : -1;
            if (this.viewMode === 'buy_ship') {
                this.scrollList('buy', delta);
            } else if (this.viewMode === 'outfit') {
                this.scrollList('outfit', delta);
            }
        });
        this.rightPane.position.set(-26, -208);
        this.container.addChild(this.leftPane, this.rightPane);

        this.statusText = addMaskedText(this.container, -290, 147, 580, 18, {
            ...CLASSIC_MAC_FONT,
            fontSize: 10,
            fill: COLOR_GOLD,
            align: 'center',
        });

        this.infoWellText = addMaskedText(this.container, -290, 180, 240, 76, {
            ...CLASSIC_MAC_FONT,
            fontSize: 9,
            fill: COLOR_DIM,
            lineHeight: 14,
        }, [
            'FLEET SURVIVAL & REPAIR',
            '• Docked ships repair at 25%/s (no instant heals).',
            '• On flagship loss, escorts retreat to nearest hub.',
            '• Take Helm swaps you into any ship docked here.',
        ].join('\n'));

        // Unified weathered brushed-pewter steel backing plate for the 2×3 button deck,
        // sitting cleanly over PICT 8507's 1-row step so both button rows share one chassis.
        const deckPlate = new PIXI.Graphics();
        deckPlate.rect(-36, 179, 331, 77).fill(0x52504d);
        for (let sy = 181; sy < 255; sy += 2) {
            const bandColor = ((sy - 181) % 4 === 0) ? 0x5c5a56 : 0x4b4946;
            deckPlate.rect(-35, sy, 329, 1).fill({ color: bandColor, alpha: 0.72 });
        }
        // Subtle weathered patina vignette & authentic 1px top-left bright / bottom-right dark bevels
        deckPlate.rect(-36, 179, 331, 77).stroke({ color: 0x262523, width: 1 });
        deckPlate.moveTo(-35, 180).lineTo(294, 180).stroke({ color: 0x8e8b85, width: 1 });
        deckPlate.moveTo(-35, 180).lineTo(-35, 255).stroke({ color: 0x7b7873, width: 1 });
        deckPlate.moveTo(-35, 255).lineTo(294, 255).stroke({ color: 0x2d2c29, width: 1 });
        deckPlate.moveTo(294, 180).lineTo(294, 255).stroke({ color: 0x2d2c29, width: 1 });
        this.container.addChild(deckPlate);

        // Lower-right brushed-steel 2×3 EV Nova button deck (Button total width = middleWidth + 26)
        this.flagshipBtn = new Button(gameData, 'Take Helm', 76, { x: -28, y: 189 });
        this.outfitBtn = new Button(gameData, 'Outfit', 74, { x: 80, y: 189 });
        this.refillBtn = new Button(gameData, 'Refill', 76, { x: 186, y: 189 });
        this.buyShipBtn = new Button(gameData, 'Buy Ship', 76, { x: -28, y: 221 });
        this.sellShipBtn = new Button(gameData, 'Sell Ship', 74, { x: 80, y: 221 });
        this.doneBtn = new Button(gameData, 'Done', 76, { x: 186, y: 221 });

        this.flagshipBtn.click.subscribe(() => void this.handleBtn1());
        this.outfitBtn.click.subscribe(() => void this.handleBtn2());
        this.refillBtn.click.subscribe(() => void this.handleBtn3());
        this.buyShipBtn.click.subscribe(() => void this.handleBtn4());
        this.sellShipBtn.click.subscribe(() => void this.handleBtn5());
        this.doneBtn.click.subscribe(() => this.handleBtn6());

        this.addButtons({
            flagship: this.flagshipBtn,
            outfit: this.outfitBtn,
            refill: this.refillBtn,
            buyShip: this.buyShipBtn,
            sellShip: this.sellShipBtn,
            done: this.doneBtn,
        });

        this.controls.controls = {
            up: () => this.moveSelection(-1),
            down: () => this.moveSelection(1),
            depart: () => this.handleBtn6(),
        };
    }

    setPlanetData(planetData: PlanetData | undefined): void {
        this.planetData = planetData;
        if (planetData) {
            this.planetNameCache.set(planetData.id, planetData.name);
        }
    }

    override async show(input: Entity): Promise<Entity> {
        await this.buildPromise;
        this.setInput(input);
        this.viewMode = 'roster';
        this.selectedRosterIndex = 0;
        this.selectedBuyIndex = 0;
        this.buyScrollOffset = 0;
        this.selectedOutfitIndex = 0;
        this.outfitScrollOffset = 0;
        this.outfitTargetContractId = undefined;
        this.statusMessage = '';
        this.statusColor = COLOR_GOLD;

        await this.preloadFleetCatalog();
        this.renderView();
        this.startRepairTicker();
        try {
            return await super.show(input);
        } finally {
            this.stopRepairTicker();
        }
    }

    private anyShipRepairingHere(): boolean {
        if (!this.planetData || !isInhabitedStellar(this.planetData)) return false;
        const flagShield = this.input?.components.get(ShieldComponent);
        const flagArmor = this.input?.components.get(ArmorComponent);
        if (
            (flagShield && flagShield.max > 0 && flagShield.current < flagShield.max - 1e-6)
            || (flagArmor && flagArmor.max > 0 && flagArmor.current < flagArmor.max - 1e-6)
        ) {
            return true;
        }
        const nowMs = Date.now();
        for (const es of this.getEscorts()) {
            const metrics = computeEscortDisplayMetrics(
                es,
                this.shipCache.get(es.shipId),
                this.outfitCache,
                this.planetData.id,
                this.planetData.name,
                this.planetNameCache,
                true,
                nowMs,
            );
            if (metrics.repairing) return true;
        }
        return false;
    }

    private startRepairTicker(): void {
        this.stopRepairTicker();
        if (typeof setInterval === 'undefined') return;
        this.repairTicker = setInterval(() => {
            if (!this.container.visible || this.container.destroyed) {
                this.stopRepairTicker();
                return;
            }
            if (this.viewMode === 'roster' && !this.busy && this.anyShipRepairingHere()) {
                this.renderView(false);
            }
        }, 250);
    }

    private stopRepairTicker(): void {
        if (this.repairTicker !== undefined) {
            clearInterval(this.repairTicker);
            this.repairTicker = undefined;
        }
    }

    private getPlayerState(): PlayerState | undefined {
        return this.input?.components.get(PlayerStateComponent);
    }

    private getEscorts(): EscortContract[] {
        return this.getPlayerState()?.escorts ?? [];
    }

    private getSelectedEscort(): EscortContract | undefined {
        if (this.selectedRosterIndex <= 0) return undefined;
        return this.getEscorts()[this.selectedRosterIndex - 1];
    }

    private setStatus(msg: string, color = COLOR_GOLD): void {
        this.statusMessage = msg;
        this.statusColor = color;
        this.statusText.style.fill = color;
        this.statusText.text = msg;
    }

    private async preloadFleetCatalog(): Promise<void> {
        const ps = this.getPlayerState();
        if (!ps) return;
        const shipIds = new Set<string>([ps.shipId]);
        const outfitIds = new Set<string>();
        const planetIds = new Set<string>();

        const flagOutfits = this.input?.components.get(OutfitsStateComponent);
        if (flagOutfits) {
            for (const [oid, val] of flagOutfits) {
                if (val.count > 0) outfitIds.add(oid);
            }
        }
        for (const es of ps.escorts ?? []) {
            shipIds.add(es.shipId);
            if (es.dockedAtPlanetId) planetIds.add(es.dockedAtPlanetId);
            if (es.outfits) {
                for (const [oid, count] of Object.entries(es.outfits)) {
                    if (count > 0) outfitIds.add(oid);
                }
            }
        }

        await Promise.all([
            ...[...shipIds].map(async id => {
                if (this.shipCache.has(id)) return;
                const s = await this.gameData.data.Ship.get(id).catch(() => undefined);
                if (s) {
                    this.shipCache.set(id, s);
                    for (const oid of Object.keys(s.outfits)) outfitIds.add(oid);
                }
            }),
            ...[...planetIds].map(async pid => {
                if (this.planetNameCache.has(pid)) return;
                const p = await this.gameData.data.Planet.get(pid).catch(() => undefined);
                if (p) this.planetNameCache.set(pid, p.name);
            }),
        ]);

        await Promise.all([...outfitIds].map(async id => {
            if (this.outfitCache.has(id)) return;
            const o = await this.gameData.data.Outfit.get(id).catch(() => undefined);
            if (o) this.outfitCache.set(id, o);
        }));

        // Resolve ammo outfit IDs for installed weapons so ammo readouts are highlighted cleanly
        const weaponIds = new Set<string>();
        for (const od of this.outfitCache.values()) {
            if (!od.weapons) continue;
            for (const [wid, cnt] of Object.entries(od.weapons)) {
                if (cnt > 0) weaponIds.add(wid);
            }
        }
        const loadedWeapons = await Promise.all([...weaponIds].map(wid =>
            this.gameData.data.Weapon.get(wid).catch(() => undefined),
        ));
        for (const w of loadedWeapons) {
            if (!w) continue;
            for (const aid of ammoOutfitIds(w.ammoType)) {
                this.activeAmmoIds.add(aid);
            }
        }
    }

    private async loadBuyableShips(): Promise<void> {
        const ps = this.getPlayerState();
        if (!ps || !this.planetData) {
            this.buyableShips = [];
            return;
        }
        const ids = (await this.gameData.ids).Ship;
        const outfitsMap = this.input?.components.get(OutfitsStateComponent) ?? new Map();
        const contribute = await loadPlayerContribute(this.gameData, {
            shipId: ps.shipId,
            outfits: outfitsMap,
            activeRanks: ps.activeRanks ?? [],
            activeCrons: [],
        });
        const allShips = await Promise.all(ids.map(id =>
            this.shipCache.get(id) ?? this.gameData.data.Ship.get(id).catch(() => undefined),
        ));
        const available: ShipData[] = [];
        for (const s of allShips) {
            if (!s) continue;
            this.shipCache.set(s.id, s);
            if (isVellosHullId(s.id)) continue;
            if (!isPurchaseAvailable(s, this.planetData, ps, outfitsMap, contribute)) continue;
            available.push(s);
        }
        available.sort((a, b) => a.cost - b.cost || b.displayWeight - a.displayWeight);
        this.buyableShips = available;
        for (const s of available) {
            if (s.pict) {
                void this.gameData.textureFromPictAsync(s.pict, 80).catch(() => {});
            }
        }
        this.selectedBuyIndex = Math.min(this.selectedBuyIndex, Math.max(0, available.length - 1));
        this.buyScrollOffset = 0;
    }

    private async loadBuyableOutfits(escort: EscortContract): Promise<void> {
        const ps = this.getPlayerState();
        if (!ps || !this.planetData) {
            this.buyableOutfits = [];
            return;
        }
        const escortShip = this.shipCache.get(escort.shipId)
            ?? await this.gameData.data.Ship.get(escort.shipId).catch(() => undefined);
        if (escortShip) this.shipCache.set(escortShip.id, escortShip);
        const esOutfitsRec = resolveEscortOutfitsRecord(escort, escortShip);
        const esInvMap = new Map<string, number>(Object.entries(esOutfitsRec));
        const flagOutfits = this.input?.components.get(OutfitsStateComponent) ?? new Map();
        const contribute = await loadPlayerContribute(this.gameData, {
            shipId: ps.shipId,
            outfits: flagOutfits,
            activeRanks: ps.activeRanks ?? [],
            activeCrons: [],
        });
        const ids = (await this.gameData.ids).Outfit;
        const allOutfits = await Promise.all(ids.map(id =>
            this.outfitCache.get(id) ?? this.gameData.data.Outfit.get(id).catch(() => undefined),
        ));
        const available: OutfitData[] = [];
        for (const o of allOutfits) {
            if (!o) continue;
            this.outfitCache.set(o.id, o);
            if (o.id.startsWith('conquest:vellos_') || o.id === 'nova:188') continue;
            if (((o.flags ?? 0) & 0x0010) !== 0) continue; // skip one-time mission outfits
            const ownedCount = esOutfitsRec[o.id] ?? 0;
            const buyableHere = isPurchaseAvailable(o, this.planetData, ps, esInvMap, contribute);
            if (!buyableHere && ownedCount <= 0) continue;
            available.push(o);
        }
        available.sort((a, b) => {
            const aOwned = (esOutfitsRec[a.id] ?? 0) > 0 ? 1 : 0;
            const bOwned = (esOutfitsRec[b.id] ?? 0) > 0 ? 1 : 0;
            if (aOwned !== bOwned) return bOwned - aOwned;
            return b.displayWeight - a.displayWeight || a.price - b.price;
        });
        this.buyableOutfits = available;
        for (const o of available) {
            if (o.pict) {
                void this.gameData.textureFromPictAsync(o.pict, 80).catch(() => {});
            }
        }
        this.selectedOutfitIndex = Math.min(this.selectedOutfitIndex, Math.max(0, available.length - 1));
        this.outfitScrollOffset = Math.min(this.outfitScrollOffset, Math.max(0, available.length - LIST_PAGE_SIZE));
    }

    private moveSelection(delta: number): void {
        if (this.busy) return;
        if (this.viewMode === 'roster') {
            const count = 1 + this.getEscorts().length;
            this.selectedRosterIndex = (this.selectedRosterIndex + delta + count) % count;
            this.renderView();
            return;
        }
        if (this.viewMode === 'buy_ship' && this.buyableShips.length > 0) {
            this.selectedBuyIndex = Math.max(0, Math.min(this.buyableShips.length - 1, this.selectedBuyIndex + delta));
            if (this.selectedBuyIndex < this.buyScrollOffset) this.buyScrollOffset = this.selectedBuyIndex;
            if (this.selectedBuyIndex >= this.buyScrollOffset + LIST_PAGE_SIZE) {
                this.buyScrollOffset = this.selectedBuyIndex - LIST_PAGE_SIZE + 1;
            }
            this.renderView();
            return;
        }
        if (this.viewMode === 'outfit' && this.buyableOutfits.length > 0) {
            this.selectedOutfitIndex = Math.max(0, Math.min(this.buyableOutfits.length - 1, this.selectedOutfitIndex + delta));
            if (this.selectedOutfitIndex < this.outfitScrollOffset) this.outfitScrollOffset = this.selectedOutfitIndex;
            if (this.selectedOutfitIndex >= this.outfitScrollOffset + LIST_PAGE_SIZE) {
                this.outfitScrollOffset = this.selectedOutfitIndex - LIST_PAGE_SIZE + 1;
            }
            this.renderView();
        }
    }

    private scrollList(kind: 'buy' | 'outfit', delta: number): void {
        if (kind === 'buy') {
            const maxOff = Math.max(0, this.buyableShips.length - LIST_PAGE_SIZE);
            this.buyScrollOffset = Math.max(0, Math.min(maxOff, this.buyScrollOffset + delta));
        } else {
            const maxOff = Math.max(0, this.buyableOutfits.length - LIST_PAGE_SIZE);
            this.outfitScrollOffset = Math.max(0, Math.min(maxOff, this.outfitScrollOffset + delta));
        }
        this.renderView();
    }

    private canUseOutfitterHere(): boolean {
        const ps = this.getPlayerState();
        if (!this.planetData || this.planetData.hasOutfitter === false) return false;
        return hasSpaceportService(this.planetData, 'outfitter')
            || (!isFfaMegaMode(ps) && isArenaMode(ps) && Boolean(this.planetData.inhabited));
    }

    private canUseShipyardHere(): boolean {
        return Boolean(this.planetData && hasSpaceportService(this.planetData, 'shipyard'));
    }

    private escortNeedsAmmoRefill(escort: EscortContract | undefined): boolean {
        if (!escort || !this.canUseOutfitterHere()) return false;
        const esShip = this.shipCache.get(escort.shipId);
        const esRec = resolveEscortOutfitsRecord(escort, esShip);
        for (const [oid, count] of Object.entries(esRec)) {
            if (count <= 0) continue;
            const od = this.outfitCache.get(oid);
            if (!od?.weapons) continue;
            for (const [wid, wCount] of Object.entries(od.weapons)) {
                if (wCount <= 0) continue;
                const w = this.gameData.data.Weapon.getCached(wid);
                if (!w) continue;
                for (const aid of ammoOutfitIds(w.ammoType)) {
                    const ammoData = this.outfitCache.get(aid) ?? this.gameData.data.Outfit.getCached(aid);
                    const held = esRec[aid] ?? 0;
                    if (!ammoData || ammoData.max <= 0 || held < ammoData.max) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    private canEscortBuyOutfitQty(
        escort: EscortContract | undefined,
        outfit: OutfitData | undefined,
        qty: number,
    ): boolean {
        const ps = this.getPlayerState();
        if (!escort || !outfit || !ps || !this.planetData) return false;
        const esShip = this.shipCache.get(escort.shipId);
        if (!esShip) return false;
        const esRec = resolveEscortOutfitsRecord(escort, esShip);
        const held = esRec[outfit.id] ?? 0;
        if (outfit.max > 0 && held + qty > outfit.max) return false;
        let usedMass = 0;
        let usedGuns = 0;
        let usedTurrets = 0;
        for (const [oid, count] of Object.entries(esRec)) {
            const od = this.outfitCache.get(oid);
            if (!od || count <= 0) continue;
            usedMass += (od.physics.freeMass ?? 0) * count;
            if (((od.flags ?? 0) & 1) !== 0) usedGuns += count;
            if (((od.flags ?? 0) & 2) !== 0) usedTurrets += count;
        }
        const unitMass = outfit.physics.freeMass ?? 0;
        if (unitMass > 0 && unitMass * qty > Math.max(0, esShip.physics.freeMass - usedMass)) return false;
        const flags = outfit.flags ?? 0;
        if ((flags & 1) !== 0 && usedGuns + qty > esShip.maxGuns) return false;
        if ((flags & 2) !== 0 && usedTurrets + qty > esShip.maxTurrets) return false;
        const arena = isArenaMode(ps);
        const discount = qty === 1 && arena
            ? computeOutfitHangarDiscount(outfit, ps.planetHangar, this.planetData.id, { isAmmo: this.activeAmmoIds.has(outfit.id) })
            : undefined;
        const unitPrice = discount ? discount.discountedPrice : effectiveArenaOutfitPrice(outfit, arena);
        return ps.credits >= unitPrice * qty;
    }

    private updateButtons(): void {
        const ps = this.getPlayerState();
        const escorts = this.getEscorts();
        const planetId = this.planetData?.id;

        if (this.viewMode === 'roster') {
            const selEscort = this.getSelectedEscort();
            const atPort = Boolean(selEscort && (!selEscort.dockedAtPlanetId
                || (planetId && sameResourceId(selEscort.dockedAtPlanetId, planetId))));
            const canRefill = Boolean(atPort && this.escortNeedsAmmoRefill(selEscort));

            this.flagshipBtn.setText('Take Helm');
            this.outfitBtn.setText('Outfit');
            this.refillBtn.setText('Refill');
            this.buyShipBtn.setText('Buy Ship');
            this.sellShipBtn.setText(selEscort && !selEscort.owned ? 'Dismiss' : 'Sell Ship');
            this.doneBtn.setText('Done');

            this.flagshipBtn.state = (!this.busy && selEscort && atPort) ? 'normal' : 'grey';
            this.outfitBtn.state = (!this.busy && selEscort && atPort && this.canUseOutfitterHere()) ? 'normal' : 'grey';
            this.refillBtn.state = (!this.busy && canRefill) ? 'normal' : 'grey';
            this.buyShipBtn.state = (!this.busy && this.canUseShipyardHere() && escorts.length < MAXIMUM_ESCORTS) ? 'normal' : 'grey';
            this.sellShipBtn.state = (!this.busy && selEscort && atPort) ? 'normal' : 'grey';
            this.doneBtn.state = this.busy ? 'grey' : 'normal';
            return;
        }

        if (this.viewMode === 'buy_ship') {
            const ship = this.buyableShips[this.selectedBuyIndex];
            const discount = ship && ps && this.planetData && isArenaMode(ps)
                ? computeShipHangarDiscount(ship, ps.planetHangar, this.planetData.id, 0)
                : undefined;
            const price = ship ? Math.max(0, discount ? discount.discountedPrice : Math.floor(ship.cost)) : Infinity;
            const canBuy = Boolean(ship && ps && ps.credits >= price && escorts.length < MAXIMUM_ESCORTS);

            this.flagshipBtn.setText('Confirm Buy');
            this.outfitBtn.setText('—');
            this.refillBtn.setText('—');
            this.buyShipBtn.setText('Back');
            this.sellShipBtn.setText('—');
            this.doneBtn.setText('Done');

            this.flagshipBtn.state = (!this.busy && canBuy) ? 'normal' : 'grey';
            this.outfitBtn.state = 'grey';
            this.refillBtn.state = 'grey';
            this.buyShipBtn.state = this.busy ? 'grey' : 'normal';
            this.sellShipBtn.state = 'grey';
            this.doneBtn.state = this.busy ? 'grey' : 'normal';
            return;
        }

        // 'outfit' mode
        const escort = escorts.find(e => e.id === this.outfitTargetContractId);
        const outfit = this.buyableOutfits[this.selectedOutfitIndex];
        const esShip = escort ? this.shipCache.get(escort.shipId) : undefined;
        const esRec = escort ? resolveEscortOutfitsRecord(escort, esShip) : {};
        const held = outfit ? (esRec[outfit.id] ?? 0) : 0;
        const canBuy1 = this.canEscortBuyOutfitQty(escort, outfit, 1);
        const canBuy5 = this.canEscortBuyOutfitQty(escort, outfit, 5);
        const canSell = Boolean(outfit && held > 0 && ((outfit.flags ?? 0) & 0x0008) === 0);
        const canRefill = this.escortNeedsAmmoRefill(escort);

        this.flagshipBtn.setText('Buy 1');
        this.outfitBtn.setText('Buy 5');
        this.refillBtn.setText('Refill');
        this.buyShipBtn.setText('Back');
        this.sellShipBtn.setText('Sell 1');
        this.doneBtn.setText('Done');

        this.flagshipBtn.state = (!this.busy && canBuy1) ? 'normal' : 'grey';
        this.outfitBtn.state = (!this.busy && canBuy5) ? 'normal' : 'grey';
        this.refillBtn.state = (!this.busy && canRefill) ? 'normal' : 'grey';
        this.buyShipBtn.state = this.busy ? 'grey' : 'normal';
        this.sellShipBtn.state = (!this.busy && escort && canSell) ? 'normal' : 'grey';
        this.doneBtn.state = this.busy ? 'grey' : 'normal';
    }

    private async handleBtn1(): Promise<void> {
        if (this.busy) return;
        if (this.viewMode === 'roster') {
            await this.swapFlagship();
        } else if (this.viewMode === 'buy_ship') {
            await this.confirmBuyShip();
        } else {
            await this.buyEscortOutfit(1);
        }
    }

    private async handleBtn2(): Promise<void> {
        if (this.busy) return;
        if (this.viewMode === 'roster') {
            await this.enterOutfitMode();
        } else if (this.viewMode === 'outfit') {
            await this.buyEscortOutfit(5);
        }
    }

    private async handleBtn3(): Promise<void> {
        if (this.busy) return;
        if (this.viewMode === 'roster' || this.viewMode === 'outfit') {
            await this.refillSelectedEscortAmmo();
        }
    }

    private async handleBtn4(): Promise<void> {
        if (this.busy) return;
        if (this.viewMode === 'roster') {
            await this.enterBuyShipMode();
        } else {
            this.viewMode = 'roster';
            this.outfitTargetContractId = undefined;
            this.renderView();
        }
    }

    private async handleBtn5(): Promise<void> {
        if (this.busy) return;
        if (this.viewMode === 'roster') {
            await this.sellOrDismissSelectedEscort();
        } else if (this.viewMode === 'outfit') {
            await this.sellEscortOutfit(1);
        }
    }

    private handleBtn6(): void {
        if (this.busy) return;
        if (this.viewMode !== 'roster') {
            this.viewMode = 'roster';
            this.outfitTargetContractId = undefined;
            this.renderView();
            return;
        }
        this.done();
    }

    private async enterBuyShipMode(): Promise<void> {
        if (!this.canUseShipyardHere() || this.getEscorts().length >= MAXIMUM_ESCORTS) return;
        this.busy = true;
        this.updateButtons();
        try {
            await this.loadBuyableShips();
            this.viewMode = 'buy_ship';
            this.setStatus(
                this.buyableShips.length > 0
                    ? `Select a hull to purchase into your Fleet Hangar (${this.getEscorts().length}/${MAXIMUM_ESCORTS} escorts).`
                    : 'No fleet hulls available at this shipyard.',
            );
        } finally {
            this.busy = false;
            this.renderView();
        }
    }

    private async enterOutfitMode(): Promise<void> {
        const escort = this.getSelectedEscort();
        if (!escort || !this.canUseOutfitterHere()) return;
        this.busy = true;
        this.updateButtons();
        try {
            this.outfitTargetContractId = escort.id;
            await this.loadBuyableOutfits(escort);
            this.viewMode = 'outfit';
            const shipName = escort.shipName ?? this.shipCache.get(escort.shipId)?.name ?? escort.shipId;
            this.setStatus(`Outfitting ${shipName} — buy/sell weapons, upgrades, or ammo using normal outfitter rules.`);
        } finally {
            this.busy = false;
            this.renderView();
        }
    }

    private async confirmBuyShip(): Promise<void> {
        const ps = this.getPlayerState();
        const ship = this.buyableShips[this.selectedBuyIndex];
        if (!ps || !this.planetData || !ship) return;
        this.busy = true;
        this.updateButtons();
        try {
            const res = await combatShopTransaction(
                ps,
                this.planetData.id,
                'fleet_buy_ship',
                ship.id,
                this.input?.components.get(OutfitsStateComponent),
            );
            this.input?.components.set(PlayerStateComponent, ps);
            playSpaceportSound(this.gameData, 'nova:150');
            await this.preloadFleetCatalog();
            this.viewMode = 'roster';
            this.selectedRosterIndex = Math.max(1, (res.escorts?.length ?? this.getEscorts().length));
            this.setStatus(`Purchased ${ship.name} into your Fleet Hangar (0 cr/day upkeep).`, COLOR_GOLD);
            this.onFleetMutated?.();
        } catch (err) {
            this.setStatus(err instanceof Error ? err.message : 'Unable to purchase fleet ship.', COLOR_RED);
        } finally {
            this.busy = false;
            this.renderView();
        }
    }

    private async sellOrDismissSelectedEscort(): Promise<void> {
        const ps = this.getPlayerState();
        const escort = this.getSelectedEscort();
        if (!ps || !this.planetData || !escort) return;
        const shipName = escort.shipName ?? this.shipCache.get(escort.shipId)?.name ?? 'Escort';
        const wasOwned = Boolean(escort.owned);
        const beforeCredits = ps.credits;
        this.busy = true;
        this.updateButtons();
        try {
            await combatShopTransaction(
                ps,
                this.planetData.id,
                'fleet_sell_ship',
                escort.id,
                this.input?.components.get(OutfitsStateComponent),
            );
            this.input?.components.set(PlayerStateComponent, ps);
            playSpaceportSound(this.gameData, 'nova:151');
            this.selectedRosterIndex = Math.min(this.selectedRosterIndex, this.getEscorts().length);
            const gained = Math.max(0, ps.credits - beforeCredits);
            this.setStatus(
                wasOwned
                    ? `Sold ${shipName} for ${formatPrice(gained)}.`
                    : `Dismissed hired escort ${shipName}.`,
                COLOR_GOLD,
            );
            this.onFleetMutated?.();
        } catch (err) {
            this.setStatus(err instanceof Error ? err.message : 'Unable to remove escort.', COLOR_RED);
        } finally {
            this.busy = false;
            this.renderView();
        }
    }

    private async swapFlagship(): Promise<void> {
        const ps = this.getPlayerState();
        const escort = this.getSelectedEscort();
        if (!ps || !this.planetData || !escort) return;
        const shipName = escort.shipName ?? this.shipCache.get(escort.shipId)?.name ?? 'Escort';
        this.busy = true;
        this.updateButtons();
        try {
            const res = await combatShopTransaction(
                ps,
                this.planetData.id,
                'fleet_swap_flagship',
                escort.id,
                this.input?.components.get(OutfitsStateComponent),
            );
            this.input?.components.set(PlayerStateComponent, ps);
            playSpaceportSound(this.gameData, 'nova:150');
            if (this.onFlagshipSwapped) {
                await this.onFlagshipSwapped(res);
            }
            await this.preloadFleetCatalog();
            this.selectedRosterIndex = 0;
            this.setStatus(`Took command of ${shipName} as your new Flagship!`, COLOR_GOLD);
            this.onFleetMutated?.();
        } catch (err) {
            this.setStatus(err instanceof Error ? err.message : 'Unable to swap flagship.', COLOR_RED);
        } finally {
            this.busy = false;
            this.renderView();
        }
    }

    private async buyEscortOutfit(quantity: number): Promise<void> {
        const ps = this.getPlayerState();
        const escort = this.getEscorts().find(e => e.id === this.outfitTargetContractId);
        const outfit = this.buyableOutfits[this.selectedOutfitIndex];
        if (!ps || !this.planetData || !escort || !outfit) return;
        this.busy = true;
        this.updateButtons();
        try {
            await combatShopTransaction(
                ps,
                this.planetData.id,
                'fleet_buy_outfit',
                outfit.id,
                this.input?.components.get(OutfitsStateComponent),
                quantity,
                escort.id,
            );
            this.input?.components.set(PlayerStateComponent, ps);
            playSpaceportSound(this.gameData, 'nova:150');
            this.setStatus(`Installed ${quantity}× ${outfit.name} on escort.`, COLOR_GOLD);
            this.onFleetMutated?.();
        } catch (err) {
            this.setStatus(err instanceof Error ? err.message : 'Unable to install outfit on escort.', COLOR_RED);
        } finally {
            this.busy = false;
            this.renderView();
        }
    }

    private async sellEscortOutfit(quantity: number): Promise<void> {
        const ps = this.getPlayerState();
        const escort = this.getEscorts().find(e => e.id === this.outfitTargetContractId);
        const outfit = this.buyableOutfits[this.selectedOutfitIndex];
        if (!ps || !this.planetData || !escort || !outfit) return;
        this.busy = true;
        this.updateButtons();
        try {
            await combatShopTransaction(
                ps,
                this.planetData.id,
                'fleet_sell_outfit',
                outfit.id,
                this.input?.components.get(OutfitsStateComponent),
                quantity,
                escort.id,
            );
            this.input?.components.set(PlayerStateComponent, ps);
            playSpaceportSound(this.gameData, 'nova:151');
            this.setStatus(`Removed ${quantity}× ${outfit.name} from escort.`, COLOR_GOLD);
            this.onFleetMutated?.();
        } catch (err) {
            this.setStatus(err instanceof Error ? err.message : 'Unable to sell escort outfit.', COLOR_RED);
        } finally {
            this.busy = false;
            this.renderView();
        }
    }

    private async refillSelectedEscortAmmo(): Promise<void> {
        const ps = this.getPlayerState();
        const escort = this.viewMode === 'outfit'
            ? this.getEscorts().find(e => e.id === this.outfitTargetContractId)
            : this.getSelectedEscort();
        if (!ps || !this.planetData || !escort) return;
        const beforeCredits = ps.credits;
        this.busy = true;
        this.updateButtons();
        try {
            await combatShopTransaction(
                ps,
                this.planetData.id,
                'fleet_refill_ammo',
                escort.id,
                this.input?.components.get(OutfitsStateComponent),
            );
            this.input?.components.set(PlayerStateComponent, ps);
            playSpaceportSound(this.gameData, 'nova:150');
            const spent = Math.max(0, beforeCredits - ps.credits);
            this.setStatus(`Refilled escort ordnance for ${formatPrice(spent)}.`, COLOR_GOLD);
            this.onFleetMutated?.();
        } catch (err) {
            this.setStatus(err instanceof Error ? err.message : 'No refillable ammo needed or available.', COLOR_RED);
        } finally {
            this.busy = false;
            this.renderView();
        }
    }

    private clearContainer(c: PIXI.Container): void {
        for (const child of c.removeChildren()) {
            child.destroy({ children: true });
        }
    }

    private renderView(resetDefaultStatus = true): void {
        const ps = this.getPlayerState();
        const planetName = this.planetData?.name ?? 'Spaceport';
        const escorts = this.getEscorts();
        const totalShips = 1 + escorts.length;
        const creditsStr = formatPrice(ps?.credits ?? 0);
        const cap = Math.max(0, Math.floor(ps?.cargoCapacity ?? 0));

        this.titleText.text = this.viewMode === 'buy_ship'
            ? `${planetName} — Acquire Fleet Ship`
            : this.viewMode === 'outfit'
                ? `${planetName} — Escort Outfitter`
                : `${planetName} — Fleet Command`;
        this.headerText.text = `Credits: ${creditsStr}  •  Fleet: ${totalShips} / ${MAX_ROSTER_SLOTS} Ships  •  Cargo Cap: ${cap}t`;

        this.clearContainer(this.leftPane);
        this.clearContainer(this.rightPane);

        this.renderSeq++;
        const seq = this.renderSeq;

        if (this.viewMode === 'roster') {
            this.renderRosterView(seq, resetDefaultStatus);
        } else if (this.viewMode === 'buy_ship') {
            this.renderBuyShipView(seq);
        } else {
            this.renderOutfitView(seq);
        }

        if (this.statusMessage) {
            this.statusText.style.fill = this.statusColor;
            this.statusText.text = this.statusMessage;
        }
        this.updateButtons();
    }

    private attachPictThumbnail(
        parent: PIXI.Container,
        pictId: string | undefined,
        cx: number,
        cy: number,
        maxW: number,
        maxH: number,
        seq: number,
    ): void {
        if (!pictId) return;
        void this.gameData.textureFromPictAsync(pictId, 80).then(tex => {
            if (seq !== this.renderSeq || parent.destroyed || !tex || tex === PIXI.Texture.EMPTY) return;
            const sprite = new PIXI.Sprite(tex);
            sprite.anchor.set(0.5);
            const scale = Math.min(maxW / Math.max(1, tex.width), maxH / Math.max(1, tex.height));
            sprite.scale.set(scale);
            sprite.position.set(cx, cy);
            parent.addChild(sprite);
        }).catch(() => {});
    }

    private renderRosterView(seq: number, resetDefaultStatus: boolean): void {
        const ps = this.getPlayerState();
        const escorts = this.getEscorts();
        const planetId = this.planetData?.id;
        const planetName = this.planetData?.name ?? 'Spaceport';
        const canRepairHere = Boolean(this.planetData && isInhabitedStellar(this.planetData));
        const nowMs = Date.now();

        // Left frame
        const leftBg = new PIXI.Graphics()
            .rect(0, 0, 254, 338)
            .fill(0x040406)
            .stroke({ color: COLOR_BORDER, width: 1 });
        this.leftPane.addChild(leftBg);

        addMaskedText(this.leftPane, 8, 6, 238, 14, {
            ...CLASSIC_MAC_FONT,
            fontSize: 9,
            fontWeight: 'bold',
            fill: COLOR_DIM,
        }, `ACTIVE FLEET ROSTER (${1 + escorts.length} / ${MAX_ROSTER_SLOTS})`);

        // Flagship stats
        const flagShipData = this.input?.components.get(ShipDataComponent)
            ?? (ps ? this.shipCache.get(ps.shipId) : undefined);
        const flagShield = this.input?.components.get(ShieldComponent);
        const flagArmor = this.input?.components.get(ArmorComponent);
        const flagShieldPct = flagShield && flagShield.max > 0
            ? Math.min(100, Math.max(0, Math.round((flagShield.current / flagShield.max) * 100)))
            : 100;
        const flagArmorPct = flagArmor && flagArmor.max > 0
            ? Math.min(100, Math.max(0, Math.round((flagArmor.current / flagArmor.max) * 100)))
            : 100;
        const flagRepairing = canRepairHere && (flagShieldPct < 100 || flagArmorPct < 100);

        for (let slot = 0; slot < MAX_ROSTER_SLOTS; slot++) {
            const rowY = 22 + slot * 62;
            const row = new PIXI.Container();
            row.position.set(6, rowY);
            const isSelected = slot === this.selectedRosterIndex;

            if (slot === 0) {
                const bg = new PIXI.Graphics()
                    .rect(0, 0, 242, 56)
                    .fill(isSelected ? 0x17171d : 0x0b0c10)
                    .stroke({ color: isSelected ? COLOR_GOLD : 0x3f4652, width: isSelected ? 1.5 : 1 });
                bg.rect(6, 7, 42, 42).fill(0x000000).stroke({ color: isSelected ? 0x6c6642 : 0x3a404a, width: 1 });
                drawBar(bg, 56, 36, 84, 5, flagShieldPct / 100, COLOR_SHIELD);
                drawBar(bg, 148, 36, 84, 5, flagArmorPct / 100, flagArmorPct < 50 ? COLOR_RED : COLOR_ARMOR);
                row.addChild(bg);
                this.attachPictThumbnail(row, flagShipData?.pict, 27, 28, 38, 38, seq);

                addMaskedText(row, 56, 5, 118, 15, {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 10.5,
                    fontWeight: 'bold',
                    fill: isSelected ? COLOR_GOLD : COLOR_TEXT,
                }, flagShipData?.name || ps?.shipName || 'Flagship');
                addMaskedText(row, 174, 6, 62, 14, {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 8.5,
                    fontWeight: 'bold',
                    fill: COLOR_GOLD,
                    align: 'right',
                }, '[FLAGSHIP]');
                addMaskedText(row, 56, 20, 180, 14, {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 8.5,
                    fill: flagRepairing ? COLOR_GOLD : COLOR_MUTED,
                }, flagRepairing ? `Repairing at ${planetName} (+25%/s)` : `Docked at ${planetName} • Ready`);
                addMaskedText(row, 56, 43, 180, 12, {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 8,
                    fill: COLOR_DIM,
                }, `SHD ${flagShieldPct}%         ARM ${flagArmorPct}%`);

                row.eventMode = 'static';
                row.cursor = 'pointer';
                row.hitArea = new PIXI.Rectangle(0, 0, 242, 56);
                row.on('pointerdown', () => {
                    this.selectedRosterIndex = 0;
                    this.renderView();
                });
            } else if (slot - 1 < escorts.length) {
                const escort = escorts[slot - 1]!;
                const esShip = this.shipCache.get(escort.shipId);
                const metrics = computeEscortDisplayMetrics(
                    escort,
                    esShip,
                    this.outfitCache,
                    planetId,
                    planetName,
                    this.planetNameCache,
                    canRepairHere,
                    nowMs,
                );
                const bg = new PIXI.Graphics()
                    .rect(0, 0, 242, 56)
                    .fill(isSelected ? 0x17171d : 0x0b0c10)
                    .stroke({ color: isSelected ? COLOR_GOLD : 0x3f4652, width: isSelected ? 1.5 : 1 });
                bg.rect(6, 7, 42, 42).fill(0x000000).stroke({ color: isSelected ? 0x6c6642 : 0x3a404a, width: 1 });
                drawBar(bg, 56, 36, 84, 5, metrics.shieldPct / 100, COLOR_SHIELD);
                drawBar(bg, 148, 36, 84, 5, metrics.armorPct / 100, metrics.armorPct < 50 ? COLOR_RED : COLOR_ARMOR);
                row.addChild(bg);
                this.attachPictThumbnail(row, esShip?.pict, 27, 28, 38, 38, seq);

                addMaskedText(row, 56, 5, 126, 15, {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 10.5,
                    fontWeight: 'bold',
                    fill: isSelected ? COLOR_GOLD : COLOR_TEXT,
                }, escort.shipName ?? esShip?.name ?? escort.shipId);
                addMaskedText(row, 182, 6, 54, 14, {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 8.5,
                    fill: escort.owned ? 0xd4d4d8 : COLOR_DIM,
                    align: 'right',
                }, escort.owned ? '[OWNED]' : '[HIRED]');
                addMaskedText(row, 56, 20, 180, 14, {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 8.5,
                    fill: !metrics.atCurrentPort ? COLOR_RED : metrics.repairing ? COLOR_GOLD : COLOR_MUTED,
                }, metrics.locationLabel);
                addMaskedText(row, 56, 43, 180, 12, {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 8,
                    fill: COLOR_DIM,
                }, `SHD ${metrics.shieldPct}%         ARM ${metrics.armorPct}%`);

                row.eventMode = 'static';
                row.cursor = 'pointer';
                row.hitArea = new PIXI.Rectangle(0, 0, 242, 56);
                row.on('pointerdown', () => {
                    this.selectedRosterIndex = slot;
                    this.renderView();
                });
            } else {
                const bg = new PIXI.Graphics()
                    .rect(0, 0, 242, 54)
                    .fill(0x060608)
                    .stroke({ color: 0x2c3038, width: 1 });
                row.addChild(bg);
                addMaskedText(row, 8, 20, 226, 16, {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 9.5,
                    fill: 0x6b7280,
                    align: 'center',
                }, this.canUseShipyardHere() ? 'Empty Escort Slot — Click Buy Ship' : 'Empty Escort Slot');
                if (this.canUseShipyardHere()) {
                    row.eventMode = 'static';
                    row.cursor = 'pointer';
                    row.hitArea = new PIXI.Rectangle(0, 0, 242, 54);
                    row.on('pointerdown', () => void this.enterBuyShipMode());
                }
            }
            this.leftPane.addChild(row);
        }

        // Right Inspector Pane
        const rightBg = new PIXI.Graphics()
            .rect(0, 0, 316, 338)
            .fill(0x050507)
            .stroke({ color: COLOR_BORDER, width: 1 });
        rightBg.rect(10, 12, 96, 88).fill(0x000000).stroke({ color: COLOR_BORDER, width: 1 });
        rightBg.moveTo(10, 112).lineTo(306, 112).stroke({ color: COLOR_BORDER_DIM, width: 1 });
        rightBg.moveTo(10, 174).lineTo(306, 174).stroke({ color: COLOR_BORDER_DIM, width: 1 });
        this.rightPane.addChild(rightBg);

        const selEscort = this.getSelectedEscort();
        let shipData: ShipData | undefined;
        let titleName: string;
        let roleLine: string;
        let locLine: string;
        let outfitsRec: Record<string, number> = {};
        let shieldPct = 100;
        let armorPct = 100;
        let repairing = false;
        let resaleLine = '';

        if (!selEscort) {
            shipData = flagShipData;
            titleName = shipData?.name || ps?.shipName || 'Flagship';
            roleLine = 'Active Flagship  •  Command Vessel';
            locLine = `Location: Docked at ${planetName}`;
            shieldPct = flagShieldPct;
            armorPct = flagArmorPct;
            repairing = flagRepairing;
            const flagMap = this.input?.components.get(OutfitsStateComponent);
            if (flagMap) {
                for (const [oid, val] of flagMap) {
                    if (val.count > 0) outfitsRec[oid] = val.count;
                }
            }
            resaleLine = shipData ? `Hull Class: ${shipData.name}` : '';
            if (resetDefaultStatus && !this.statusMessage) {
                this.setStatus('Select an escort to outfit, refill ammo, sell, or swap flagships — or click Buy Ship.', COLOR_GOLD);
            }
        } else {
            shipData = this.shipCache.get(selEscort.shipId);
            const metrics = computeEscortDisplayMetrics(
                selEscort,
                shipData,
                this.outfitCache,
                planetId,
                planetName,
                this.planetNameCache,
                canRepairHere,
                nowMs,
            );
            titleName = selEscort.shipName ?? shipData?.name ?? selEscort.shipId;
            roleLine = selEscort.owned
                ? 'Owned Escort  •  0 cr/day'
                : `Hired Escort  •  ${formatPrice(selEscort.dailyPay)}/day`;
            locLine = `Location: ${metrics.atCurrentPort ? `Docked at ${planetName}` : metrics.locationLabel}`;
            shieldPct = metrics.shieldPct;
            armorPct = metrics.armorPct;
            repairing = metrics.repairing;
            outfitsRec = resolveEscortOutfitsRecord(selEscort, shipData);
            if (selEscort.owned && shipData) {
                resaleLine = `Resale Value: ${formatPrice(Math.floor(shipData.cost * 0.8))} (80%)`;
            } else {
                resaleLine = 'Mercenary contract (0 cr dismissal refund)';
            }
            if (resetDefaultStatus && !this.statusMessage) {
                this.setStatus(
                    metrics.atCurrentPort
                        ? `Selected ${titleName} — Docked at ${planetName}. Ready to outfit, refill ammo, or take helm.`
                        : `Selected ${titleName} — Docked elsewhere. Fly to its port to outfit or swap flagship.`,
                    metrics.atCurrentPort ? COLOR_GOLD : COLOR_RED,
                );
            }
        }

        this.attachPictThumbnail(this.rightPane, shipData?.pict, 58, 56, 88, 80, seq);

        let usedMass = 0;
        let usedGuns = 0;
        let usedTurrets = 0;
        for (const [oid, count] of Object.entries(outfitsRec)) {
            if (count <= 0) continue;
            const od = this.outfitCache.get(oid);
            if (!od) continue;
            usedMass += (od.physics.freeMass ?? 0) * count;
            if (((od.flags ?? 0) & 1) !== 0) usedGuns += count;
            if (((od.flags ?? 0) & 2) !== 0) usedTurrets += count;
        }
        const totalMass = shipData?.physics.freeMass ?? 0;
        const freeMass = Math.max(0, totalMass - usedMass);
        const cargoCap = shipData?.cargoCapacity ?? shipData?.physics.freeCargo ?? 0;

        addMaskedText(this.rightPane, 114, 14, 194, 18, {
            ...CLASSIC_MAC_FONT, fontSize: 12, fontWeight: 'bold', fill: COLOR_TEXT,
        }, titleName);
        addMaskedText(this.rightPane, 114, 32, 194, 15, {
            ...CLASSIC_MAC_FONT, fontSize: 9.5, fill: COLOR_GOLD,
        }, roleLine);
        addMaskedText(this.rightPane, 114, 48, 194, 15, {
            ...CLASSIC_MAC_FONT, fontSize: 9.5, fill: 0xd4d4d8,
        }, locLine);
        addMaskedText(this.rightPane, 114, 63, 194, 15, {
            ...CLASSIC_MAC_FONT, fontSize: 9.5, fill: COLOR_MUTED,
        }, `Free Mass: ${freeMass}t / ${totalMass}t  •  Cargo: ${cargoCap}t`);
        addMaskedText(this.rightPane, 114, 78, 194, 15, {
            ...CLASSIC_MAC_FONT, fontSize: 9.5, fill: COLOR_MUTED,
        }, `Mounts: ${usedGuns}/${shipData?.maxGuns ?? 0} Guns  •  ${usedTurrets}/${shipData?.maxTurrets ?? 0} Turrets`);
        addMaskedText(this.rightPane, 114, 93, 194, 14, {
            ...CLASSIC_MAC_FONT, fontSize: 9, fill: COLOR_DIM,
        }, resaleLine);

        // Telemetry bars
        addMaskedText(this.rightPane, 10, 118, 296, 14, {
            ...CLASSIC_MAC_FONT, fontSize: 9, fontWeight: 'bold', fill: COLOR_DIM,
        }, repairing ? 'HULL & SHIELD TELEMETRY  (DRYDOCK +25%/s)' : 'HULL & SHIELD TELEMETRY');

        const bars = new PIXI.Graphics();
        drawBar(bars, 62, 134, 198, 10, shieldPct / 100, COLOR_SHIELD);
        drawBar(bars, 62, 152, 198, 10, armorPct / 100, armorPct < 50 ? COLOR_RED : COLOR_ARMOR);
        this.rightPane.addChild(bars);

        addMaskedText(this.rightPane, 10, 133, 50, 14, { ...CLASSIC_MAC_FONT, fontSize: 9.5, fill: 0xd4d4d8 }, 'Shields');
        addMaskedText(this.rightPane, 264, 133, 42, 14, { ...CLASSIC_MAC_FONT, fontSize: 9.5, fill: COLOR_TEXT, align: 'right' }, `${shieldPct}%`);
        addMaskedText(this.rightPane, 10, 151, 50, 14, { ...CLASSIC_MAC_FONT, fontSize: 9.5, fill: 0xd4d4d8 }, 'Armor');
        addMaskedText(this.rightPane, 264, 151, 42, 14, { ...CLASSIC_MAC_FONT, fontSize: 9.5, fill: COLOR_TEXT, align: 'right' }, `${armorPct}%`);

        // Outfits & Ammo list
        addMaskedText(this.rightPane, 10, 180, 296, 14, {
            ...CLASSIC_MAC_FONT, fontSize: 9, fontWeight: 'bold', fill: COLOR_DIM,
        }, 'MOUNTED WEAPONS, SYSTEMS & AMMO');

        const outfitEntries = Object.entries(outfitsRec).filter(([, c]) => c > 0);
        if (outfitEntries.length === 0) {
            addMaskedText(this.rightPane, 10, 200, 296, 20, {
                ...CLASSIC_MAC_FONT, fontSize: 9.5, fill: COLOR_DIM,
            }, 'No weapons or systems mounted.');
        } else {
            const visible = outfitEntries.slice(0, 7);
            for (let i = 0; i < visible.length; i++) {
                const [oid, count] = visible[i]!;
                const od = this.outfitCache.get(oid);
                const isAmmo = this.activeAmmoIds.has(oid);
                const maxStr = isAmmo && od && od.max > 0 ? `${count} / ${od.max}` : `x${count}`;
                const rowColor = isAmmo && od && od.max > 0 && count < od.max ? COLOR_GOLD : COLOR_TEXT;
                const y = 197 + i * 16;
                addMaskedText(this.rightPane, 10, y, 230, 15, {
                    ...CLASSIC_MAC_FONT, fontSize: 9.5, fill: rowColor,
                }, `•  ${od?.name ?? oid}`);
                addMaskedText(this.rightPane, 242, y, 64, 15, {
                    ...CLASSIC_MAC_FONT, fontSize: 9.5, fill: rowColor === COLOR_GOLD ? COLOR_GOLD : COLOR_MUTED, align: 'right',
                }, maxStr);
            }
            if (outfitEntries.length > 7) {
                addMaskedText(this.rightPane, 10, 310, 296, 14, {
                    ...CLASSIC_MAC_FONT, fontSize: 8.5, fill: COLOR_DIM,
                }, `+ ${outfitEntries.length - 7} more installed items (click Outfit to view all)`);
            }
        }
        addMaskedText(this.rightPane, 10, 321, 296, 14, {
            ...CLASSIC_MAC_FONT, fontSize: 8.8, fill: COLOR_DIM,
        }, selEscort
            ? 'Take Helm swaps you into this ship; Outfit & Refill customize it.'
            : 'Use Shipyard / Outfitter for Flagship, or select an escort.');
    }

    private renderBuyShipView(seq: number): void {
        const ps = this.getPlayerState();
        const leftBg = new PIXI.Graphics()
            .rect(0, 0, 254, 338)
            .fill(0x040406)
            .stroke({ color: COLOR_BORDER, width: 1 });
        this.leftPane.addChild(leftBg);

        addMaskedText(this.leftPane, 8, 6, 238, 14, {
            ...CLASSIC_MAC_FONT, fontSize: 9, fontWeight: 'bold', fill: COLOR_DIM,
        }, `SHIPYARD FLEET HULLS (${this.buyableShips.length} AVAILABLE)`);

        const slice = this.buyableShips.slice(this.buyScrollOffset, this.buyScrollOffset + LIST_PAGE_SIZE);
        const listRowW = this.buyableShips.length > LIST_PAGE_SIZE ? 236 : 242;
        for (let i = 0; i < slice.length; i++) {
            const idx = this.buyScrollOffset + i;
            const ship = slice[i]!;
            const isSel = idx === this.selectedBuyIndex;
            const discount = ps && this.planetData && isArenaMode(ps)
                ? computeShipHangarDiscount(ship, ps.planetHangar, this.planetData.id, 0)
                : undefined;
            const price = Math.max(0, discount ? discount.discountedPrice : Math.floor(ship.cost));
            const affordable = (ps?.credits ?? 0) >= price;
            const row = new PIXI.Container();
            row.position.set(6, 24 + i * 44);
            const bg = new PIXI.Graphics()
                .rect(0, 0, listRowW, 40)
                .fill(isSel ? 0x17171d : 0x0b0c10)
                .stroke({ color: isSel ? COLOR_GOLD : 0x3f4652, width: isSel ? 1.5 : 1 });
            row.addChild(bg);
            addMaskedText(row, 8, 5, listRowW - 100, 16, {
                ...CLASSIC_MAC_FONT, fontSize: 10, fontWeight: 'bold', fill: isSel ? COLOR_GOLD : COLOR_TEXT,
            }, ship.name);
            addMaskedText(row, listRowW - 92, 6, 86, 15, {
                ...CLASSIC_MAC_FONT, fontSize: 9, fill: affordable ? COLOR_GOLD : COLOR_RED, align: 'right',
            }, formatPrice(price));
            addMaskedText(row, 8, 22, listRowW - 16, 14, {
                ...CLASSIC_MAC_FONT, fontSize: 8.5, fill: COLOR_DIM,
            }, `SHD ${ship.physics.shield} • ARM ${ship.physics.armor} • Mass ${ship.physics.freeMass}t • Cargo ${ship.cargoCapacity ?? ship.physics.freeCargo ?? 0}t`);
            row.eventMode = 'static';
            row.cursor = 'pointer';
            row.hitArea = new PIXI.Rectangle(0, 0, listRowW, 40);
            row.on('pointerdown', () => {
                this.selectedBuyIndex = idx;
                this.renderView();
            });
            this.leftPane.addChild(row);
        }
        this.drawListScrollbar(this.buyableShips.length, this.buyScrollOffset);

        // Right details pane
        const rightBg = new PIXI.Graphics()
            .rect(0, 0, 316, 338)
            .fill(0x050507)
            .stroke({ color: COLOR_BORDER, width: 1 });
        this.rightPane.addChild(rightBg);
        const ship = this.buyableShips[this.selectedBuyIndex];
        if (!ship) {
            addMaskedText(this.rightPane, 16, 20, 284, 40, {
                ...CLASSIC_MAC_FONT, fontSize: 10, fill: COLOR_DIM,
            }, 'No ships available for fleet acquisition at this shipyard.');
            return;
        }
        rightBg.rect(10, 12, 110, 96).fill(0x000000).stroke({ color: COLOR_BORDER, width: 1 });
        this.attachPictThumbnail(this.rightPane, ship.pict, 65, 60, 102, 88, seq);

        const discount = ps && this.planetData && isArenaMode(ps)
            ? computeShipHangarDiscount(ship, ps.planetHangar, this.planetData.id, 0)
            : undefined;
        const price = Math.max(0, discount ? discount.discountedPrice : Math.floor(ship.cost));
        addMaskedText(this.rightPane, 128, 14, 180, 18, {
            ...CLASSIC_MAC_FONT, fontSize: 12, fontWeight: 'bold', fill: COLOR_TEXT,
        }, ship.name);
        addMaskedText(this.rightPane, 128, 34, 180, 16, {
            ...CLASSIC_MAC_FONT, fontSize: 10, fill: (ps?.credits ?? 0) >= price ? COLOR_GOLD : COLOR_RED,
        }, `Price: ${formatPrice(price)}${discount ? ` (-${discount.discountPercent}%)` : ''}`);
        addMaskedText(this.rightPane, 128, 52, 180, 56, {
            ...CLASSIC_MAC_FONT, fontSize: 9.5, fill: COLOR_MUTED, lineHeight: 15,
        }, [
            `Shields: ${ship.physics.shield}  •  Armor: ${ship.physics.armor}`,
            `Free Mass: ${ship.physics.freeMass}t  •  Cargo: ${ship.cargoCapacity ?? ship.physics.freeCargo ?? 0}t`,
            `Mounts: ${ship.maxGuns} Guns  •  ${ship.maxTurrets} Turrets`,
            'Owned Fleet Vessel (0 cr/day)',
        ].join('\n'));

        addMaskedText(this.rightPane, 12, 120, 292, 180, {
            ...CLASSIC_MAC_FONT, fontSize: 9.5, fill: 0xd4d4d8, lineHeight: 14,
        }, ship.desc || 'Acquires this ship directly into your owned Fleet Hangar without trading in your Flagship.');
        addMaskedText(this.rightPane, 12, 312, 292, 18, {
            ...CLASSIC_MAC_FONT, fontSize: 9, fill: COLOR_DIM,
        }, 'Click Confirm Buy to add to fleet, or Back to return to Roster.');
    }

    private renderOutfitView(seq: number): void {
        const ps = this.getPlayerState();
        const escort = this.getEscorts().find(e => e.id === this.outfitTargetContractId);
        const esShip = escort ? this.shipCache.get(escort.shipId) : undefined;
        const esRec = escort ? resolveEscortOutfitsRecord(escort, esShip) : {};
        const arena = isArenaMode(ps);

        const leftBg = new PIXI.Graphics()
            .rect(0, 0, 254, 338)
            .fill(0x040406)
            .stroke({ color: COLOR_BORDER, width: 1 });
        this.leftPane.addChild(leftBg);

        addMaskedText(this.leftPane, 8, 6, 238, 14, {
            ...CLASSIC_MAC_FONT, fontSize: 9, fontWeight: 'bold', fill: COLOR_DIM,
        }, `OUTFITS & AMMO (${this.buyableOutfits.length} ITEMS)`);

        const slice = this.buyableOutfits.slice(this.outfitScrollOffset, this.outfitScrollOffset + LIST_PAGE_SIZE);
        const listRowW = this.buyableOutfits.length > LIST_PAGE_SIZE ? 236 : 242;
        for (let i = 0; i < slice.length; i++) {
            const idx = this.outfitScrollOffset + i;
            const outfit = slice[i]!;
            const isSel = idx === this.selectedOutfitIndex;
            const held = esRec[outfit.id] ?? 0;
            const price = effectiveArenaOutfitPrice(outfit, arena);
            const row = new PIXI.Container();
            row.position.set(6, 24 + i * 44);
            const bg = new PIXI.Graphics()
                .rect(0, 0, listRowW, 40)
                .fill(isSel ? 0x17171d : 0x0b0c10)
                .stroke({ color: isSel ? COLOR_GOLD : 0x3f4652, width: isSel ? 1.5 : 1 });
            row.addChild(bg);
            addMaskedText(row, 8, 5, listRowW - 72, 16, {
                ...CLASSIC_MAC_FONT, fontSize: 9.5, fontWeight: 'bold', fill: isSel ? COLOR_GOLD : COLOR_TEXT,
            }, outfit.name);
            addMaskedText(row, listRowW - 62, 5, 56, 15, {
                ...CLASSIC_MAC_FONT, fontSize: 9, fill: held > 0 ? COLOR_GOLD : COLOR_DIM, align: 'right',
            }, held > 0 ? `x${held}` : '—');
            addMaskedText(row, 8, 22, listRowW - 16, 14, {
                ...CLASSIC_MAC_FONT, fontSize: 8.5, fill: COLOR_MUTED,
            }, `${formatPrice(price)}  •  Mass ${outfit.physics.freeMass ?? 0}t${outfit.max > 0 ? `  •  Max ${outfit.max}` : ''}`);
            row.eventMode = 'static';
            row.cursor = 'pointer';
            row.hitArea = new PIXI.Rectangle(0, 0, listRowW, 40);
            row.on('pointerdown', () => {
                this.selectedOutfitIndex = idx;
                this.renderView();
            });
            this.leftPane.addChild(row);
        }
        this.drawListScrollbar(this.buyableOutfits.length, this.outfitScrollOffset);

        // Right details pane
        const rightBg = new PIXI.Graphics()
            .rect(0, 0, 316, 338)
            .fill(0x050507)
            .stroke({ color: COLOR_BORDER, width: 1 });
        this.rightPane.addChild(rightBg);

        let usedMass = 0;
        let usedGuns = 0;
        let usedTurrets = 0;
        for (const [oid, count] of Object.entries(esRec)) {
            const od = this.outfitCache.get(oid);
            if (!od || count <= 0) continue;
            usedMass += (od.physics.freeMass ?? 0) * count;
            if (((od.flags ?? 0) & 1) !== 0) usedGuns += count;
            if (((od.flags ?? 0) & 2) !== 0) usedTurrets += count;
        }
        const totalMass = esShip?.physics.freeMass ?? 0;
        const freeMass = Math.max(0, totalMass - usedMass);

        addMaskedText(this.rightPane, 10, 8, 296, 16, {
            ...CLASSIC_MAC_FONT, fontSize: 9.5, fontWeight: 'bold', fill: COLOR_GOLD,
        }, `Escort: ${escort?.shipName ?? esShip?.name ?? 'Escort'}  •  Free Mass: ${freeMass}t / ${totalMass}t`);
        addMaskedText(this.rightPane, 10, 24, 296, 15, {
            ...CLASSIC_MAC_FONT, fontSize: 9, fill: COLOR_MUTED,
        }, `Mounts: ${usedGuns}/${esShip?.maxGuns ?? 0} Guns  •  ${usedTurrets}/${esShip?.maxTurrets ?? 0} Turrets`);

        const outfit = this.buyableOutfits[this.selectedOutfitIndex];
        if (!outfit) return;
        rightBg.rect(10, 44, 92, 82).fill(0x000000).stroke({ color: COLOR_BORDER, width: 1 });
        this.attachPictThumbnail(this.rightPane, outfit.pict, 56, 85, 84, 74, seq);

        const held = esRec[outfit.id] ?? 0;
        const discount = ps && this.planetData && arena
            ? computeOutfitHangarDiscount(outfit, ps.planetHangar, this.planetData.id, { isAmmo: this.activeAmmoIds.has(outfit.id) })
            : undefined;
        const buyPrice = discount ? discount.discountedPrice : effectiveArenaOutfitPrice(outfit, arena);
        const sellRefund = effectiveArenaOutfitSellRefund(outfit, arena);

        addMaskedText(this.rightPane, 110, 46, 198, 18, {
            ...CLASSIC_MAC_FONT, fontSize: 11, fontWeight: 'bold', fill: COLOR_TEXT,
        }, outfit.name);
        addMaskedText(this.rightPane, 110, 66, 198, 62, {
            ...CLASSIC_MAC_FONT, fontSize: 9.2, fill: COLOR_MUTED, lineHeight: 15,
        }, [
            `Buy: ${formatPrice(buyPrice)}${discount ? ` (-${discount.discountPercent}%)` : ''}`,
            `Sell Refund: ${formatPrice(sellRefund)}`,
            `Mass: ${outfit.physics.freeMass ?? 0}t  •  Owned: ${held}${outfit.max > 0 ? ` / ${outfit.max}` : ''}`,
        ].join('\n'));

        addMaskedText(this.rightPane, 12, 136, 292, 170, {
            ...CLASSIC_MAC_FONT, fontSize: 9.5, fill: 0xd4d4d8, lineHeight: 14,
        }, outfit.desc || 'Install or remove this item directly on your selected fleet escort.');
        addMaskedText(this.rightPane, 12, 314, 292, 16, {
            ...CLASSIC_MAC_FONT, fontSize: 8.8, fill: COLOR_DIM,
        }, 'Use Buy 1 / Buy 5 / Sell 1 / Refill, or Back to return to Roster.');
    }

    private drawListScrollbar(totalItems: number, scrollOffset: number): void {
        if (totalItems <= LIST_PAGE_SIZE) return;
        const trackX = 246;
        const trackY = 24;
        const trackW = 4;
        const trackH = LIST_PAGE_SIZE * 44 - 4;
        const maxScroll = Math.max(1, totalItems - LIST_PAGE_SIZE);
        const thumbH = Math.max(22, Math.round(trackH * (LIST_PAGE_SIZE / totalItems)));
        const thumbY = trackY + Math.round((trackH - thumbH) * (scrollOffset / maxScroll));
        const sb = new PIXI.Graphics();
        sb.rect(trackX, trackY, trackW, trackH).fill(0x14171c).stroke({ color: 0x2c323b, width: 1 });
        sb.rect(trackX + 1, thumbY, trackW - 2, thumbH).fill(0x7c8490);
        this.leftPane.addChild(sb);
    }

    override destroy(): void {
        this.stopRepairTicker();
        super.destroy();
    }
}

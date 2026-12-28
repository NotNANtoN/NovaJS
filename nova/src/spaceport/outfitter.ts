import { OutfitData } from 'novadatainterface/OutfitData';
import { ShipData } from 'novadatainterface/ShipData';
import { ammoOutfitIds } from 'novadatainterface/WeaponData';
import { Entity } from 'nova_ecs/entity';
import * as PIXI from 'pixi.js';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { formatCredits } from '../display/status_bar_content';
import { CombatShopResult, isCombatAmmoId, MAX_SHOP_BATCH_QUANTITY } from '../nova_plugin/combat_resources';
import {
    computeOutfitHangarDiscount,
    effectiveArenaOutfitPrice,
    effectiveArenaOutfitSellRefund,
    getHangarDiscountHintForOutfit,
    isCloakOutfitData,
    removePlanetHangarTons,
} from '../nova_plugin/conquest_cargo';
import { isArenaMode } from '../nova_plugin/conquest_config';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { loadFleetCargoCapacity } from '../nova_plugin/escort_terms';
import { OutfitsState } from '../nova_plugin/outfit_plugin';
import {
    getVellosOutfitPurchaseRejection,
    hasCreateDartCapability,
    VELLOS_CREATE_DART_ID,
    VELLOS_CREATE_DART_INITIAL_CHARGES,
    VELLOS_DART_AMMO_OUTFIT_ID,
} from '../nova_plugin/vellos_disciplines';
import { setCargoCapacity } from '../nova_plugin/player_state';
import {
    classifyOutfitCategory,
    classifyUpgradeSubcategory,
    classifyWeaponSubcategory,
    isPurchaseAvailable,
    OutfitCategory,
    OutfitterShopSection,
    UpgradeSubcategory,
    WeaponSubcategory,
} from './availability';
import { Button } from './button';
import { ItemGrid, ItemTile } from './item_grid';
import { ShopMenuBase } from './shop_menu_base';
import { runShopSetExpression } from './shop_ncb';

const descWidth = 190;
export const FONT = {
    normal: {
        fontFamily: 'Geneva', fontSize: 10, fill: 0xffffff,
        align: 'left', wordWrap: true, wordWrapWidth: descWidth,
    } as const,
    grey: {
        fontFamily: 'Geneva', fontSize: 10, fill: 0x262626,
        align: 'left', wordWrap: true, wordWrapWidth: descWidth,
    } as const,
    count: {
        fontFamily: 'Geneva', fontSize: 10, fill: 0xffffff,
        align: 'right', wordWrap: false, wordWrapWidth: descWidth,
    } as const,
    feedback: {
        fontFamily: 'Geneva', fontSize: 11, fill: 0xffb366,
        align: 'left', wordWrap: true, wordWrapWidth: 380,
    } as const,
};

const OUTFIT_FLAG_FIXED_GUN = 0x0001;
const OUTFIT_FLAG_TURRET = 0x0002;
const OUTFIT_FLAG_CANT_SELL = 0x0008;
const OUTFIT_FLAG_REMOVE_AFTER_BUY = 0x0010;

type BuyRejection = { readonly feedback: string; readonly warn?: string };

interface FilterTabSpec {
    readonly key: string;
    readonly label: string;
    readonly width: number;
    readonly x: number;
}

export const FULL_FILTER_TABS: readonly FilterTabSpec[] = [
    { key: 'all', label: 'All', width: 36, x: -373 },
    { key: 'weapons', label: 'Weapons', width: 64, x: -305 },
    { key: 'defenses', label: 'Defenses', width: 68, x: -209 },
    { key: 'upgrades', label: 'Upgrades', width: 68, x: -109 },
];

export const WEAPON_FILTER_TABS: readonly FilterTabSpec[] = [
    { key: 'all', label: 'All', width: 28, x: -373 },
    { key: 'blasters', label: 'Blasters', width: 56, x: -313 },
    { key: 'missiles', label: 'Missiles', width: 54, x: -225 },
    { key: 'turrets', label: 'Turrets', width: 50, x: -139 },
    { key: 'bays', label: 'Bays', width: 38, x: -57 },
    { key: 'mining', label: 'Mining', width: 48, x: 13 },
];

export const UPGRADE_FILTER_TABS: readonly FilterTabSpec[] = [
    { key: 'all', label: 'All', width: 28, x: -373 },
    { key: 'defenses', label: 'Defenses', width: 62, x: -313 },
    { key: 'systems', label: 'Systems', width: 58, x: -219 },
    { key: 'mining', label: 'Mining', width: 50, x: -129 },
    { key: 'licenses', label: 'Licenses', width: 60, x: -47 },
];

export const OUTFITTER_ACTION_BUTTONS = {
    buy: { label: 'Buy', width: 50, x: -156, y: 126 },
    sell: { label: 'Sell', width: 50, x: -72, y: 126 },
    refill: { label: 'Refill Ammo', width: 80, x: 12, y: 126 },
    done: { label: 'Done', width: 50, x: 126, y: 126 },
} as const;

function clickBatchQuantity(event?: { shiftKey?: boolean; altKey?: boolean }): number {
    if (event?.shiftKey && event?.altKey) return 50;
    if (event?.altKey) return 25;
    if (event?.shiftKey) return 5;
    return 1;
}

export class Outfitter extends ShopMenuBase<OutfitsState, OutfitData> {
    onUpdateOutfits?: (outfits: OutfitsState) => void;

    private outfits = new Map<string, number>();
    private shipData?: ShipData;
    private ncbEntity?: Entity;
    private shopSection: OutfitterShopSection = 'full';
    private selectedCategory: OutfitCategory = 'all';
    private selectedWeaponSubcategory: WeaponSubcategory = 'all';
    private selectedUpgradeSubcategory: UpgradeSubcategory = 'all';
    private readonly outfitDataMap = new Map<string, OutfitData>();
    private readonly refillButton: Button;
    private readonly sectionTabButtons: Record<OutfitterShopSection, ReadonlyArray<{ key: string; button: Button }>>;

    private readonly text = {
        description: new PIXI.Text({ text: '', style: FONT.normal }),
        itemPrice: new PIXI.Text({ text: 'Item Price:', style: FONT.normal }),
        price: new PIXI.Text({ text: '', style: FONT.normal }),
        youHave: new PIXI.Text({ text: 'Credits:', style: FONT.normal }),
        count: new PIXI.Text({ text: '0 cr', style: FONT.normal }),
        itemMass: new PIXI.Text({ text: 'Item Mass:', style: FONT.normal }),
        mass: new PIXI.Text({ text: '3', style: FONT.normal }),
        availableMass: new PIXI.Text({ text: 'Available:', style: FONT.normal }),
        freeMass: new PIXI.Text({ text: '', style: FONT.normal }),
        feedback: new PIXI.Text({ text: '', style: FONT.feedback }),
    };

    constructor(gameData: GameData, controlEvents: Observable<ControlEvent>) {
        super(gameData, controlEvents);
        const buildTabGroup = (
            specs: readonly FilterTabSpec[],
            onSelect: (key: string) => void,
        ) => specs.map(spec => {
            const button = new Button(gameData, spec.label, spec.width, { x: spec.x, y: -179 });
            button.click.subscribe(() => onSelect(spec.key));
            return { key: spec.key, button };
        });

        this.sectionTabButtons = {
            full: buildTabGroup(FULL_FILTER_TABS, key => this.setCategory(key as OutfitCategory)),
            weapons: buildTabGroup(WEAPON_FILTER_TABS, key => this.setWeaponSubcategory(key as WeaponSubcategory)),
            upgrades: buildTabGroup(UPGRADE_FILTER_TABS, key => this.setUpgradeSubcategory(key as UpgradeSubcategory)),
        };

        const buttons: Record<string, Button> = {
            buy: new Button(gameData, OUTFITTER_ACTION_BUTTONS.buy.label, OUTFITTER_ACTION_BUTTONS.buy.width, {
                x: OUTFITTER_ACTION_BUTTONS.buy.x, y: OUTFITTER_ACTION_BUTTONS.buy.y,
            }),
            sell: new Button(gameData, OUTFITTER_ACTION_BUTTONS.sell.label, OUTFITTER_ACTION_BUTTONS.sell.width, {
                x: OUTFITTER_ACTION_BUTTONS.sell.x, y: OUTFITTER_ACTION_BUTTONS.sell.y,
            }),
            refill: new Button(gameData, OUTFITTER_ACTION_BUTTONS.refill.label, OUTFITTER_ACTION_BUTTONS.refill.width, {
                x: OUTFITTER_ACTION_BUTTONS.refill.x, y: OUTFITTER_ACTION_BUTTONS.refill.y,
            }),
            done: new Button(gameData, OUTFITTER_ACTION_BUTTONS.done.label, OUTFITTER_ACTION_BUTTONS.done.width, {
                x: OUTFITTER_ACTION_BUTTONS.done.x, y: OUTFITTER_ACTION_BUTTONS.done.y,
            }),
        };
        this.refillButton = buttons.refill;

        for (const section of ['full', 'weapons', 'upgrades'] as const) {
            for (const tab of this.sectionTabButtons[section]) {
                buttons[`tab_${section}_${tab.key}`] = tab.button;
            }
        }

        buttons.buy.click.subscribe((event?: { shiftKey?: boolean; altKey?: boolean }) =>
            void this.buyOutfit(clickBatchQuantity(event)));
        buttons.sell.click.subscribe((event?: { shiftKey?: boolean; altKey?: boolean }) =>
            void this.sellOutfit(clickBatchQuantity(event)));
        buttons.refill.click.subscribe(() => void this.refillAmmo());
        buttons.done.click.subscribe(() => this.done());
        this.addButtons(buttons);
        this.syncSectionTabsVisibility();

        this.placeTexts([
            [this.text.description, -27, -150],
            [this.text.itemPrice, 234, 58],
            [this.text.price, 300, 58],
            [this.text.youHave, 234, 70],
            [this.text.count, 300, 70],
            [this.text.itemMass, 234, 94],
            [this.text.mass, 300, 94],
            [this.text.availableMass, 234, 106],
            [this.text.freeMass, 300, 106],
            [this.text.feedback, -156, 154],
        ]);
    }

    private syncSectionTabsVisibility(): void {
        const activeKey = this.shopSection === 'weapons'
            ? this.selectedWeaponSubcategory
            : this.shopSection === 'upgrades'
                ? this.selectedUpgradeSubcategory
                : this.selectedCategory;
        for (const section of ['full', 'weapons', 'upgrades'] as const) {
            const visible = section === this.shopSection;
            for (const tab of this.sectionTabButtons[section]) {
                tab.button.container.visible = visible;
                tab.button.state = tab.key === activeKey ? 'clicked' : 'normal';
            }
        }
        this.refillButton.container.visible = this.shopSection !== 'upgrades';
    }

    setShopSection(section: OutfitterShopSection): void {
        this.shopSection = section;
        this.selectedCategory = 'all';
        this.selectedWeaponSubcategory = 'all';
        this.selectedUpgradeSubcategory = 'all';
        this.syncSectionTabsVisibility();
    }

    getShopSection(): OutfitterShopSection {
        return this.shopSection;
    }

    protected override shopControls() {
        return {
            buy: () => void this.buyOutfit(1),
            sell: () => void this.sellOutfit(1),
        };
    }

    protected override onGridRefreshed() {
        this.updateCreditsText();
        this.setFreeMassText();
    }

    protected override currentOutfitsForContribute(): OutfitsState {
        return this.currentOutfitsState();
    }

    private currentOutfitsState(): OutfitsState {
        const result: OutfitsState = new Map();
        for (const [id, count] of this.outfits) {
            if (count > 0) result.set(id, { count });
        }
        return result;
    }

    private getOutfitCount(id: string): number {
        return this.outfits.get(id) ?? 0;
    }

    private setOutfitCount(id: string, count: number): void {
        if (count > 0) this.outfits.set(id, count);
        else this.outfits.delete(id);
    }

    private loadOutfitsMap(input: OutfitsState): void {
        this.outfits = new Map();
        for (const [k, v] of input) {
            if (v.count > 0) this.outfits.set(k, v.count);
        }
    }

    private setFeedback(message: string): void {
        this.text.feedback.text = message;
    }

    /**
     * The player's ship entity, so OnPurchase/OnSell C/E/H hull changes swap
     * the live hull (the server is asked to approve them).
     */
    setShipEntity(entity: Entity | undefined) {
        this.ncbEntity = entity;
    }

    setShipData(shipData: ShipData | undefined) {
        this.shipData = shipData;
        this.setFreeMassText();
    }

    setCategory(category: OutfitCategory) {
        if (this.selectedCategory === category) return;
        this.selectedCategory = category;
        this.syncSectionTabsVisibility();
        this.refreshPromise = this.refreshGrid();
    }

    setWeaponSubcategory(subcategory: WeaponSubcategory) {
        if (this.selectedWeaponSubcategory === subcategory) return;
        this.selectedWeaponSubcategory = subcategory;
        this.syncSectionTabsVisibility();
        this.refreshPromise = this.refreshGrid();
    }

    setUpgradeSubcategory(subcategory: UpgradeSubcategory) {
        if (this.selectedUpgradeSubcategory === subcategory) return;
        this.selectedUpgradeSubcategory = subcategory;
        this.syncSectionTabsVisibility();
        this.refreshPromise = this.refreshGrid();
    }

    override async show(input: OutfitsState): Promise<OutfitsState> {
        // Load current outfits before building the grid so stock outfits appear
        // immediately and populate outfitDataMap for mass/mount calculations.
        this.loadOutfitsMap(input);
        this.selectedCategory = 'all';
        this.selectedWeaponSubcategory = 'all';
        this.selectedUpgradeSubcategory = 'all';
        this.syncSectionTabsVisibility();
        this.setFeedback('');
        if (!this.shipData && this.playerState?.shipId) {
            this.shipData = await this.gameData.data.Ship.get(this.playerState.shipId)
                .catch(() => undefined);
        }
        await this.buildPromise;
        this.refreshPromise = this.refreshGrid();
        await this.refreshPromise;
        return super.show(input);
    }

    protected override async makeItemsGrid(): Promise<ItemGrid<OutfitData>> {
        if (!this.planetData) {
            return new ItemGrid<OutfitData>(this.gameData, []);
        }
        const ids = (await this.gameData.ids).Outfit;
        let allOutfits = await Promise.all(ids.map(id =>
            this.gameData.data.Outfit.get(id, 100)));
        const knownIds = new Set(allOutfits.map(o => o.id));
        const extraIds = [...this.outfits.keys()].filter(id => !knownIds.has(id));
        if (extraIds.length > 0) {
            const extras = await Promise.all(extraIds.map(id =>
                this.gameData.data.Outfit.get(id, 100).catch(() => undefined)));
            allOutfits = allOutfits.concat(extras.filter((o): o is OutfitData => o !== undefined));
        }
        const contribute = await this.contribute();
        let outfits = allOutfits.filter(outfit =>
            this.getOutfitCount(outfit.id) > 0
            || isPurchaseAvailable(outfit, this.planetData!, this.playerState, this.outfits, contribute));
        // Populate outfitDataMap before section/category filtering so mass & mount totals
        // always account for every installed outfit regardless of the active shop/tab.
        for (const outfit of outfits) {
            this.outfitDataMap.set(outfit.id, outfit);
        }
        if (this.shopSection === 'weapons') {
            outfits = outfits.filter(outfit => classifyOutfitCategory(outfit) === 'weapons');
            if (this.selectedWeaponSubcategory !== 'all') {
                outfits = outfits.filter(outfit =>
                    classifyWeaponSubcategory(outfit) === this.selectedWeaponSubcategory);
            }
        } else if (this.shopSection === 'upgrades') {
            outfits = outfits.filter(outfit => classifyOutfitCategory(outfit) !== 'weapons');
            if (this.selectedUpgradeSubcategory !== 'all') {
                outfits = outfits.filter(outfit =>
                    classifyUpgradeSubcategory(outfit) === this.selectedUpgradeSubcategory);
            }
        } else if (this.selectedCategory !== 'all') {
            outfits = outfits.filter(outfit => classifyOutfitCategory(outfit) === this.selectedCategory);
        }
        for (const outfit of outfits) {
            if (outfit.pict) {
                void this.gameData.textureFromPictAsync(outfit.pict, 80).catch(() => {});
            }
        }
        outfits.sort((a, b) => b.displayWeight - a.displayWeight);
        const itemGrid = new ItemGrid(this.gameData, outfits);
        itemGrid.setCounts(this.outfits);
        return itemGrid;
    }

    /**
     * Run an oütf set expression with every NCB operator (G/D/H/S...), then
     * pull the dialog's counts and hull from the result.
     */
    private async runOutfitSetExpression(
        expression: string | undefined,
        outfit: OutfitData,
    ) {
        if (!expression?.trim() || !this.playerState) return;
        const outfits = this.currentOutfitsState();
        const { ship } = await runShopSetExpression({
            gameData: this.gameData,
            state: this.playerState,
            expression,
            outfits,
            source: { kind: 'outfit', id: outfit.id },
            entity: this.ncbEntity,
            onStateChanged: () => {
                this.updateCreditsText();
                this.onUpdateOutfits?.(this.currentOutfitsState());
            },
            destination: this.planetData ? { initialPlanetId: this.planetData.id } : undefined,
        });
        this.loadOutfitsMap(outfits);
        if (ship) this.setShipData(ship);
    }

    private countInstalledWithFlag(flag: number): number {
        let count = 0;
        for (const [id, qty] of this.outfits) {
            if (qty <= 0) continue;
            const flags = this.outfitDataMap.get(id)?.flags ?? 0;
            if ((flags & flag) !== 0) count += qty;
        }
        return count;
    }

    private isAmmoOutfit(outfit: OutfitData): boolean {
        return isCombatAmmoId(outfit.id)
            || this.playerState?.combatResources?.ammo[outfit.id] !== undefined;
    }

    private getActiveOutfitDiscount(outfit: OutfitData) {
        if (!this.playerState || !this.planetData || !isArenaMode(this.playerState)) {
            return undefined;
        }
        return computeOutfitHangarDiscount(
            outfit,
            this.playerState.planetHangar,
            this.planetData.id,
            { isAmmo: this.isAmmoOutfit(outfit) },
        );
    }

    private vellosHardwareRejection(outfit: OutfitData): BuyRejection | undefined {
        if (!this.playerState) {
            return undefined;
        }
        const hullId = this.shipData?.id ?? this.playerState.shipId;
        const installedDetails = [...this.outfits.entries()].map(([id, count]) => ({
            id,
            count,
            weapons: (this.outfitDataMap.get(id) ?? this.gameData.data.Outfit.getCached(id))?.weapons,
        }));
        const reason = getVellosOutfitPurchaseRejection({
            outfitId: outfit.id,
            hullId,
            hull: this.shipData,
            installedCounts: this.outfits,
            installedDetails,
            arenaMode: isArenaMode(this.playerState),
        });
        if (reason) {
            return {
                feedback: reason,
                warn: `Hull ${hullId} cannot purchase outfit ${outfit.id}: ${reason}`,
            };
        }
        return undefined;
    }

    private async checkCanBuyOne(outfit: OutfitData, currentCount: number): Promise<BuyRejection | undefined> {
        const vellosRejection = this.vellosHardwareRejection(outfit);
        if (vellosRejection) {
            return vellosRejection;
        }
        if (isCloakOutfitData(outfit)) {
            for (const [installedId, qty] of this.outfits) {
                if (qty <= 0) continue;
                const installedOutfit = this.outfitDataMap.get(installedId)
                    ?? this.gameData.data.Outfit.getCached(installedId);
                if (installedOutfit && isCloakOutfitData(installedOutfit)) {
                    return {
                        feedback: 'A cloaking device is already installed.',
                        warn: `Ship already has cloaking device ${installedId} installed.`,
                    };
                }
            }
        }
        if (outfit.max > 0 && currentCount >= outfit.max) {
            return {
                feedback: `Already at maximum (${outfit.max}).`,
                warn: `Already at maximum (${outfit.max}) for outfit ${outfit.id}.`,
            };
        }
        if (this.shipData && outfit.flags) {
            if ((outfit.flags & OUTFIT_FLAG_FIXED_GUN) !== 0) {
                const gunCount = this.countInstalledWithFlag(OUTFIT_FLAG_FIXED_GUN);
                if (gunCount >= this.shipData.maxGuns) {
                    return {
                        feedback: `No fixed gun mounts available (${gunCount}/${this.shipData.maxGuns}).`,
                        warn: `No fixed gun mounts available (max: ${this.shipData.maxGuns}).`,
                    };
                }
            }
            if ((outfit.flags & OUTFIT_FLAG_TURRET) !== 0) {
                const turretCount = this.countInstalledWithFlag(OUTFIT_FLAG_TURRET);
                if (turretCount >= this.shipData.maxTurrets) {
                    return {
                        feedback: `No turret mounts available (${turretCount}/${this.shipData.maxTurrets}).`,
                        warn: `No turret mounts available (max: ${this.shipData.maxTurrets}).`,
                    };
                }
            }
        }
        const mass = outfit.physics.freeMass ?? 0;
        const availableMass = this.getAvailableMass();
        if (mass > 0 && mass > availableMass) {
            return {
                feedback: `Not enough space (needs ${mass} tons, ${availableMass} available).`,
                warn: `Not enough free mass to install outfit ${outfit.id}.`,
            };
        }
        if (!this.playerState) {
            return { feedback: 'Cannot purchase right now.', warn: 'Cannot buy outfit without player state.' };
        }
        if (this.planetData && !isPurchaseAvailable(
            outfit, this.planetData, this.playerState, this.outfits, await this.contribute(),
        )) {
            return { feedback: 'Not sold at this spaceport.', warn: `Outfit ${outfit.id} is not available here.` };
        }
        const discount = this.getActiveOutfitDiscount(outfit);
        const basePrice = effectiveArenaOutfitPrice(outfit, isArenaMode(this.playerState));
        const price = discount ? discount.discountedPrice : basePrice;
        if (this.playerState.credits < price) {
            return {
                feedback: `Not enough credits (needs ${formatPrice(price)}).`,
                warn: `Not enough credits to buy outfit ${outfit.id}`,
            };
        }
        return undefined;
    }

    private async recomputeLocalCargoCapacity(): Promise<void> {
        if (this.playerState && this.shipData && (!this.playerState.combatResources || !isArenaMode(this.playerState))) {
            const fleetCap = await loadFleetCargoCapacity(
                this.shipData,
                this.outfits.entries(),
                this.playerState.escorts,
                this.gameData,
            );
            if (!this.container.destroyed && this.playerState) {
                setCargoCapacity(this.playerState, fleetCap);
            }
        }
    }

    private async commitOutfitTrade(soundId: string, selectedId?: string): Promise<void> {
        if (this.container.destroyed) return;
        this.setFeedback('');
        this.playUiSound(soundId);
        this.itemGrid?.setCounts(this.outfits);
        this.updateCreditsText();
        this.setFreeMassText();
        if (this.itemGrid?.selection) {
            this.onItemSelected(this.itemGrid.activeTile.value);
        }
        this.onUpdateOutfits?.(this.currentOutfitsState());
        if (selectedId) {
            await this.refreshStockIfChanged(selectedId);
        }
    }

    private authoritativeOutfitCount(
        outfitId: string,
        fallback: number,
        result?: CombatShopResult,
    ): number {
        const ammoCount = result?.balance?.ammo[outfitId]
            ?? this.playerState?.combatResources?.ammo[outfitId];
        if (ammoCount !== undefined) {
            return ammoCount;
        }
        const installed = result?.installedOutfits ?? this.playerState?.installedOutfits;
        if (this.playerState && isArenaMode(this.playerState) && installed !== undefined) {
            return installed[outfitId] ?? 0;
        }
        return fallback;
    }

    private async ensureOutfitDataLoaded(ids: Iterable<string>): Promise<void> {
        const missing: string[] = [];
        for (const id of ids) {
            if (!this.outfitDataMap.has(id)) {
                missing.push(id);
            }
        }
        if (missing.length === 0) return;
        const loaded = await Promise.all(
            missing.map(async id => [id, await this.gameData.data.Outfit.get(id).catch(() => undefined)] as const),
        );
        let added = false;
        for (const [id, data] of loaded) {
            if (data) {
                this.outfitDataMap.set(id, data);
                added = true;
            }
        }
        if (added && !this.container.destroyed) {
            this.setFreeMassText();
        }
    }

    private computeMaxBuyQuantity(
        outfit: OutfitData,
        currentCount: number,
        requestedQuantity: number,
        unitPrice: number,
    ): number {
        let maxQty = Math.min(requestedQuantity, MAX_SHOP_BATCH_QUANTITY);
        if (outfit.max > 0) {
            maxQty = Math.min(maxQty, Math.max(0, outfit.max - currentCount));
        }
        const mass = outfit.physics.freeMass ?? 0;
        if (mass > 0) {
            maxQty = Math.min(maxQty, Math.floor(this.getAvailableMass() / mass));
        }
        if (this.shipData && outfit.flags) {
            if ((outfit.flags & OUTFIT_FLAG_FIXED_GUN) !== 0) {
                maxQty = Math.min(
                    maxQty,
                    Math.max(0, this.shipData.maxGuns - this.countInstalledWithFlag(OUTFIT_FLAG_FIXED_GUN)),
                );
            }
            if ((outfit.flags & OUTFIT_FLAG_TURRET) !== 0) {
                maxQty = Math.min(
                    maxQty,
                    Math.max(0, this.shipData.maxTurrets - this.countInstalledWithFlag(OUTFIT_FLAG_TURRET)),
                );
            }
        }
        if (unitPrice > 0 && this.playerState) {
            maxQty = Math.min(maxQty, Math.floor(this.playerState.credits / unitPrice));
        }
        return Math.max(0, maxQty);
    }

    private async buyOutfit(quantity = 1) {
        const outfit = this.combatBusy ? undefined : this.itemGrid?.selection;
        if (!outfit) return;
        let boughtCount = 0;
        await this.withCombatLock(async () => {
            this.setFeedback('');
            const initialCount = this.getOutfitCount(outfit.id);
            const firstRejection = await this.checkCanBuyOne(outfit, initialCount);
            if (firstRejection) {
                this.setFeedback(firstRejection.feedback);
                if (firstRejection.warn) console.warn(firstRejection.warn);
                return;
            }
            const player = this.playerState!;
            const discount = this.getActiveOutfitDiscount(outfit);
            const removeAfterBuy = Boolean(outfit.flags && (outfit.flags & OUTFIT_FLAG_REMOVE_AFTER_BUY) !== 0);
            const hasOnPurchase = Boolean(outfit.onPurchase?.trim());
            const storySelfOwnedNcb = initialCount === 0
                && Boolean(outfit.availabilityNCB?.trim())
                && !isArenaMode(player);
            let useSingleLoop = !(
                quantity > 1
                && !discount
                && !removeAfterBuy
                && !hasOnPurchase
                && !isCloakOutfitData(outfit)
                && !storySelfOwnedNcb
                && outfit.id !== VELLOS_CREATE_DART_ID
            );

            if (!useSingleLoop) {
                const unitPrice = effectiveArenaOutfitPrice(outfit, isArenaMode(player));
                const batchQty = this.computeMaxBuyQuantity(outfit, initialCount, quantity, unitPrice);
                if (batchQty > 0) {
                    const isCombatTrackedAmmo = player.combatResources?.ammo[outfit.id] !== undefined;
                    if (player.combatResources && (isCombatTrackedAmmo || isArenaMode(player))) {
                        const tx = await this.executeCombatShopTransaction(
                            'buy',
                            outfit.id,
                            this.outfits,
                            'Outfit purchase rejected',
                            batchQty > 1 ? batchQty : undefined,
                        );
                        if (tx.ok) {
                            this.setOutfitCount(
                                outfit.id,
                                this.authoritativeOutfitCount(outfit.id, initialCount + batchQty, tx.result),
                            );
                            boughtCount = batchQty;
                        } else {
                            this.syncCombatAmmo();
                            await this.ensureOutfitDataLoaded(this.outfits.keys());
                            if (this.getActiveOutfitDiscount(outfit)) {
                                // A newly synced hangar discount applies per unit; fall back to 1-by-1 loop.
                                useSingleLoop = true;
                            } else if (batchQty > 1) {
                                const refreshedCount = this.getOutfitCount(outfit.id);
                                const recomputed = this.computeMaxBuyQuantity(outfit, refreshedCount, quantity, unitPrice);
                                const retryQty = recomputed < batchQty ? recomputed : Math.floor(batchQty / 2);
                                if (retryQty > 0) {
                                    const retryTx = await this.executeCombatShopTransaction(
                                        'buy',
                                        outfit.id,
                                        this.outfits,
                                        'Outfit purchase rejected',
                                        retryQty > 1 ? retryQty : undefined,
                                    );
                                    if (retryTx.ok) {
                                        this.setOutfitCount(
                                            outfit.id,
                                            this.authoritativeOutfitCount(outfit.id, refreshedCount + retryQty, retryTx.result),
                                        );
                                        boughtCount = retryQty;
                                    } else {
                                        this.syncCombatAmmo();
                                        this.setFeedback('Purchase rejected.');
                                    }
                                } else {
                                    this.setFeedback('Purchase rejected.');
                                }
                            } else {
                                this.setFeedback('Purchase rejected.');
                            }
                        }
                    } else {
                        player.credits -= unitPrice * batchQty;
                        this.setOutfitCount(outfit.id, initialCount + batchQty);
                        boughtCount = batchQty;
                    }
                }
            }

            if (useSingleLoop) {
                for (let q = 0; q < quantity; q++) {
                    const currentCount = this.getOutfitCount(outfit.id);
                    if (q > 0) {
                        const rejection = await this.checkCanBuyOne(outfit, currentCount);
                        if (rejection) break;
                    }
                    const currentPlayer = this.playerState!;
                    const currentDiscount = this.getActiveOutfitDiscount(outfit);
                    const isCombatTrackedAmmo = currentPlayer.combatResources?.ammo[outfit.id] !== undefined;
                    let txResult: CombatShopResult | undefined;
                    if (currentPlayer.combatResources && (isCombatTrackedAmmo || isArenaMode(currentPlayer) || Boolean(currentDiscount))) {
                        const tx = await this.executeCombatShopTransaction(
                            'buy', outfit.id, this.outfits, 'Outfit purchase rejected');
                        if (!tx.ok) {
                            this.syncCombatAmmo();
                            this.setFeedback('Purchase rejected.');
                            break;
                        }
                        txResult = tx.result;
                    } else {
                        const basePrice = effectiveArenaOutfitPrice(outfit, isArenaMode(currentPlayer));
                        const price = currentDiscount ? currentDiscount.discountedPrice : basePrice;
                        currentPlayer.credits -= price;
                        if (currentDiscount && currentPlayer.planetHangar && this.planetData) {
                            removePlanetHangarTons(
                                currentPlayer.planetHangar,
                                this.planetData.id,
                                currentDiscount.material,
                                currentDiscount.tonsRequired,
                            );
                        }
                    }
                    if (!removeAfterBuy) {
                        this.setOutfitCount(
                            outfit.id,
                            this.authoritativeOutfitCount(outfit.id, currentCount + 1, txResult),
                        );
                        if (outfit.id === VELLOS_CREATE_DART_ID) {
                            const seeded = Math.max(
                                this.getOutfitCount(VELLOS_DART_AMMO_OUTFIT_ID),
                                VELLOS_CREATE_DART_INITIAL_CHARGES,
                            );
                            this.setOutfitCount(
                                VELLOS_DART_AMMO_OUTFIT_ID,
                                this.authoritativeOutfitCount(VELLOS_DART_AMMO_OUTFIT_ID, seeded, txResult),
                            );
                        }
                    }
                    await this.runOutfitSetExpression(outfit.onPurchase, outfit);
                    boughtCount++;
                    if (removeAfterBuy) break;
                }
            }
            if (boughtCount > 0) {
                await this.recomputeLocalCargoCapacity();
                await this.commitOutfitTrade('nova:150', outfit.id);
            }
        });
    }

    /**
     * A license (Contribute) or an OnPurchase/OnSell bit can unlock or hide
     * other items. Rebuild the stock list when that set changes, instead of
     * waiting for the next visit, and keep the traded item selected.
     */
    private async refreshStockIfChanged(selectedId: string) {
        if (!this.itemGrid || !this.planetData) return;
        const before = this.itemGrid.itemIds.join(',');
        const next = await this.makeItemsGrid();
        if (next.itemIds.join(',') === before) {
            next.destroy();
            return;
        }
        await this.refreshGrid(next);
        this.itemGrid.selectId(selectedId);
    }

    private async sellOutfit(quantity = 1) {
        const outfit = this.combatBusy ? undefined : this.itemGrid?.selection;
        if (!outfit) return;
        // EV Nova Bible: flag 0x0008 means this item can't be sold.
        if (outfit.flags && (outfit.flags & OUTFIT_FLAG_CANT_SELL) !== 0) {
            this.setFeedback('This item cannot be sold.');
            console.warn(`Outfit ${outfit.id} cannot be sold.`);
            return;
        }
        const id = outfit.id;
        let soldCount = 0;
        await this.withCombatLock(async () => {
            this.setFeedback('');
            const initialCount = this.getOutfitCount(id);
            if (initialCount <= 0) {
                this.setFeedback('None installed to sell.');
                return;
            }
            if (!this.playerState) {
                this.setFeedback('Cannot sell right now.');
                console.warn('Cannot sell outfit without player state.');
                return;
            }
            const hasOnSell = Boolean(outfit.onSell?.trim());
            if (quantity > 1 && !hasOnSell && id !== VELLOS_CREATE_DART_ID) {
                const batchQty = Math.min(quantity, initialCount, MAX_SHOP_BATCH_QUANTITY);
                const isTrackedAmmo = this.playerState.combatResources?.ammo[id] !== undefined;
                if (this.playerState.combatResources && (isTrackedAmmo || isArenaMode(this.playerState))) {
                    const tx = await this.executeCombatShopTransaction(
                        'sell',
                        id,
                        this.outfits,
                        isTrackedAmmo ? 'Ammo sale rejected' : 'Outfit sale rejected',
                        batchQty > 1 ? batchQty : undefined,
                    );
                    if (tx.ok) {
                        this.setOutfitCount(
                            id,
                            this.authoritativeOutfitCount(id, initialCount - batchQty, tx.result),
                        );
                        soldCount = batchQty;
                    } else {
                        this.syncCombatAmmo();
                        const refreshedCount = this.getOutfitCount(id);
                        const retryQty = Math.min(quantity, refreshedCount, MAX_SHOP_BATCH_QUANTITY);
                        if (batchQty > 1 && retryQty > 0 && retryQty < batchQty) {
                            const retryTx = await this.executeCombatShopTransaction(
                                'sell',
                                id,
                                this.outfits,
                                isTrackedAmmo ? 'Ammo sale rejected' : 'Outfit sale rejected',
                                retryQty > 1 ? retryQty : undefined,
                            );
                            if (retryTx.ok) {
                                this.setOutfitCount(
                                    id,
                                    this.authoritativeOutfitCount(id, refreshedCount - retryQty, retryTx.result),
                                );
                                soldCount = retryQty;
                            } else {
                                this.syncCombatAmmo();
                                this.setFeedback(isTrackedAmmo ? 'Ammo sale rejected.' : 'Outfit sale rejected.');
                            }
                        } else {
                            this.setFeedback(isTrackedAmmo ? 'Ammo sale rejected.' : 'Outfit sale rejected.');
                        }
                    }
                } else {
                    this.playerState.credits += effectiveArenaOutfitSellRefund(outfit, isArenaMode(this.playerState)) * batchQty;
                    this.setOutfitCount(id, initialCount - batchQty);
                    soldCount = batchQty;
                }
            } else {
                for (let q = 0; q < quantity; q++) {
                    const currentCount = this.getOutfitCount(id);
                    if (currentCount <= 0) break;
                    if (!this.playerState) break;
                    const isTrackedAmmo = this.playerState.combatResources?.ammo[id] !== undefined;
                    let txResult: CombatShopResult | undefined;
                    if (this.playerState.combatResources && (isTrackedAmmo || isArenaMode(this.playerState))) {
                        const tx = await this.executeCombatShopTransaction(
                            'sell', id, this.outfits, isTrackedAmmo ? 'Ammo sale rejected' : 'Outfit sale rejected');
                        if (!tx.ok) {
                            this.syncCombatAmmo();
                            this.setFeedback(isTrackedAmmo ? 'Ammo sale rejected.' : 'Outfit sale rejected.');
                            break;
                        }
                        txResult = tx.result;
                    } else {
                        this.playerState.credits += effectiveArenaOutfitSellRefund(outfit, isArenaMode(this.playerState));
                    }
                    this.setOutfitCount(
                        id,
                        this.authoritativeOutfitCount(id, currentCount - 1, txResult),
                    );
                    if (
                        id === VELLOS_CREATE_DART_ID
                        && !hasCreateDartCapability(this.outfits, this.shipData?.id ?? this.playerState?.shipId)
                    ) {
                        this.setOutfitCount(
                            VELLOS_DART_AMMO_OUTFIT_ID,
                            this.authoritativeOutfitCount(VELLOS_DART_AMMO_OUTFIT_ID, 0, txResult),
                        );
                    }
                    await this.runOutfitSetExpression(outfit.onSell, outfit);
                    soldCount++;
                }
            }
            if (soldCount > 0) {
                await this.recomputeLocalCargoCapacity();
                await this.commitOutfitTrade('nova:151', id);
            }
        });
    }

    private async collectOwnedAmmoIds(): Promise<Set<string>> {
        const installedIds: string[] = [];
        for (const [outfitId, qty] of this.outfits) {
            if (qty > 0) installedIds.push(outfitId);
        }
        const installedOutfits = await Promise.all(installedIds.map(async outfitId => {
            const cached = this.outfitDataMap.get(outfitId);
            if (cached) return cached;
            const loaded = await this.gameData.data.Outfit.get(outfitId).catch(() => undefined);
            if (loaded) this.outfitDataMap.set(outfitId, loaded);
            return loaded;
        }));
        const weaponIds = new Set<string>();
        for (const installedOutfit of installedOutfits) {
            if (!installedOutfit?.weapons) continue;
            for (const [weaponId, weaponCount] of Object.entries(installedOutfit.weapons)) {
                if (weaponCount > 0) weaponIds.add(weaponId);
            }
        }
        const weapons = await Promise.all([...weaponIds].map(weaponId => {
            const cached = this.gameData.data.Weapon.getCached(weaponId);
            if (cached) return Promise.resolve(cached);
            return this.gameData.data.Weapon.get(weaponId).catch(() => undefined);
        }));
        const ownedAmmoIds = new Set<string>();
        for (const weapon of weapons) {
            if (!weapon) continue;
            for (const ammoId of ammoOutfitIds(weapon.ammoType)) {
                ownedAmmoIds.add(ammoId);
            }
        }
        return ownedAmmoIds;
    }

    private async refillAmmo() {
        if (this.combatBusy || !this.playerState || !this.planetData) return;
        if (!this.playerState.combatResources?.ammo) return;

        let boughtAny = false;
        let hasOwnedAmmoWeapon = false;
        let neededAny = false;
        let availableAny = false;
        let vellosBlockedFeedback: string | undefined;
        await this.withCombatLock(async () => {
            const [ownedAmmoIds, contribute] = await Promise.all([
                this.collectOwnedAmmoIds(),
                this.contribute(),
            ]);
            hasOwnedAmmoWeapon = ownedAmmoIds.size > 0;
            const ammoEntries = await Promise.all([...ownedAmmoIds].map(async ammoId => {
                const cached = this.outfitDataMap.get(ammoId);
                if (cached) return [ammoId, cached] as const;
                const loaded = await this.gameData.data.Outfit.get(ammoId).catch(() => undefined);
                if (loaded) this.outfitDataMap.set(ammoId, loaded);
                return [ammoId, loaded] as const;
            }));
            const arenaMode = isArenaMode(this.playerState);
            for (const [ammoId, outfit] of ammoEntries) {
                if (!outfit) continue;
                const count = this.playerState!.combatResources?.ammo[ammoId] ?? this.getOutfitCount(ammoId);
                const max = outfit.max ?? 1;
                let currentCount = Math.max(0, count);
                if (max <= 0 || currentCount >= max) continue;
                neededAny = true;
                const vellosRejection = this.vellosHardwareRejection(outfit);
                if (vellosRejection) {
                    vellosBlockedFeedback = vellosRejection.feedback;
                    continue;
                }
                if (!isPurchaseAvailable(outfit, this.planetData!, this.playerState!,
                    this.outfits, contribute)) continue;
                availableAny = true;

                const discount = this.getActiveOutfitDiscount(outfit);
                if (discount) {
                    const needed = max - currentCount;
                    for (let i = 0; i < needed; i++) {
                        const mass = outfit.physics.freeMass ?? 0;
                        const effectivePrice = this.getActiveOutfitDiscount(outfit)?.discountedPrice
                            ?? effectiveArenaOutfitPrice(outfit, arenaMode);
                        if (this.playerState!.credits < effectivePrice || (mass > 0 && mass > this.getAvailableMass())) {
                            break;
                        }
                        const tx = await this.executeCombatShopTransaction(
                            'buy', outfit.id, this.outfits, 'Refill ammo rejected',
                        );
                        if (!tx.ok) {
                            this.syncCombatAmmo();
                            break;
                        }
                        currentCount++;
                        this.setOutfitCount(ammoId, this.playerState!.combatResources?.ammo[ammoId] ?? currentCount);
                        boughtAny = true;
                    }
                    continue;
                }

                const unitPrice = effectiveArenaOutfitPrice(outfit, arenaMode);
                let remaining = max - currentCount;
                let retryCap: number | undefined;
                while (remaining > 0) {
                    const computedQty = this.computeMaxBuyQuantity(outfit, currentCount, remaining, unitPrice);
                    const buyQty = retryCap !== undefined ? Math.min(computedQty, retryCap) : computedQty;
                    if (buyQty <= 0) {
                        break;
                    }
                    const tx = await this.executeCombatShopTransaction(
                        'buy',
                        outfit.id,
                        this.outfits,
                        'Refill ammo rejected',
                        buyQty > 1 ? buyQty : undefined,
                    );
                    if (!tx.ok) {
                        this.syncCombatAmmo();
                        await this.ensureOutfitDataLoaded(this.outfits.keys());
                        currentCount = this.playerState!.combatResources?.ammo[ammoId] ?? this.getOutfitCount(ammoId);
                        remaining = max - currentCount;
                        if (buyQty <= 1 || remaining <= 0) {
                            break;
                        }
                        const recomputed = this.computeMaxBuyQuantity(outfit, currentCount, remaining, unitPrice);
                        retryCap = recomputed < buyQty ? recomputed : Math.floor(buyQty / 2);
                        if (retryCap <= 0) {
                            break;
                        }
                        continue;
                    }
                    retryCap = undefined;
                    const nextCount = this.authoritativeOutfitCount(ammoId, currentCount + buyQty, tx.result);
                    this.setOutfitCount(ammoId, nextCount);
                    boughtAny = true;
                    if (nextCount <= currentCount) {
                        break;
                    }
                    currentCount = nextCount;
                    remaining = max - currentCount;
                }
            }
        });
        if (boughtAny) {
            await this.commitOutfitTrade('nova:150');
        } else if (vellosBlockedFeedback) {
            this.setFeedback(vellosBlockedFeedback);
        } else if (!hasOwnedAmmoWeapon) {
            this.setFeedback('No ammo-using weapons installed.');
        } else if (!neededAny) {
            this.setFeedback('Ammo is already full.');
        } else if (!availableAny) {
            this.setFeedback('Ammo is not sold at this spaceport.');
        } else {
            this.setFeedback('Unable to refill ammo (insufficient credits or space).');
        }
    }

    private syncCombatAmmo(): void {
        if (this.playerState && isArenaMode(this.playerState) && this.playerState.installedOutfits !== undefined) {
            this.outfits.clear();
            for (const [id, count] of Object.entries(this.playerState.installedOutfits)) {
                if (count > 0) this.outfits.set(id, count);
            }
        }
        for (const [id, count] of Object.entries(this.playerState?.combatResources?.ammo ?? {})) {
            this.setOutfitCount(id, count);
        }
        this.itemGrid?.setCounts(this.outfits);
        this.updateCreditsText();
        this.setFreeMassText();
    }

    protected override onItemSelected(outfitTile: ItemTile<OutfitData> | undefined) {
        if (this.container.destroyed) return;
        this.setTilePicture(outfitTile);
        this.text.description.text = '';
        this.text.price.text = '';
        this.setFeedback('');
        const hasTile = Boolean(outfitTile);
        const showMass = hasTile && Boolean(this.shipData);
        this.text.mass.visible = hasTile;
        this.text.itemMass.visible = hasTile;
        this.text.availableMass.visible = showMass;
        this.text.freeMass.visible = showMass;
        if (!outfitTile) return;

        const arenaMode = isArenaMode(this.playerState);
        const discount = this.getActiveOutfitDiscount(outfitTile.item);
        const hint = arenaMode
            ? getHangarDiscountHintForOutfit(
                outfitTile.item,
                this.playerState?.planetHangar,
                this.planetData?.id,
                { isAmmo: this.isAmmoOutfit(outfitTile.item) },
            )
            : undefined;
        const baseDesc = this.formatItemDescription(outfitTile.item);
        const cloakHint = isCloakOutfitData(outfitTile.item)
            ? 'Controls: Press [C] in flight to toggle cloak (drains 2 fuel/s; firing decloaks).'
            : undefined;
        const prefixLines: string[] = [];
        if (hint) {
            prefixLines.push(
                hint.active
                    ? `${hint.summary}\nSaves ${formatPrice(hint.savedCredits)}`
                    : hint.summary,
            );
        }
        if (cloakHint) {
            prefixLines.push(cloakHint);
        }
        this.text.description.text = prefixLines.length > 0
            ? `${prefixLines.join('\n')}\n\n${baseDesc}`
            : baseDesc;
        const basePrice = effectiveArenaOutfitPrice(outfitTile.item, arenaMode);
        const displayPrice = discount ? discount.discountedPrice : basePrice;
        this.text.price.style.fill = discount ? 0xe8df7a : 0xffffff;
        this.text.price.text = formatPrice(displayPrice);
        this.text.itemPrice.text = discount ? `-${discount.discountPercent}%:` : 'Item Price:';
        this.text.itemPrice.style.fill = discount ? 0xe8df7a : 0xffffff;
        this.updateCreditsText();

        const itemMass = outfitTile.item.physics.freeMass ?? 0;
        this.text.mass.text = itemMass < 0 ? `+${Math.abs(itemMass)} tons` : `${itemMass} tons`;
        this.setFreeMassText();
    }

    private getUsedOutfitMass(): number {
        let total = 0;
        for (const [id, count] of this.outfits) {
            if (count <= 0) continue;
            const freeMass = this.outfitDataMap.get(id)?.physics?.freeMass;
            if (freeMass) total += freeMass * count;
        }
        return total;
    }

    private getAvailableMass(): number {
        return Math.max(0, (this.shipData?.physics?.freeMass ?? 0) - this.getUsedOutfitMass());
    }

    private setFreeMassText() {
        this.text.freeMass.text = formatMass(this.getAvailableMass());
    }

    protected override updateCreditsText() {
        this.text.count.text = formatPrice(Math.max(0, Math.floor(this.playerState?.credits ?? 0)));
    }

    protected override setInput(input: OutfitsState) {
        this.loadOutfitsMap(input);
        super.setInput(input);
        this.itemGrid?.setCounts(this.outfits);
        this.updateCreditsText();
        this.setFreeMassText();
    }

    protected override done() {
        if (this.combatBusy) return;
        this.input = this.currentOutfitsState();
        super.done();
    }
}

export function formatPrice(p: number): string {
    const mil = 1_000_000;
    if (p >= mil) {
        const modmil = String(Math.floor(p % mil)).padStart(6, '0').slice(0, 3);
        return `${Math.floor(p / mil).toLocaleString()}.${modmil}M cr`;
    }
    return `${formatCredits(p)} cr`;
}

function formatMass(m: number): string {
    return `${m.toLocaleString()} tons`;
}

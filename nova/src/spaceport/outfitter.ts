import { OutfitData } from 'novadatainterface/OutfitData';
import { ShipData } from 'novadatainterface/ShipData';
import { Entity } from 'nova_ecs/entity';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { OutfitsState } from '../nova_plugin/outfit_plugin';
import { el, makeUiButton } from '../ui/dom_ui';
import { classifyOutfitCategory, isPurchaseAvailable, OutfitCategory } from './availability';
import { ShopMenuBase } from './shop_menu_base';
import { runShopSetExpression } from './shop_ncb';

const OUTFIT_FLAG_FIXED_GUN = 0x0001;
const OUTFIT_FLAG_TURRET = 0x0002;
const OUTFIT_FLAG_CANT_SELL = 0x0008;
const OUTFIT_FLAG_REMOVE_AFTER_BUY = 0x0010;

type BuyRejection = { readonly feedback: string; readonly warn?: string };

const CATEGORY_TABS: ReadonlyArray<{ id: OutfitCategory; label: string }> = [
    { id: 'all', label: 'All' },
    { id: 'weapons', label: 'Weapons' },
    { id: 'defenses', label: 'Defenses' },
    { id: 'upgrades', label: 'Upgrades' },
];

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
    private selectedCategory: OutfitCategory = 'all';
    private readonly outfitDataMap = new Map<string, OutfitData>();
    private feedbackText = '';

    private tabButtons = new Map<OutfitCategory, HTMLButtonElement>();
    private buyBtn?: HTMLButtonElement;
    private sellBtn?: HTMLButtonElement;
    private refillBtn?: HTMLButtonElement;

    constructor(gameData: GameData, controlEvents: Observable<ControlEvent>) {
        super(gameData, controlEvents, {
            title: 'Outfitter',
            subtitle: 'Install weapons, defenses & ship upgrades · Shift (×5), Alt (×25)',
            testId: 'outfitter',
        });
        this.buildOutfitterChrome();
    }

    private buildOutfitterChrome(): void {
        if (this.bodyEl) {
            const tabBar = el('div', { className: 'nova-ui-tabs', attrs: { role: 'tablist' } });
            for (const tab of CATEGORY_TABS) {
                const btn = el('button', {
                    type: 'button',
                    className: tab.id === 'all' ? 'nova-ui-tab is-active' : 'nova-ui-tab',
                    textContent: tab.label,
                    dataset: { outfitTab: tab.id },
                    attrs: { role: 'tab', 'aria-selected': String(tab.id === 'all') },
                });
                btn.addEventListener('click', () => this.setCategory(tab.id));
                this.tabButtons.set(tab.id, btn);
                tabBar.append(btn);
            }
            this.bodyEl.insertBefore(tabBar, this.bodyEl.firstChild);
        }

        if (this.footerEl) {
            this.buyBtn = makeUiButton('Buy', {
                testId: 'outfitter-buy',
                onClick: event => void this.buyOutfit(clickBatchQuantity(event)),
            });
            this.sellBtn = makeUiButton('Sell', {
                variant: 'secondary',
                testId: 'outfitter-sell',
                onClick: event => void this.sellOutfit(clickBatchQuantity(event)),
            });
            this.refillBtn = makeUiButton('Refill Ammo', {
                variant: 'secondary',
                testId: 'outfitter-refill',
                onClick: () => void this.refillAmmo(),
            });
            const doneBtn = makeUiButton('Done', {
                variant: 'secondary',
                testId: 'outfitter-done',
                onClick: () => this.done(),
            });
            doneBtn.dataset.autofocus = 'true';
            this.footerEl.append(
                this.buyBtn,
                this.sellBtn,
                this.refillBtn,
                el('div', { className: 'nova-ui-footer-spacer' }),
                doneBtn,
            );
        }
    }

    get feedback(): string {
        return this.feedbackText;
    }

    protected override shopControls() {
        return {
            buy: () => void this.buyOutfit(1),
            sell: () => void this.sellOutfit(1),
        };
    }

    protected override onGridRefreshed() {
        this.updateCreditsText();
        this.refreshStatsPane();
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

    private setFeedback(message: string, tone: 'default' | 'error' | 'success' = 'default'): void {
        this.feedbackText = message;
        this.setStatus(message, tone);
    }

    setShipEntity(entity: Entity | undefined) {
        this.ncbEntity = entity;
    }

    setShipData(shipData: ShipData | undefined) {
        this.shipData = shipData;
        this.refreshStatsPane();
    }

    setCategory(category: OutfitCategory) {
        if (this.selectedCategory === category) return;
        this.selectedCategory = category;
        for (const [id, btn] of this.tabButtons) {
            const active = id === category;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-selected', String(active));
        }
        this.refreshPromise = this.refreshGrid();
    }

    override async show(input: OutfitsState): Promise<OutfitsState> {
        this.loadOutfitsMap(input);
        this.selectedCategory = 'all';
        for (const [id, btn] of this.tabButtons) {
            const active = id === 'all';
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-selected', String(active));
        }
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

    protected override async loadItems(): Promise<OutfitData[]> {
        if (!this.planetData) {
            return [];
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
        for (const outfit of outfits) {
            this.outfitDataMap.set(outfit.id, outfit);
        }
        if (this.selectedCategory !== 'all') {
            outfits = outfits.filter(outfit => classifyOutfitCategory(outfit) === this.selectedCategory);
        }
        outfits.sort((a, b) => b.displayWeight - a.displayWeight);
        this.itemCounts = new Map(this.outfits);
        return outfits;
    }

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

    private async checkCanBuyOne(outfit: OutfitData, currentCount: number): Promise<BuyRejection | undefined> {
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
        const price = Math.max(0, Math.floor(outfit.price));
        if (this.playerState.credits < price) {
            return {
                feedback: `Not enough credits (needs ${formatPrice(price)}).`,
                warn: `Not enough credits to buy outfit ${outfit.id}`,
            };
        }
        return undefined;
    }

    private async commitOutfitTrade(soundId: string, selectedId?: string): Promise<void> {
        this.setFeedback('');
        this.playUiSound(soundId);
        this.setCounts(this.outfits);
        this.updateCreditsText();
        this.refreshStatsPane();
        this.onUpdateOutfits?.(this.currentOutfitsState());
        if (selectedId) {
            await this.refreshStockIfChanged(selectedId);
        }
    }

    async buyOutfit(quantity = 1): Promise<void> {
        const outfit = this.combatBusy ? undefined : this.selection;
        if (!outfit) return;
        let boughtCount = 0;
        await this.withCombatLock(async () => {
            this.setFeedback('');
            for (let q = 0; q < quantity; q++) {
                const currentCount = this.getOutfitCount(outfit.id);
                const rejection = await this.checkCanBuyOne(outfit, currentCount);
                if (rejection) {
                    if (q === 0) {
                        this.setFeedback(rejection.feedback, 'error');
                        if (rejection.warn) console.warn(rejection.warn);
                    }
                    break;
                }
                const player = this.playerState!;
                if (player.combatResources?.ammo[outfit.id] !== undefined) {
                    const tx = await this.executeCombatShopTransaction(
                        'buy', outfit.id, this.outfits, 'Ammo purchase rejected');
                    if (!tx.ok) {
                        this.syncCombatAmmo();
                        this.setFeedback('Ammo purchase rejected.', 'error');
                        break;
                    }
                } else {
                    player.credits -= Math.max(0, Math.floor(outfit.price));
                }
                const removeAfterBuy = Boolean(outfit.flags && (outfit.flags & OUTFIT_FLAG_REMOVE_AFTER_BUY) !== 0);
                if (!removeAfterBuy) {
                    this.setOutfitCount(outfit.id, player.combatResources?.ammo[outfit.id] ?? currentCount + 1);
                }
                await this.runOutfitSetExpression(outfit.onPurchase, outfit);
                boughtCount++;
                if (removeAfterBuy) break;
            }
        });
        if (boughtCount > 0) {
            await this.commitOutfitTrade('nova:150', outfit.id);
        }
    }

    private async refreshStockIfChanged(selectedId: string) {
        if (!this.planetData) return;
        const before = this.itemIds.join(',');
        const next = await this.loadItems();
        if (next.map(o => o.id).join(',') === before) return;
        await this.refreshGrid(next);
        this.selectId(selectedId);
    }

    async sellOutfit(quantity = 1): Promise<void> {
        const outfit = this.combatBusy ? undefined : this.selection;
        if (!outfit) return;
        if (outfit.flags && (outfit.flags & OUTFIT_FLAG_CANT_SELL) !== 0) {
            this.setFeedback('This item cannot be sold.', 'error');
            console.warn(`Outfit ${outfit.id} cannot be sold.`);
            return;
        }
        const id = outfit.id;
        let soldCount = 0;
        await this.withCombatLock(async () => {
            this.setFeedback('');
            for (let q = 0; q < quantity; q++) {
                const currentCount = this.getOutfitCount(id);
                if (currentCount <= 0) {
                    if (q === 0) this.setFeedback('None installed to sell.', 'error');
                    break;
                }
                if (!this.playerState) {
                    this.setFeedback('Cannot sell right now.', 'error');
                    console.warn('Cannot sell outfit without player state.');
                    break;
                }
                if (this.playerState.combatResources?.ammo[id] !== undefined) {
                    const tx = await this.executeCombatShopTransaction(
                        'sell', id, this.outfits, 'Ammo sale rejected');
                    if (!tx.ok) {
                        this.syncCombatAmmo();
                        this.setFeedback('Ammo sale rejected.', 'error');
                        break;
                    }
                } else {
                    this.playerState.credits += Math.floor(Math.max(0, outfit.price) * 0.25);
                }
                this.setOutfitCount(id, this.playerState.combatResources?.ammo[id] ?? currentCount - 1);
                await this.runOutfitSetExpression(outfit.onSell, outfit);
                soldCount++;
            }
        });
        if (soldCount > 0) {
            await this.commitOutfitTrade('nova:151', id);
        }
    }

    private async refillAmmo() {
        if (this.combatBusy || !this.playerState || !this.planetData) return;
        const ammoResources = this.playerState.combatResources?.ammo;
        if (!ammoResources) return;

        let boughtAny = false;
        await this.withCombatLock(async () => {
            const player = this.playerState!;
            const planet = this.planetData!;
            for (const [ammoId, count] of Object.entries(ammoResources)) {
                const outfit = this.outfitDataMap.get(ammoId)
                    ?? await this.gameData.data.Outfit.get(ammoId).catch(() => undefined);
                if (!outfit) continue;
                const max = outfit.max ?? 1;
                let currentCount = this.getOutfitCount(ammoId) || count;
                if (max <= 0 || currentCount >= max) continue;
                if (!isPurchaseAvailable(outfit, planet, player,
                    this.outfits, await this.contribute())) continue;

                const needed = max - currentCount;
                for (let i = 0; i < needed; i++) {
                    const mass = outfit.physics.freeMass ?? 0;
                    if (player.credits < outfit.price || (mass > 0 && mass > this.getAvailableMass())) {
                        break;
                    }
                    const tx = await this.executeCombatShopTransaction(
                        'buy', outfit.id, this.outfits, 'Refill ammo rejected');
                    if (!tx.ok) {
                        this.syncCombatAmmo();
                        break;
                    }
                    currentCount++;
                    this.setOutfitCount(ammoId, player.combatResources?.ammo[ammoId] ?? currentCount);
                    boughtAny = true;
                }
            }
        });
        if (boughtAny) {
            await this.commitOutfitTrade('nova:150');
        }
    }

    private syncCombatAmmo(): void {
        for (const [id, count] of Object.entries(this.playerState?.combatResources?.ammo ?? {})) {
            this.setOutfitCount(id, count);
        }
        this.setCounts(this.outfits);
        this.updateCreditsText();
        this.refreshStatsPane();
    }

    protected override onItemSelected(outfit: OutfitData | undefined) {
        this.setPreviewPicture(outfit?.pict, outfit?.name ?? 'Outfit');
        this.setFeedback('');
        if (this.descriptionEl) {
            this.descriptionEl.textContent = outfit
                ? `${outfit.name}\n\n${this.formatItemDescription(outfit)}`
                : '';
        }
        this.updateCreditsText();
        this.refreshStatsPane();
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

    getAvailableMass(): number {
        return Math.max(0, (this.shipData?.physics?.freeMass ?? 0) - this.getUsedOutfitMass());
    }

    private refreshStatsPane(): void {
        const outfit = this.selection;
        const rows: Array<[string, string, string?]> = [];
        if (outfit) {
            rows.push(['Item Price', formatPrice(outfit.price), 'is-accent']);
            rows.push(['Installed', `${this.getOutfitCount(outfit.id)}`]);
            const itemMass = outfit.physics.freeMass ?? 0;
            rows.push(['Item Mass', itemMass < 0 ? `+${Math.abs(itemMass)} tons` : `${itemMass} tons`]);
        }
        rows.push(['Credits', formatPrice(Math.max(0, Math.floor(this.playerState?.credits ?? 0))), 'is-good']);
        if (this.shipData) {
            rows.push(['Available Space', formatMass(this.getAvailableMass())]);
        }
        this.renderStatRows(rows);
    }

    protected override updateCreditsText() {
        const credits = Math.max(0, Math.floor(this.playerState?.credits ?? 0));
        this.setHeaderMeta(`${formatPrice(credits)}${this.shipData ? ` · ${formatMass(this.getAvailableMass())} free` : ''}`);
    }

    protected override setInput(input: OutfitsState) {
        this.loadOutfitsMap(input);
        super.setInput(input);
        this.setCounts(this.outfits);
        this.updateCreditsText();
        this.refreshStatsPane();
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
    return `${p.toLocaleString()} cr`;
}

function formatMass(m: number): string {
    return `${m.toLocaleString()} tons`;
}

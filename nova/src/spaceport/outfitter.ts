import { OutfitData } from "novadatainterface/OutfitData";
import { PlanetData } from "novadatainterface/PlanetData";
import * as PIXI from 'pixi.js';
import { Observable, Subscription } from "rxjs";
import { GameData } from "../client/gamedata/GameData";
import { ControlEvent } from "../nova_plugin/controls_plugin";
import { OutfitsState } from "../nova_plugin/outfit_plugin";
import { combatShopTransaction } from '../nova_plugin/combat_resources';
import { PlayerState } from "../nova_plugin/player_state";
import { Button } from "./button";
import { ShipData } from "novadatainterface/ShipData";
import { ItemGrid, ItemTile } from "./item_grid";
import { Menu } from "./menu";
import { classifyOutfitCategory, formatShopItemDescription, isPurchaseAvailable, OutfitCategory } from "./availability";
import { Entity } from "nova_ecs/entity";
import { Bits64 } from "../nova_plugin/contribute";
import { contributeForPlayer } from "./player_contribute_context";
import { runShopSetExpression } from "./shop_ncb";


const descWidth = 190;
export const FONT = {
    normal: {
        fontFamily: "Geneva", fontSize: 10, fill: 0xffffff,
        align: 'left', wordWrap: true, wordWrapWidth: descWidth
    } as const,
    grey: {
        fontFamily: "Geneva", fontSize: 10, fill: 0x262626,
        align: 'left', wordWrap: true, wordWrapWidth: descWidth
    } as const,
    count: {
        fontFamily: "Geneva", fontSize: 10, fill: 0xffffff,
        align: 'right', wordWrap: false, wordWrapWidth: descWidth
    } as const,
    feedback: {
        fontFamily: "Geneva", fontSize: 11, fill: 0xffb366,
        align: 'left', wordWrap: true, wordWrapWidth: 380
    } as const,
};

export class Outfitter extends Menu<OutfitsState> {
    onUpdateOutfits?: (outfits: OutfitsState) => void;
    private currentOutfitsState(): OutfitsState {
        return new Map([...this.outfits]
            .filter(([_, count]) => count > 0)
            .map(([id, count]) => [id, { count }]));
    }

    private itemGrid?: ItemGrid<OutfitData>;
    private activeTileSub?: Subscription;
    private pictContainer = new PIXI.Container();
    private outfits = new Map<string, number>();
    private playerState?: PlayerState;
    private planetData?: PlanetData;
    private shipData?: ShipData;
    private refreshPromise?: Promise<void>;
    private refreshSeq = 0;
    private combatBusy = false;
    private ncbEntity?: Entity;
    private selectedCategory: OutfitCategory = 'all';

    private readonly outfitDataMap = new Map<string, OutfitData>();
    private text = {
        description: new PIXI.Text({ text: "", style: FONT.normal }),
        itemPrice: new PIXI.Text({ text: "Item Price:", style: FONT.normal }),
        price: new PIXI.Text({ text: "", style: FONT.normal }),
        youHave: new PIXI.Text({ text: "Credits:", style: FONT.normal }),
        count: new PIXI.Text({ text: "0 cr", style: FONT.normal }),
        itemMass: new PIXI.Text({ text: "Item Mass:", style: FONT.normal }),
        mass: new PIXI.Text({ text: "3", style: FONT.normal }),
        availableMass: new PIXI.Text({ text: "Available:", style: FONT.normal }),
        freeMass: new PIXI.Text({ text: "", style: FONT.normal }),
        feedback: new PIXI.Text({ text: "", style: FONT.feedback }),
    }

    private getOutfitCount(id: string): number {
        return this.outfits.get(id) ?? 0;
    }

    private setOutfitCount(id: string, count: number): void {
        if (count > 0) {
            this.outfits.set(id, count);
        } else {
            this.outfits.delete(id);
        }
    }

    private loadOutfitsMap(input: OutfitsState): void {
        this.outfits = new Map<string, number>();
        for (const [k, v] of input) {
            if (v.count > 0) {
                this.outfits.set(k, v.count);
            }
        }
    }

    private setFeedback(message: string): void {
        this.text.feedback.text = message;
    }

    constructor(gameData: GameData,
        controlEvents: Observable<ControlEvent>) {
        super(gameData, "nova:8502", controlEvents);

        this.outfits = new Map<string, number>();
        const buttons = {
            catAll: new Button(gameData, "All", 46, { x: -348, y: -176 }),
            catWeapons: new Button(gameData, "Weapons", 72, { x: -284, y: -176 }),
            catDefenses: new Button(gameData, "Defenses", 74, { x: -205, y: -176 }),
            catUpgrades: new Button(gameData, "Upgrades", 76, { x: -124, y: -176 }),
            buy: new Button(gameData, "Buy", 50, { x: -140, y: 126 }),
            sell: new Button(gameData, "Sell", 50, { x: -50, y: 126 }),
            refill: new Button(gameData, "Refill Ammo", 80, { x: 50, y: 126 }),
            done: new Button(gameData, "Done", 50, { x: 145, y: 126 })
        };

        buttons.catAll.click.subscribe(() => this.setCategory('all'));
        buttons.catWeapons.click.subscribe(() => this.setCategory('weapons'));
        buttons.catDefenses.click.subscribe(() => this.setCategory('defenses'));
        buttons.catUpgrades.click.subscribe(() => this.setCategory('upgrades'));

        buttons.buy.click.subscribe((event?: any) => {
            const shift = event?.shiftKey;
            const alt = event?.altKey;
            const count = (shift && alt) ? 50 : (alt ? 25 : (shift ? 5 : 1));
            void this.buyOutfit(count);
        });
        buttons.sell.click.subscribe((event?: any) => {
            const shift = event?.shiftKey;
            const alt = event?.altKey;
            const count = (shift && alt) ? 50 : (alt ? 25 : (shift ? 5 : 1));
            void this.sellOutfit(count);
        });
        buttons.refill.click.subscribe(() => {
            void this.refillAmmo();
        });
        buttons.done.click.subscribe(this.done.bind(this));
        this.addButtons(buttons);

        this.pictContainer.position.x = 174;
        this.pictContainer.position.y = -152.5;
        this.pictContainer.scale.x = 1;
        this.pictContainer.scale.y = 1;
        this.container.addChild(this.pictContainer);

        this.text.description.position.x = -27;
        this.text.description.position.y = -150;

        this.text.itemPrice.position.x = 234;
        this.text.itemPrice.position.y = 58;

        this.text.price.position.x = 300;
        this.text.price.position.y = 58;

        this.text.youHave.position.x = 234;
        this.text.youHave.position.y = 70;

        this.text.count.position.x = 300;
        this.text.count.position.y = 70;

        this.text.itemMass.position.x = 234;
        this.text.itemMass.position.y = 94;

        this.text.mass.position.x = 300;
        this.text.mass.position.y = 94;

        this.text.availableMass.position.x = 234;
        this.text.availableMass.position.y = 106;

        this.text.freeMass.position.x = 300;
        this.text.freeMass.position.y = 106;

        this.text.feedback.position.x = -140;
        this.text.feedback.position.y = 158;

        for (const t of Object.values(this.text)) {
            this.container.addChild(t);
        }
    }

    protected override async build() {
        const itemGrid = await this.makeOutfitsGrid();
        this.itemGrid = itemGrid;
        this.container.addChild(this.itemGrid.container);

        this.itemGrid.drawGrid();
        this.itemGrid.container.position.x = -373;
        this.itemGrid.container.position.y = -153;
        this.activeTileSub?.unsubscribe();
        this.activeTileSub = this.itemGrid.activeTile.subscribe(this.setOutfitSelected.bind(this));

        this.controls.controls = {
            left: () => itemGrid.left(),
            right: () => itemGrid.right(),
            up: () => itemGrid.up(),
            down: () => itemGrid.down(),
            buy: () => void this.buyOutfit(1),
            sell: () => void this.sellOutfit(1),
            depart: this.done.bind(this),
        };
    }

    setPlayerState(playerState: PlayerState | undefined) {
        this.playerState = playerState;
        this.updateCreditsText();
        this.refreshPromise = this.refreshGrid();
    }

    /**
     * The player's ship entity, so OnPurchase/OnSell C/E/H hull changes swap
     * the live hull (the server is asked to approve them).
     */
    setShipEntity(entity: Entity | undefined) {
        this.ncbEntity = entity;
    }

    private contribute(): Promise<Bits64 | undefined> {
        if (!this.playerState) {
            return Promise.resolve(undefined);
        }
        return contributeForPlayer(
            this.gameData, this.playerState, this.currentOutfitsState());
    }

    /**
     * Run an oütf set expression with every NCB operator (G/D/H/S...), then
     * pull the dialog's counts and hull from the result.
     */
    private async runOutfitSetExpression(
        expression: string | undefined,
        outfit: OutfitData,
    ) {
        if (!expression?.trim() || !this.playerState) {
            return;
        }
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
            destination: this.planetData
                ? { initialPlanetId: this.planetData.id } : undefined,
        });
        this.loadOutfitsMap(outfits);
        if (ship) {
            this.setShipData(ship);
        }
    }

    setShipData(shipData: ShipData | undefined) {
        this.shipData = shipData;
        this.setFreeMassText();
    }

    setPlanetData(planetData: PlanetData | undefined) {
        this.planetData = planetData;
        this.refreshPromise = this.refreshGrid();
    }

    setCategory(category: OutfitCategory) {
        if (this.selectedCategory === category) {
            return;
        }
        this.selectedCategory = category;
        this.refreshPromise = this.refreshGrid();
    }

    override async show(input: OutfitsState): Promise<OutfitsState> {
        // Load the ship's current outfits BEFORE building the grid so installed-only
        // stock outfits (like the Lightning's Light Cannons) appear immediately and
        // populate outfitDataMap for accurate mass and weapon-mount calculations.
        this.loadOutfitsMap(input);
        this.selectedCategory = 'all';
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

    private async makeOutfitsGrid() {
        if (!this.planetData) {
            return new ItemGrid<OutfitData>(this.gameData, []);
        }
        const ids = (await this.gameData.ids).Outfit;
        let allOutfits = await Promise.all(ids.map(id =>
            this.gameData.data.Outfit.get(id, 100)));
        const knownIds = new Set(allOutfits.map(o => o.id));
        const extraInstalledIds = [...this.outfits.keys()].filter(id => !knownIds.has(id));
        if (extraInstalledIds.length > 0) {
            const extras = await Promise.all(extraInstalledIds.map(id =>
                this.gameData.data.Outfit.get(id, 100).catch(() => undefined)));
            allOutfits = allOutfits.concat(extras.filter((o): o is OutfitData => o !== undefined));
        }
        const contribute = await this.contribute();
        let outfits = allOutfits.filter(outfit =>
            (this.getOutfitCount(outfit.id) > 0)
            || isPurchaseAvailable(
                outfit,
                this.planetData!,
                this.playerState,
                this.outfits,
                contribute,
            )
        );
        // Populate outfitDataMap before category filtering so mass & mount totals
        // always account for every installed outfit regardless of the active tab.
        for (const outfit of outfits) {
            this.outfitDataMap.set(outfit.id, outfit);
        }
        if (this.selectedCategory !== 'all') {
            outfits = outfits.filter(
                outfit => classifyOutfitCategory(outfit) === this.selectedCategory,
            );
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

    private async refreshGrid(prebuilt?: ItemGrid<OutfitData>) {
        // The grid is built asynchronously, so the planet can arrive first.
        // Waiting keeps that case from leaving the unfiltered initial grid up.
        const seq = ++this.refreshSeq;
        await this.buildPromise;
        if (!this.itemGrid || !this.planetData || seq !== this.refreshSeq) {
            return;
        }
        const itemGrid = prebuilt ?? await this.makeOutfitsGrid();
        if (seq !== this.refreshSeq) {
            return;
        }
        this.activeTileSub?.unsubscribe();
        this.container.removeChild(this.itemGrid.container);
        this.itemGrid = itemGrid;
        this.container.addChild(itemGrid.container);
        itemGrid.drawGrid();
        itemGrid.container.position.x = -373;
        itemGrid.container.position.y = -153;
        this.activeTileSub = itemGrid.activeTile.subscribe(this.setOutfitSelected.bind(this));
        this.controls.controls = {
            left: () => itemGrid.left(),
            right: () => itemGrid.right(),
            up: () => itemGrid.up(),
            down: () => itemGrid.down(),
            buy: () => void this.buyOutfit(1),
            sell: () => void this.sellOutfit(1),
            depart: this.done.bind(this),
        };
        this.updateCreditsText();
        this.setFreeMassText();
    }

    private getInstalledGunCount(): number {
        let count = 0;
        for (const [id, qty] of this.outfits) {
            if (qty <= 0) continue;
            const data = this.outfitDataMap.get(id);
            if (data?.flags && (data.flags & 0x0001) !== 0) {
                count += qty;
            }
        }
        return count;
    }

    private getInstalledTurretCount(): number {
        let count = 0;
        for (const [id, qty] of this.outfits) {
            if (qty <= 0) continue;
            const data = this.outfitDataMap.get(id);
            if (data?.flags && (data.flags & 0x0002) !== 0) {
                count += qty;
            }
        }
        return count;
    }

    private async buyOutfit(quantity = 1) {
        if (this.combatBusy) return;
        const outfit = this.itemGrid?.selection;
        if (!outfit) {
            return;
        }
        let boughtCount = 0;
        this.combatBusy = true;
        try {
        this.setFeedback('');
        for (let q = 0; q < quantity; q++) {
            const currentCount = this.getOutfitCount(outfit.id);
            if (outfit.max > 0 && currentCount >= outfit.max) {
                if (q === 0) {
                    this.setFeedback(`Already at maximum (${outfit.max}).`);
                    console.warn(`Already at maximum (${outfit.max}) for outfit ${outfit.id}.`);
                }
                break;
            }
            if (this.shipData && outfit.flags) {
                const gunCount = this.getInstalledGunCount();
                if ((outfit.flags & 0x0001) !== 0 && gunCount >= this.shipData.maxGuns) {
                    if (q === 0) {
                        this.setFeedback(`No fixed gun mounts available (${gunCount}/${this.shipData.maxGuns}).`);
                        console.warn(`No fixed gun mounts available (max: ${this.shipData.maxGuns}).`);
                    }
                    break;
                }
                const turretCount = this.getInstalledTurretCount();
                if ((outfit.flags & 0x0002) !== 0 && turretCount >= this.shipData.maxTurrets) {
                    if (q === 0) {
                        this.setFeedback(`No turret mounts available (${turretCount}/${this.shipData.maxTurrets}).`);
                        console.warn(`No turret mounts available (max: ${this.shipData.maxTurrets}).`);
                    }
                    break;
                }
            }
            const mass = outfit.physics.freeMass ?? 0;
            const availableMass = this.getAvailableMass();
            if (mass > 0 && mass > availableMass) {
                if (q === 0) {
                    this.setFeedback(`Not enough space (needs ${mass} tons, ${availableMass} available).`);
                    console.warn(`Not enough free mass to install outfit ${outfit.id}.`);
                }
                break;
            }
            const price = Math.max(0, Math.floor(outfit.price));
            if (!this.playerState) {
                this.setFeedback('Cannot purchase right now.');
                console.warn('Cannot buy outfit without player state.');
                break;
            }
            if (this.planetData && !isPurchaseAvailable(
                outfit,
                this.planetData,
                this.playerState,
                this.outfits,
                await this.contribute(),
            )) {
                if (q === 0) {
                    this.setFeedback('Not sold at this spaceport.');
                    console.warn(`Outfit ${outfit.id} is not available here.`);
                }
                break;
            }
            if (this.playerState.credits < price) {
                if (q === 0) {
                    this.setFeedback(`Not enough credits (needs ${formatPrice(price)}).`);
                    console.warn(`Not enough credits to buy outfit ${outfit.id}`);
                }
                break;
            }
            if (this.playerState.combatResources?.ammo[outfit.id] !== undefined) {
                try {
                    await combatShopTransaction(this.playerState, this.planetData!.id, 'buy', outfit.id, this.outfits);
                } catch (error) {
                    this.syncCombatAmmo();
                    this.setFeedback('Ammo purchase rejected.');
                    console.warn('Ammo purchase rejected', error);
                    break;
                }
            } else {
                this.playerState.credits -= price;
            }
            // EV Nova Bible: flag 0x0010 removes any items of this type after purchase
            // (used for permits/licenses that grant bits or trigger events).
            if (!outfit.flags || (outfit.flags & 0x0010) === 0) {
                this.setOutfitCount(outfit.id, this.playerState.combatResources?.ammo[outfit.id] ?? currentCount + 1);
            }
            await this.runOutfitSetExpression(outfit.onPurchase, outfit);
            boughtCount++;
            if (outfit.flags && (outfit.flags & 0x0010) !== 0) {
                break;
            }
        }
        } finally {
            this.combatBusy = false;
        }

        if (boughtCount > 0) {
            this.setFeedback('');
            this.playUiSound('nova:150');
            this.itemGrid?.setCounts(this.outfits);
            this.updateCreditsText();
            this.setFreeMassText();
            this.onUpdateOutfits?.(this.currentOutfitsState());
            await this.refreshStockIfChanged(outfit.id);
        }
    }

    /**
     * A license (Contribute) or an OnPurchase/OnSell bit can unlock or hide
     * other items. Rebuild the stock list when that set changes, instead of
     * waiting for the next visit, and keep the traded item selected.
     */
    private async refreshStockIfChanged(selectedId: string) {
        if (!this.itemGrid || !this.planetData) return;
        const before = this.itemGrid.itemIds.join(',');
        const next = await this.makeOutfitsGrid();
        if (next.itemIds.join(',') === before) return;
        await this.refreshGrid(next);
        this.itemGrid.selectId(selectedId);
    }

    private async sellOutfit(quantity = 1) {
        if (this.combatBusy) return;
        const outfit = this.itemGrid?.selection;
        if (!outfit) {
            return;
        }
        // EV Nova Bible: flag 0x0008 means this item can't be sold.
        if (outfit.flags && (outfit.flags & 0x0008) !== 0) {
            this.setFeedback('This item cannot be sold.');
            console.warn(`Outfit ${outfit.id} cannot be sold.`);
            return;
        }
        const id = outfit.id;
        let soldCount = 0;
        this.combatBusy = true;
        try {
        this.setFeedback('');
        for (let q = 0; q < quantity; q++) {
            const currentCount = this.getOutfitCount(id);
            if (currentCount <= 0) {
                if (q === 0) {
                    this.setFeedback('None installed to sell.');
                }
                break;
            }
            if (!this.playerState) {
                this.setFeedback('Cannot sell right now.');
                console.warn('Cannot sell outfit without player state.');
                break;
            }
            if (this.playerState.combatResources?.ammo[id] !== undefined) {
                try {
                    await combatShopTransaction(this.playerState, this.planetData!.id, 'sell', id, this.outfits);
                } catch (error) {
                    this.syncCombatAmmo();
                    this.setFeedback('Ammo sale rejected.');
                    console.warn('Ammo sale rejected', error);
                    break;
                }
            } else {
                this.playerState.credits += Math.floor(Math.max(0, outfit.price) * 0.25);
            }
            this.setOutfitCount(id, this.playerState.combatResources?.ammo[id] ?? currentCount - 1);
            await this.runOutfitSetExpression(outfit.onSell, outfit);
            soldCount++;
        }
        } finally {
            this.combatBusy = false;
        }
        if (soldCount > 0) {
            this.setFeedback('');
            this.playUiSound('nova:151');
            this.itemGrid?.setCounts(this.outfits);
            this.updateCreditsText();
            this.setFreeMassText();
            this.onUpdateOutfits?.(this.currentOutfitsState());
            await this.refreshStockIfChanged(id);
        }
    }

    private async refillAmmo() {
        if (this.combatBusy || !this.playerState || !this.planetData) return;
        const ammoResources = this.playerState.combatResources?.ammo;
        if (!ammoResources) return;

        let boughtAny = false;
        for (const [ammoId, count] of Object.entries(ammoResources)) {
            let outfit = this.outfitDataMap.get(ammoId);
            if (!outfit) {
                try {
                    outfit = await this.gameData.data.Outfit.get(ammoId);
                } catch {
                    continue;
                }
            }
            if (!outfit) continue;
            const max = outfit.max ?? 1;
            let currentCount = this.getOutfitCount(ammoId) || count;
            if (max <= 0 || currentCount >= max) continue;
            if (!isPurchaseAvailable(outfit, this.planetData, this.playerState,
                this.outfits, await this.contribute())) continue;

            const needed = max - currentCount;
            for (let i = 0; i < needed; i++) {
                if (this.playerState.credits < outfit.price) break;
                const mass = outfit.physics.freeMass ?? 0;
                if (mass > 0 && mass > this.getAvailableMass()) break;
                this.combatBusy = true;
                try {
                    await combatShopTransaction(this.playerState, this.planetData.id, 'buy', outfit.id, this.outfits);
                    currentCount++;
                    this.setOutfitCount(ammoId, this.playerState.combatResources?.ammo[ammoId] ?? currentCount);
                    boughtAny = true;
                } catch (error) {
                    this.syncCombatAmmo();
                    console.warn('Refill ammo rejected', error);
                    break;
                } finally {
                    this.combatBusy = false;
                }
            }
        }
        if (boughtAny) {
            this.playUiSound('nova:150');
            this.itemGrid?.setCounts(this.outfits);
            this.updateCreditsText();
            this.setFreeMassText();
            this.onUpdateOutfits?.(this.currentOutfitsState());
        }
    }

    private playUiSound(id: string) {
        void this.gameData.data.Sound?.get(id).then(sound => {
            sound.play({ volume: 0.8 });
        }).catch(() => {});
    }

    private syncCombatAmmo(): void {
        for (const [id, count] of Object.entries(this.playerState?.combatResources?.ammo ?? {})) {
            if (count === 0) this.outfits.delete(id);
            else this.outfits.set(id, count);
        }
        this.itemGrid?.setCounts(this.outfits);
        this.updateCreditsText();
        this.setFreeMassText();
    }

    private setOutfitSelected(outfitTile: ItemTile<OutfitData> | undefined) {
        // Set Picture
        this.pictContainer.children.length = 0;
        this.text.description.text = "";
        this.text.price.text = "";
        this.setFeedback("");
        this.text.mass.visible = false;
        this.text.itemMass.visible = false;
        this.text.availableMass.visible = false;
        this.text.freeMass.visible = false;

        if (!outfitTile) {
            return;
        }

        if (outfitTile.largePict) {
            this.pictContainer.addChild(outfitTile.largePict);
        }

        // Set Description
        this.text.description.text = formatShopItemDescription(
            outfitTile.item.desc,
            outfitTile.item.id,
            this.playerState?.gameMode === 'conquest'
                || this.playerState?.gameMode === 'sandbox',
        );

        // Set price text
        this.text.price.text = formatPrice(outfitTile.item.price);
        this.updateCreditsText();

        const itemMass = outfitTile.item.physics.freeMass ?? 0;
        this.text.mass.text = itemMass < 0
            ? `+${Math.abs(itemMass)} tons`
            : `${itemMass} tons`;
        this.setFreeMassText();
        this.text.mass.visible = true;
        this.text.itemMass.visible = true;
        this.text.availableMass.visible = Boolean(this.shipData);
        this.text.freeMass.visible = Boolean(this.shipData);
    }

    private getUsedOutfitMass(): number {
        let total = 0;
        for (const [id, count] of this.outfits) {
            if (count <= 0) continue;
            const data = this.outfitDataMap.get(id);
            if (data?.physics?.freeMass) {
                total += data.physics.freeMass * count;
            }
        }
        return total;
    }

    private getAvailableMass(): number {
        const baseMass = this.shipData?.physics?.freeMass ?? 0;
        return Math.max(0, baseMass - this.getUsedOutfitMass());
    }

    private setFreeMassText() {
        this.text.freeMass.text = formatMass(this.getAvailableMass());
    }

    private updateCreditsText() {
        this.text.count.text = formatCredits(this.playerState?.credits ?? 0);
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

function addCommas(p: number) {
    return p.toLocaleString();
}

export function formatPrice(p: number) {
    var mil = 1000000;
    if (p >= mil) {
        var modmil = String(p % mil).substring(0, 3);
        modmil += "0".repeat(3 - modmil.length);
        return addCommas(Math.floor(p / mil)) + "." + modmil + "M cr";
    }
    else {
        return addCommas(p) + " cr";
    }
};

function formatCredits(credits: number) {
    return formatPrice(Math.max(0, Math.floor(credits)));
}

function formatMass(m: number) {
    return m.toLocaleString() + " tons";
};

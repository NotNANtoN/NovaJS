import { ShipData } from 'novadatainterface/ShipData';
import { Entity } from 'nova_ecs/entity';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import * as PIXI from 'pixi.js';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import {
    computeShipHangarDiscount,
    getHangarDiscountHintForShip,
    removePlanetHangarTons,
} from '../nova_plugin/conquest_cargo';
import { isArenaMode } from '../nova_plugin/conquest_config';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { loadFleetCargoCapacity } from '../nova_plugin/escort_terms';
import {
    FireIntentComponent,
    FireLogComponent,
    FireSyncLocalStateComponent,
    getFireSyncLocalState,
} from '../nova_plugin/fire_sync';
import { makeShip } from '../nova_plugin/make_ship';
import { computeOutfitFuelCapacity } from '../nova_plugin/fuel';
import { OutfitsState, OutfitsStateComponent, outfitsStateFromRecord } from '../nova_plugin/outfit_plugin';
import { isVellosPersistentLicenseId } from '../nova_plugin/vellos_disciplines';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlayerStateComponent, setCargoCapacity } from '../nova_plugin/player_state';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import { isPurchaseAvailable } from './availability';
import { Button } from './button';
import { ItemGrid, ItemTile } from './item_grid';
import { FONT, formatPrice } from './outfitter';
import { ShopMenuBase } from './shop_menu_base';
import { runShopSetExpression } from './shop_ncb';
import { shipyardInfoPictId } from './shipyard_info_content';
import { ShipyardInfoDialog } from './shipyard_info_dialog';

/**
 * Flags3 0x4000: when a ship with this flag is available for sale, it hides
 * higher-numbered ships sharing the same DispWeight.
 */
function filterExclusiveDisplayWeights(ships: readonly ShipData[]): ShipData[] {
    const exclusiveWeights = new Set<number>();
    for (const ship of ships) {
        if (ship.flags3 && (ship.flags3 & 0x4000) !== 0) {
            exclusiveWeights.add(ship.displayWeight);
        }
    }
    if (exclusiveWeights.size === 0) {
        return [...ships];
    }
    const seen = new Set<number>();
    return ships.filter(ship => {
        if (!exclusiveWeights.has(ship.displayWeight)) return true;
        if (seen.has(ship.displayWeight)) return false;
        seen.add(ship.displayWeight);
        return true;
    });
}

export class Shipyard extends ShopMenuBase<Entity, ShipData> {
    private readonly infoDialog: ShipyardInfoDialog;
    private infoOpen = false;
    private readonly text = {
        description: new PIXI.Text({ text: '', style: FONT.normal }),
        itemPrice: new PIXI.Text({ text: 'Price:', style: FONT.normal }),
        price: new PIXI.Text({ text: '', style: FONT.normal }),
        credits: new PIXI.Text({ text: 'Credits:', style: FONT.normal }),
        creditAmount: new PIXI.Text({ text: '', style: FONT.normal }),
        tradeIn: new PIXI.Text({ text: 'Trade-In:', style: FONT.normal }),
        tradeInAmount: new PIXI.Text({ text: '', style: FONT.normal }),
        feedback: new PIXI.Text({ text: '', style: FONT.feedback }),
    };

    constructor(gameData: GameData, controlEvents: Observable<ControlEvent>) {
        super(gameData, controlEvents);
        this.infoDialog = new ShipyardInfoDialog(gameData, controlEvents);
        const buttons = {
            info: new Button(gameData, 'Info', 63, { x: -129, y: 128 }),
            buy: new Button(gameData, 'Buy Ship', 83, { x: -17, y: 128 }),
            done: new Button(gameData, 'Done', 83, { x: 98, y: 128 }),
        };
        this.addButtons(buttons);
        buttons.info.click.subscribe(() => void this.showInfo());
        buttons.buy.click.subscribe(() => void this.buyShip());
        buttons.done.click.subscribe(() => this.done());

        this.placeTexts([
            [this.text.description, -27, -150],
            [this.text.itemPrice, 234, 58],
            [this.text.price, 300, 58],
            [this.text.credits, 234, 70],
            [this.text.creditAmount, 300, 70],
            [this.text.tradeIn, 234, 82],
            [this.text.tradeInAmount, 300, 82],
            [this.text.feedback, -140, 158],
        ]);
    }

    protected override shopControls() {
        return {
            buy: () => void this.buyShip(),
            properties: () => void this.showInfo(),
        };
    }

    protected override currentOutfitsForContribute(): OutfitsState | undefined {
        return this.input?.components?.get(OutfitsStateComponent);
    }

    override async show(input: Entity): Promise<Entity> {
        await this.buildPromise;
        this.text.feedback.text = '';
        this.setInput(input);
        this.refreshPromise = this.refreshGrid();
        await this.refreshPromise;
        return super.show(input);
    }

    protected override async makeItemsGrid(): Promise<ItemGrid<ShipData>> {
        if (!this.planetData) {
            return new ItemGrid<ShipData>(this.gameData, []);
        }
        const ids = (await this.gameData.ids).Ship;
        const allShips = await Promise.all(ids.map(id =>
            this.gameData.data.Ship.get(id, 100)));
        const contribute = await this.contribute();
        const outfits = this.currentOutfitsForContribute();
        const available = filterExclusiveDisplayWeights(
            allShips.filter(ship => isPurchaseAvailable(
                ship,
                this.planetData!,
                this.playerState,
                outfits,
                contribute,
            )),
        );
        available.sort((a, b) => b.displayWeight - a.displayWeight);
        for (const ship of available) {
            if (ship.pict) {
                void this.gameData.textureFromPictAsync(ship.pict, 90).catch(() => {});
            }
        }
        return new ItemGrid(this.gameData, available);
    }

    private async showInfo() {
        if (this.infoOpen) {
            return;
        }
        let selection = this.itemGrid?.selection;
        if (!selection && this.itemGrid && this.itemGrid.itemCount > 0) {
            this.itemGrid.selectionIndex = 0;
            selection = this.itemGrid.selection;
        }
        if (!selection) {
            return;
        }
        this.infoOpen = true;
        this.suspendControls();
        this.container.addChild(this.infoDialog.container);
        try {
            await this.infoDialog.show(selection, {
                playerState: this.playerState,
                planetId: this.planetData?.id,
                ships: this.itemGrid?.allItems,
                onSelectShip: (ship) => {
                    this.itemGrid?.selectId(ship.id);
                },
            });
        } catch (error) {
            console.warn('Failed to display shipyard info dialog', error);
        } finally {
            this.infoOpen = false;
            this.container.removeChild(this.infoDialog.container);
            this.resumeControls();
        }
    }

    private getActiveShipDiscount(ship: ShipData) {
        if (!this.playerState || !this.planetData || !isArenaMode(this.playerState)) {
            return undefined;
        }
        return computeShipHangarDiscount(
            ship,
            this.playerState.planetHangar,
            this.planetData.id,
            this.getCurrentTradeInValue(),
        );
    }

    protected override onItemSelected(shipTile: ItemTile<ShipData> | undefined) {
        if (this.container.destroyed) return;
        this.setTilePicture(shipTile);
        this.text.description.text = '';
        this.text.price.text = '';
        this.text.itemPrice.text = 'Price:';
        this.text.itemPrice.style.fill = 0xffffff;
        this.text.price.style.fill = 0xffffff;
        this.text.feedback.text = '';
        if (!shipTile) {
            return;
        }
        const infoPictId = shipyardInfoPictId(shipTile.item);
        if (infoPictId) {
            void this.gameData.textureFromPictAsync(infoPictId, 20).catch(() => {});
        }
        const discount = this.getActiveShipDiscount(shipTile.item);
        const hint = isArenaMode(this.playerState)
            ? getHangarDiscountHintForShip(
                shipTile.item,
                this.playerState?.planetHangar,
                this.planetData?.id,
                this.getCurrentTradeInValue(),
            )
            : undefined;
        const baseDesc = this.formatItemDescription(shipTile.item);
        this.text.description.text = hint
            ? `${hint.summary}\n${hint.active ? `Saves ${formatPrice(hint.savedCredits)}\n` : ''}\n${baseDesc}`
            : baseDesc;
        const displayPrice = discount ? discount.discountedPrice : Math.max(0, Math.floor(shipTile.item.cost));
        this.text.price.style.fill = discount ? 0xe8df7a : 0xffffff;
        this.text.price.text = formatPrice(displayPrice);
        this.text.itemPrice.text = discount ? `-${discount.discountPercent}%:` : 'Price:';
        this.text.itemPrice.style.fill = discount ? 0xe8df7a : 0xffffff;
        this.updateCreditsText();
    }

    private getCurrentTradeInValue(): number {
        const currentShip = this.input?.components?.get(ShipDataComponent);
        return currentShip ? calculateTradeInValue(currentShip.cost) : 0;
    }

    private async buyShip() {
        const selection = this.combatBusy ? undefined : this.itemGrid?.selection;
        if (!selection) return;
        if (!this.playerState) {
            this.text.feedback.text = 'Cannot purchase right now.';
            console.warn('Cannot buy ship without player state.');
            return;
        }
        let purchased = false;
        let multiplayerData = this.input.components.get(MultiplayerData);
        let previousOutfits: OutfitsState | undefined;
        await this.withCombatLock(async () => {
            this.text.feedback.text = '';
            previousOutfits = this.currentOutfitsForContribute();
            if (this.planetData && !isPurchaseAvailable(
                selection, this.planetData, this.playerState!, previousOutfits, await this.contribute(),
            )) {
                this.text.feedback.text = 'Not sold at this shipyard.';
                console.warn(`Ship ${selection.id} is not available here.`);
                return;
            }
            const previousShip = this.input.components.get(ShipDataComponent);
            multiplayerData = this.input.components.get(MultiplayerData);
            if (!multiplayerData) {
                this.text.feedback.text = 'Cannot purchase right now.';
                console.warn('Missing multiplayer data for prior ship.');
                return;
            }

            const discount = this.getActiveShipDiscount(selection);
            const effectiveCost = discount ? discount.discountedPrice : Math.max(0, Math.floor(selection.cost));
            const netCost = Math.max(0, effectiveCost - this.getCurrentTradeInValue());
            if (this.playerState!.credits < netCost) {
                this.text.feedback.text = `Not enough credits (needs ${formatPrice(netCost)} after trade-in).`;
                console.warn(`Not enough credits to buy ship ${selection.id} (requires ${netCost} after trade-in)`);
                return;
            }
            let receiptCargoCapacity: number | undefined;
            if (this.playerState!.combatResources) {
                const tx = await this.executeCombatShopTransaction(
                    'ship', selection.id, previousOutfits, 'Ship purchase rejected',
                );
                if (!tx.ok) {
                    this.text.feedback.text = 'Ship purchase rejected.';
                    return;
                }
                receiptCargoCapacity = tx.result?.cargoCapacity;
            } else {
                this.playerState!.credits -= netCost;
                if (discount && this.playerState!.planetHangar && this.planetData) {
                    removePlanetHangarTons(
                        this.playerState!.planetHangar,
                        this.planetData.id,
                        discount.material,
                        discount.tonsRequired,
                    );
                }
                const stockEntries: Array<[string, number]> = Object.entries(selection.outfits);
                if (selection.id === 'nova:175') {
                    const stockMap = new Map<string, number>(stockEntries);
                    stockMap.set('nova:224', Math.max(stockMap.get('nova:224') ?? 0, 1));
                    stockMap.set('nova:336', Math.max(stockMap.get('nova:336') ?? 0, 1));
                    stockMap.set('nova:226', Math.max(stockMap.get('nova:226') ?? 0, 3));
                    stockEntries.length = 0;
                    stockEntries.push(...stockMap.entries());
                }
                const loadedStockOutfits = await Promise.all(
                    stockEntries.map(async ([id, count]) => [
                        await this.gameData.data.Outfit.get(id).catch(() => undefined),
                        count,
                    ] as const),
                );
                const nextFuelCapacity = computeOutfitFuelCapacity(selection, loadedStockOutfits, {
                    fallbackShipId: selection.id,
                });
                this.playerState!.fuel = Math.max(this.playerState!.fuel ?? 0, nextFuelCapacity);
            }
            const destination = this.planetData ? { initialPlanetId: this.planetData.id } : undefined;
            // shïp OnRetire belongs to the hull being traded in; OnPurchase to the new one.
            await runShopSetExpression({
                gameData: this.gameData,
                state: this.playerState!,
                expression: previousShip?.onRetire,
                destination,
            });
            this.playerState!.shipId = selection.id;
            if (receiptCargoCapacity === undefined) {
                const fleetCap = await loadFleetCargoCapacity(
                    selection,
                    Object.entries(selection.outfits),
                    this.playerState!.escorts,
                    this.gameData,
                );
                setCargoCapacity(this.playerState!, fleetCap);
            }
            await runShopSetExpression({
                gameData: this.gameData,
                state: this.playerState!,
                expression: selection.onPurchase,
                destination,
            });
            purchased = true;
        });

        if (!purchased || !multiplayerData) {
            return;
        }

        const previousFireSync = getFireSyncLocalState(
            this.input,
            this.input.components.get(FireIntentComponent),
            this.input.components.get(FireLogComponent),
        );
        this.input = makeShip(selection);
        this.input.components.set(FireSyncLocalStateComponent, previousFireSync);
        this.input.components.set(ShipDataComponent, selection);
        this.input.components.set(PlayerShipSelector, undefined);
        this.input.components.set(MultiplayerData, multiplayerData);
        this.input.components.set(PlayerStateComponent, this.playerState);

        // Initialize stock outfits, carrying over persistent Vell-os licenses
        // and granting the Javelin's full T1/T0 weave.
        const baseOutfits = outfitsStateFromRecord(selection.outfits);
        for (const [id, val] of previousOutfits ?? []) {
            if (isVellosPersistentLicenseId(id) && val.count > 0) {
                baseOutfits.set(id, { count: val.count });
            }
        }
        if (selection.id === 'nova:175') {
            baseOutfits.set('nova:224', { count: 1 }); // Winter Tempest
            baseOutfits.set('nova:336', { count: 1 }); // Vell-os T1 Strength
            baseOutfits.set('nova:226', { count: 3 }); // 3x Dart escorts for Create Dart bay
        }
        this.input.components.set(OutfitsStateComponent, baseOutfits);
        (globalThis as typeof globalThis & { myShip?: Entity }).myShip = this.input;
        this.text.feedback.text = '';
        this.updateCreditsText();
        this.playUiSound('nova:150');
        this.playUiSound('nova:390');
    }

    protected override updateCreditsText() {
        this.text.creditAmount.text = formatPrice(
            Math.max(0, Math.floor(this.playerState?.credits ?? 0)));
        this.text.tradeInAmount.text = formatPrice(this.getCurrentTradeInValue());
    }

    override destroy(): void {
        this.infoDialog.destroy();
        super.destroy();
    }
}

export function calculateTradeInValue(cost: number): number {
    return Math.max(0, Math.floor(cost * 0.8));
}

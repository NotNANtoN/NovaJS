import { ShipData } from 'novadatainterface/ShipData';
import { Entity } from 'nova_ecs/entity';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import * as PIXI from 'pixi.js';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { makeShip } from '../nova_plugin/make_ship';
import { combatShopTransaction } from '../nova_plugin/combat_resources';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import {
    PlayerState,
    PlayerStateComponent,
    setCargoCapacity,
} from '../nova_plugin/player_state';
import { Button } from './button';
import { ItemGrid, ItemTile } from './item_grid';
import { Menu } from './menu';
import { FONT, formatPrice } from './outfitter';
import { formatShopItemDescription, isPurchaseAvailable } from './availability';
import { PlanetData } from 'novadatainterface/PlanetData';
import { ShipyardInfoDialog } from './shipyard_info_dialog';
import { shipyardInfoPictId } from './shipyard_info_content';
import { OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import {
    FireIntentComponent,
    FireLogComponent,
    FireSyncLocalStateComponent,
    getFireSyncLocalState,
} from '../nova_plugin/fire_sync';
import { Bits64 } from '../nova_plugin/contribute';
import { contributeForPlayer } from './player_contribute_context';
import { runShopSetExpression } from './shop_ncb';
import { plainSnapshot } from 'nova_ecs/draft_snapshot';


export class Shipyard extends Menu<Entity> {
    private pictContainer = new PIXI.Container();
    itemGrid?: ItemGrid<ShipData>;
    private readonly infoDialog: ShipyardInfoDialog;
    private text = {
        description: new PIXI.Text({ text: "", style: FONT.normal }),
        itemPrice: new PIXI.Text({ text: "Price:", style: FONT.normal }),
        price: new PIXI.Text({ text: "", style: FONT.normal }),
        credits: new PIXI.Text({ text: "Credits:", style: FONT.normal }),
        creditAmount: new PIXI.Text({ text: "", style: FONT.normal }),
        tradeIn: new PIXI.Text({ text: "Trade-In:", style: FONT.normal }),
        tradeInAmount: new PIXI.Text({ text: "", style: FONT.normal }),
    }
    private playerState?: PlayerState;
    private planetData?: PlanetData;
    private refreshPromise?: Promise<void>;
    private combatBusy = false;

    protected override done() {
        if (!this.combatBusy) super.done();
    }

    constructor(gameData: GameData,
        controlEvents: Observable<ControlEvent>) {
        super(gameData, "nova:8502", controlEvents);
        this.infoDialog = new ShipyardInfoDialog(gameData, controlEvents);
        const buttons = {
            info: new Button(gameData, "Info", 63, { x: -129, y: 128 }),
            buy: new Button(gameData, "Buy Ship", 83, { x: -17, y: 128 }),
            done: new Button(gameData, "Done", 83, { x: 98, y: 128 }),
        };
        this.addButtons(buttons);

        buttons.info.click.subscribe(() => this.showInfo());
        buttons.buy.click.subscribe(this.buyShip.bind(this));
        buttons.done.click.subscribe(this.done.bind(this));

        this.text.description.position.x = -27;
        this.text.description.position.y = -150;
        this.container.addChild(this.text.description);
        this.text.itemPrice.position.x = 234;
        this.text.itemPrice.position.y = 58;
        this.text.price.position.x = 300;
        this.text.price.position.y = 58;
        this.text.credits.position.x = 234;
        this.text.credits.position.y = 70;
        this.text.creditAmount.position.x = 300;
        this.text.creditAmount.position.y = 70;
        this.container.addChild(this.text.itemPrice);
        this.container.addChild(this.text.price);
        this.container.addChild(this.text.credits);
        this.container.addChild(this.text.creditAmount);
        this.text.tradeIn.position.x = 234;
        this.text.tradeIn.position.y = 82;
        this.text.tradeInAmount.position.x = 300;
        this.text.tradeInAmount.position.y = 82;
        this.container.addChild(this.text.tradeIn);
        this.container.addChild(this.text.tradeInAmount);
        this.pictContainer.position.x = 174;
        this.pictContainer.position.y = -152.5;
        this.container.addChild(this.pictContainer);
    }

    protected override async build() {
        await super.build();
        const itemGrid = await this.makeShipsGrid();
        this.itemGrid = itemGrid;
        this.container.addChild(itemGrid.container);

        this.itemGrid.drawGrid();
        this.itemGrid.container.position.x = -373;
        this.itemGrid.container.position.y = -153;
        this.itemGrid.activeTile.subscribe(this.setShipSelected.bind(this));

        this.controls.controls = {
            left: () => itemGrid.left(),
            right: () => itemGrid.right(),
            up: () => itemGrid.up(),
            down: () => itemGrid.down(),
            buy: this.buyShip.bind(this),
            properties: () => this.showInfo(),
            depart: this.done.bind(this),
        };
    }

    setPlayerState(playerState: PlayerState | undefined) {
        this.playerState = playerState;
        this.updateCreditsText();
        this.refreshPromise = this.refreshGrid();
    }

    setPlanetData(planetData: PlanetData | undefined) {
        this.planetData = planetData;
        this.refreshPromise = this.refreshGrid();
    }

    private contribute(): Promise<Bits64 | undefined> {
        if (!this.playerState) {
            return Promise.resolve(undefined);
        }
        return contributeForPlayer(this.gameData, this.playerState,
            plainSnapshot(this.input?.components.get(OutfitsStateComponent)));
    }

    override async show(input: Entity): Promise<Entity> {
        await this.buildPromise;
        this.setInput(input);
        this.refreshPromise = this.refreshGrid();
        await this.refreshPromise;
        return super.show(input);
    }

    private currentOutfits(): Map<string, { count: number }> | undefined {
        return plainSnapshot(this.input?.components?.get(OutfitsStateComponent));
    }

    private async makeShipsGrid() {
        if (!this.planetData) {
            return new ItemGrid<ShipData>(this.gameData, []);
        }
        const ids = (await this.gameData.ids).Ship;
        let ships = await Promise.all(ids.map(id =>
            this.gameData.data.Ship.get(id, 100)));
        const contribute = await this.contribute();
        const outfits = this.currentOutfits();
        if (this.planetData) {
            ships = ships.filter(ship => isPurchaseAvailable(
                ship,
                this.planetData!,
                this.playerState,
                outfits,
                contribute,
            ));
            // Flags3 0x4000: When this ship is available for sale, it prevents
            // all higher-numbered ship types with equal DispWeight from being
            // made available for sale at the same time.
            const exclusiveWeights = new Set<number>();
            for (const ship of ships) {
                if (ship.flags3 && (ship.flags3 & 0x4000) !== 0) {
                    exclusiveWeights.add(ship.displayWeight);
                }
            }
            if (exclusiveWeights.size > 0) {
                const kept: ShipData[] = [];
                const seenWeights = new Set<number>();
                for (const ship of ships) {
                    if (exclusiveWeights.has(ship.displayWeight)) {
                        if (seenWeights.has(ship.displayWeight)) {
                            continue;
                        }
                        seenWeights.add(ship.displayWeight);
                    }
                    kept.push(ship);
                }
                ships = kept;
            }
        }
        ships.sort((a, b) => b.displayWeight - a.displayWeight);
        for (const ship of ships) {
            if (ship.pict) {
                void this.gameData.textureFromPictAsync(ship.pict, 90).catch(() => {});
            }
        }
        const itemGrid = new ItemGrid(this.gameData, ships);
        return itemGrid;
    }

    private async refreshGrid() {
        // The grid is built asynchronously, so the planet can arrive first.
        // Waiting keeps that case from leaving the unfiltered initial grid up.
        await this.buildPromise;
        if (!this.itemGrid || !this.planetData) {
            return;
        }
        const itemGrid = await this.makeShipsGrid();
        this.container.removeChild(this.itemGrid.container);
        this.itemGrid = itemGrid;
        this.container.addChild(itemGrid.container);
        itemGrid.drawGrid();
        itemGrid.container.position.x = -373;
        itemGrid.container.position.y = -153;
        itemGrid.activeTile.subscribe(this.setShipSelected.bind(this));
        this.controls.controls = {
            left: () => itemGrid.left(),
            right: () => itemGrid.right(),
            up: () => itemGrid.up(),
            down: () => itemGrid.down(),
            buy: this.buyShip.bind(this),
            properties: () => this.showInfo(),
            depart: this.done.bind(this),
        };
    }

    private async showInfo() {
        let selection = this.itemGrid?.selection;
        if (!selection && this.itemGrid && this.itemGrid.itemCount > 0) {
            this.itemGrid.selectionIndex = 0;
            selection = this.itemGrid.selection;
        }
        if (!selection) {
            return;
        }
        this.suspendControls();
        this.container.addChild(this.infoDialog.container);
        try {
            await this.infoDialog.show(selection);
        } catch (error) {
            console.warn('Failed to display shipyard info dialog', error);
        } finally {
            this.container.removeChild(this.infoDialog.container);
            this.resumeControls();
        }
    }

    private setShipSelected(shipTile: ItemTile<ShipData> | undefined) {
        this.pictContainer.children.length = 0;
        if (!shipTile) {
            return;
        }

        if (shipTile.largePict) {
            this.pictContainer.addChild(shipTile.largePict);
        }
        const infoPictId = shipyardInfoPictId(shipTile.item);
        if (infoPictId) {
            void this.gameData.textureFromPictAsync(infoPictId, 20).catch(() => {});
        }

        // Set Description
        this.text.description.text = formatShopItemDescription(
            shipTile.item.desc,
            shipTile.item.id,
            this.playerState?.gameMode === 'conquest'
                || this.playerState?.gameMode === 'sandbox',
        );
        this.text.price.text = formatPrice(
            Math.max(0, Math.floor(shipTile.item.cost)));
        this.updateCreditsText();
    }

    private getCurrentTradeInValue(): number {
        const currentShip = this.input?.components?.get(ShipDataComponent);
        if (!currentShip) {
            return 0;
        }
        return calculateTradeInValue(currentShip.cost);
    }

    private async buyShip() {
        if (this.combatBusy) return;
        const selection = this.itemGrid?.selection;
        if (!selection) {
            return;
        }
        if (!this.playerState) {
            console.warn('Cannot buy ship without player state.');
            return;
        }
        const previousOutfits = this.currentOutfits();
        if (this.planetData && !isPurchaseAvailable(
            selection,
            this.planetData,
            this.playerState,
            previousOutfits,
            await this.contribute(),
        )) {
            console.warn(`Ship ${selection.id} is not available here.`);
            return;
        }
        const previousShip = this.input.components.get(ShipDataComponent);
        const multiplayerData = this.input.components.get(MultiplayerData);
        if (!multiplayerData) {
            console.warn('Missing multiplayer data for prior ship.');
            return;
        }

        const cost = Math.max(0, Math.floor(selection.cost));
        const tradeIn = this.getCurrentTradeInValue();
        const netCost = Math.max(0, cost - tradeIn);

        if (this.playerState.credits < netCost) {
            console.warn(`Not enough credits to buy ship ${selection.id} (requires ${netCost} after trade-in)`);
            return;
        }
        if (this.playerState.combatResources) {
            this.combatBusy = true;
            try {
                await combatShopTransaction(
                    this.playerState,
                    this.planetData!.id,
                    'ship',
                    selection.id,
                    previousOutfits,
                );
            } catch (error) {
                console.warn('Ship purchase rejected', error);
                return;
            } finally { this.combatBusy = false; }
        } else {
            this.playerState.credits -= netCost;
            this.playerState.fuel = Math.max(
                this.playerState.fuel ?? 0,
                selection.fuelCapacity ?? 0,
            );
        }
        this.combatBusy = true;
        try {
            // shïp OnRetire belongs to the hull being traded in; OnPurchase to
            // the new one. Both run after the server approved the purchase,
            // so neither asks for a hull grant.
            await runShopSetExpression({
                gameData: this.gameData,
                state: this.playerState,
                expression: previousShip?.onRetire,
                destination: this.planetData
                    ? { initialPlanetId: this.planetData.id } : undefined,
            });
            this.playerState.shipId = selection.id;
            setCargoCapacity(this.playerState, selection.cargoCapacity);
            await runShopSetExpression({
                gameData: this.gameData,
                state: this.playerState,
                expression: selection.onPurchase,
                destination: this.planetData
                    ? { initialPlanetId: this.planetData.id } : undefined,
            });
        } finally { this.combatBusy = false; }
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
        // Initialize stock outfits immediately on the new hull, carrying over
        // any persistent Vell-os attunement licenses and granting the Javelin's
        // full T1/T0 weave (Winter Tempest, T1 Mind Boost, 3x Dart).
        const carriedLicenses = previousOutfits
            ? [...previousOutfits.entries()]
                .filter(([id, val]) => id.startsWith('conquest:vellos_') && val.count > 0)
            : [];
        const baseOutfits = new Map<string, { count: number }>(
            Object.entries(selection.outfits ?? {}).map(([id, count]) => [id, { count }]),
        );
        for (const [id, val] of carriedLicenses) {
            baseOutfits.set(id, { count: val.count });
        }
        if (selection.id === 'nova:175') {
            baseOutfits.set('nova:224', { count: 1 }); // Winter Tempest
            baseOutfits.set('nova:336', { count: 1 }); // Vell-os T1 Strength
            baseOutfits.set('nova:226', { count: 3 }); // 3x Dart escorts for Create Dart bay
        }
        this.input.components.set(OutfitsStateComponent, baseOutfits);
        // For convenience
        (window as any).myShip = this.input;
        this.updateCreditsText();
        this.playUiSound('nova:150');
        this.playUiSound('nova:390');
    }

    private playUiSound(id: string) {
        void this.gameData.data.Sound?.get(id).then(sound => {
            sound.play({ volume: 0.8 });
        }).catch(() => {});
    }

    private updateCreditsText() {
        this.text.creditAmount.text = formatPrice(
            Math.max(0, Math.floor(this.playerState?.credits ?? 0)));
        this.text.tradeInAmount.text = formatPrice(this.getCurrentTradeInValue());
    }
}

export function calculateTradeInValue(cost: number): number {
    return Math.max(0, Math.floor(cost * 0.8));
}

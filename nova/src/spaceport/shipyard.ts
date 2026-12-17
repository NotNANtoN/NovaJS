import { ShipData } from 'novadatainterface/ShipData';
import { plainSnapshot } from 'nova_ecs/draft_snapshot';
import { Entity } from 'nova_ecs/entity';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import {
    FireIntentComponent,
    FireLogComponent,
    FireSyncLocalStateComponent,
    getFireSyncLocalState,
} from '../nova_plugin/fire_sync';
import { makeShip } from '../nova_plugin/make_ship';
import { OutfitsState, OutfitsStateComponent, outfitsStateFromRecord } from '../nova_plugin/outfit_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlayerStateComponent, setCargoCapacity } from '../nova_plugin/player_state';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import { el, makeUiButton } from '../ui/dom_ui';
import { isPurchaseAvailable } from './availability';
import { formatPrice } from './outfitter';
import { ShopMenuBase } from './shop_menu_base';
import { runShopSetExpression } from './shop_ncb';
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
    private infoDialogOpen = false;
    private infoBtn?: HTMLButtonElement;
    private buyBtn?: HTMLButtonElement;

    constructor(gameData: GameData, controlEvents: Observable<ControlEvent>) {
        super(gameData, controlEvents, {
            title: 'Shipyard',
            subtitle: 'Inspect hulls and trade in your current vessel',
            testId: 'shipyard',
        });
        this.infoDialog = new ShipyardInfoDialog(gameData, controlEvents);
        this.buildShipyardFooter();
    }

    private buildShipyardFooter(): void {
        if (!this.footerEl) return;
        this.infoBtn = makeUiButton('Info', {
            variant: 'secondary',
            testId: 'shipyard-info-btn',
            onClick: () => void this.showInfo(),
        });
        this.buyBtn = makeUiButton('Buy Ship', {
            testId: 'shipyard-buy-btn',
            onClick: () => void this.buyShip(),
        });
        const doneBtn = makeUiButton('Done', {
            variant: 'secondary',
            testId: 'shipyard-done-btn',
            onClick: () => this.done(),
        });
        doneBtn.dataset.autofocus = 'true';
        this.footerEl.append(
            this.infoBtn,
            this.buyBtn,
            el('div', { className: 'nova-ui-footer-spacer' }),
            doneBtn,
        );
    }

    protected override shopControls() {
        return {
            buy: () => void this.buyShip(),
            properties: () => void this.showInfo(),
        };
    }

    protected override currentOutfitsForContribute(): OutfitsState | undefined {
        return plainSnapshot(this.input?.components?.get(OutfitsStateComponent));
    }

    override async show(input: Entity): Promise<Entity> {
        await this.buildPromise;
        this.setInput(input);
        this.setStatus('');
        this.refreshPromise = this.refreshGrid();
        await this.refreshPromise;
        return super.show(input);
    }

    protected override async loadItems(): Promise<ShipData[]> {
        if (!this.planetData) {
            return [];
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
        return available;
    }

    private async showInfo() {
        if (this.infoDialogOpen) return;
        let selection = this.selection;
        if (!selection && this.itemCount > 0) {
            this.selectIndex(0);
            selection = this.selection;
        }
        if (!selection) {
            return;
        }
        this.infoDialogOpen = true;
        this.suspendControls();
        try {
            await this.infoDialog.show(selection);
        } catch (error) {
            console.warn('Failed to display shipyard info dialog', error);
        } finally {
            this.infoDialogOpen = false;
            if (this.container.visible) {
                this.resumeControls();
            }
        }
    }

    protected override onItemSelected(ship: ShipData | undefined) {
        this.setPreviewPicture(ship?.pict, ship?.name ?? 'Ship');
        this.setStatus('');
        if (this.descriptionEl) {
            this.descriptionEl.textContent = ship
                ? `${ship.name}\n\n${this.formatItemDescription(ship)}`
                : '';
        }
        if (this.infoBtn) this.infoBtn.disabled = !ship;
        if (this.buyBtn) this.buyBtn.disabled = !ship;
        this.updateCreditsText();
    }

    private getCurrentTradeInValue(): number {
        const currentShip = this.input?.components?.get(ShipDataComponent);
        return currentShip ? calculateTradeInValue(currentShip.cost) : 0;
    }

    private async buyShip() {
        if (this.combatBusy) return;
        await this.withCombatLock(async () => {
            const selection = this.selection;
            if (!selection) return;
            if (!this.playerState) {
                console.warn('Cannot buy ship without player state.');
                return;
            }
            const previousOutfits = this.currentOutfitsForContribute();
            if (this.planetData && !isPurchaseAvailable(
                selection, this.planetData, this.playerState, previousOutfits, await this.contribute(),
            )) {
                this.setStatus('This ship is not available here.', 'error');
                console.warn(`Ship ${selection.id} is not available here.`);
                return;
            }
            const previousShip = this.input.components.get(ShipDataComponent);
            const multiplayerData = this.input.components.get(MultiplayerData);
            if (!multiplayerData) {
                console.warn('Missing multiplayer data for prior ship.');
                return;
            }

            const netCost = Math.max(0, Math.max(0, Math.floor(selection.cost)) - this.getCurrentTradeInValue());
            if (this.playerState.credits < netCost) {
                this.setStatus(`Not enough credits (requires ${formatPrice(netCost)} after trade-in).`, 'error');
                console.warn(`Not enough credits to buy ship ${selection.id} (requires ${netCost} after trade-in)`);
                return;
            }
            if (this.playerState.combatResources) {
                const tx = await this.executeCombatShopTransaction(
                    'ship', selection.id, previousOutfits, 'Ship purchase rejected');
                if (!tx.ok) {
                    this.setStatus('Ship purchase rejected.', 'error');
                    return;
                }
            } else {
                this.playerState.credits -= netCost;
                this.playerState.fuel = Math.max(this.playerState.fuel ?? 0, selection.fuelCapacity ?? 0);
            }

            const destination = this.planetData ? { initialPlanetId: this.planetData.id } : undefined;
            await runShopSetExpression({
                gameData: this.gameData,
                state: this.playerState,
                expression: previousShip?.onRetire,
                destination,
            });
            this.playerState.shipId = selection.id;
            setCargoCapacity(this.playerState, selection.cargoCapacity);
            await runShopSetExpression({
                gameData: this.gameData,
                state: this.playerState,
                expression: selection.onPurchase,
                destination,
            });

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

            const baseOutfits = outfitsStateFromRecord(selection.outfits);
            for (const [id, val] of previousOutfits ?? []) {
                if (id.startsWith('conquest:vellos_') && val.count > 0) {
                    baseOutfits.set(id, { count: val.count });
                }
            }
            if (selection.id === 'nova:175') {
                baseOutfits.set('nova:224', { count: 1 });
                baseOutfits.set('nova:336', { count: 1 });
                baseOutfits.set('nova:226', { count: 3 });
            }
            this.input.components.set(OutfitsStateComponent, baseOutfits);
            (globalThis as typeof globalThis & { myShip?: Entity }).myShip = this.input;
            this.updateCreditsText();
            this.setStatus(`Purchased ${selection.name}!`, 'success');
            this.playUiSound('nova:150');
            this.playUiSound('nova:390');
        });
    }

    cancelSubDialogs(): void {
        this.infoDialogOpen = false;
        this.infoDialog.container.visible = false;
        this.infoDialog.suspendControls();
    }

    override dispose(): void {
        this.infoDialog.dispose();
        super.dispose();
    }

    protected override updateCreditsText() {
        const ship = this.selection;
        const credits = Math.max(0, Math.floor(this.playerState?.credits ?? 0));
        const tradeIn = this.getCurrentTradeInValue();
        this.setHeaderMeta(`Credits: ${formatPrice(credits)}`);
        const rows: Array<[string, string, string?]> = [];
        if (ship) {
            const price = Math.max(0, Math.floor(ship.cost));
            const net = Math.max(0, price - tradeIn);
            rows.push(['Price', formatPrice(price), 'is-accent']);
            rows.push(['Net After Trade-In', formatPrice(net)]);
        }
        rows.push(['Credits', formatPrice(credits), 'is-good']);
        rows.push(['Trade-In Value', formatPrice(tradeIn)]);
        this.renderStatRows(rows);
    }
}

export function calculateTradeInValue(cost: number): number {
    return Math.max(0, Math.floor(cost * 0.8));
}

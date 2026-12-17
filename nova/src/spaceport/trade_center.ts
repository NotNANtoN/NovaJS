import { TradeCommodity } from 'novadatainterface/CommodityData';
import { PlanetData } from 'novadatainterface/PlanetData';
import { plainSnapshot } from 'nova_ecs/draft_snapshot';
import { Entity } from 'nova_ecs/entity';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { ncbTestContext } from '../nova_plugin/ncb_runtime';
import { OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import {
    cargoTons,
    getFreeSpace,
    PlayerState,
    PlayerStateComponent,
    setCargoCapacity,
} from '../nova_plugin/player_state';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import {
    buyCommodity,
    heldCommodityTons,
    sellCommodity,
} from '../nova_plugin/trade_model';
import { isTextEntryTarget } from '../ui/dom_modal_manager';
import { DomModal, el, isDomAvailable, makeUiButton } from '../ui/dom_ui';
import { MenuControls } from './menu_controls';
import {
    tradeAccountText,
    tradeColumnHeadings,
    tradeEmptyText,
    TradeDisplayOffer,
    tradePriceRows,
    tradeSelectionText,
} from './trade_center_content';
import {
    hasJunkTradeLocation as junkLocationExists,
    junkTradeOffersAt,
} from './trade_center_junk';

export { buyCommodity, heldCommodityTons, sellCommodity };

function ordinaryCargoTons(state: PlayerState): number {
    const commodities = new Set(
        state.holds
            .filter(hold => !hold.isMissionCargo)
            .map(hold => hold.commodity),
    );
    return [...commodities].reduce(
        (total, commodity) => total + heldCommodityTons(state, commodity), 0);
}

function hexColor(color: number): string {
    return `#${color.toString(16).padStart(6, '0')}`;
}

function clickQuantity(event?: { shiftKey?: boolean; altKey?: boolean }): number | undefined {
    if (event?.shiftKey && event?.altKey) return undefined;
    if (event?.altKey) return 25;
    if (event?.shiftKey) return 5;
    return 1;
}

/**
 * Commodity & Jünk Trade Center modal.
 */
export class TradeCenter extends DomModal<Entity> {
    onUpdateShip?: (ship: Entity) => void;
    private tableBodyEl?: HTMLTableSectionElement;
    private detailEl?: HTMLPreElement;
    private buyBtn?: HTMLButtonElement;
    private buyAllBtn?: HTMLButtonElement;
    private sellBtn?: HTMLButtonElement;
    private sellAllBtn?: HTMLButtonElement;

    private offers: TradeDisplayOffer[] = [];
    private planet?: PlanetData;
    private selectionIndex = -1;
    private transactionMessage = '';

    constructor(
        gameData: GameData,
        private readonly planetId: string,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            title: 'Trade Center',
            subtitle: 'Commodity Exchange · Hold Shift (+5) or Alt (+25)',
            size: 'lg',
            testId: 'trade-center',
        });
        this.buildDom();
        this.controls = new MenuControls(controlEvents, {
            up: () => this.moveSelection(-1),
            down: () => this.moveSelection(1),
            buy: () => this.buySelected(1),
            sell: () => this.sellSelected(1),
            tradeCenter: () => this.done(),
            depart: () => this.done(),
        });
    }

    private buildDom(): void {
        if (!this.bodyEl || !this.footerEl) return;
        const headings = tradeColumnHeadings();
        const thead = el('thead', {},
            el('tr', {},
                el('th', { textContent: headings.commodities }),
                el('th', { className: 'num', textContent: headings.held }),
                el('th', { className: 'num', textContent: headings.prices }),
            ),
        );
        this.tableBodyEl = el('tbody');
        const table = el('table', { className: 'nova-ui-table' }, thead, this.tableBodyEl);
        const tableWrap = el('div', { className: 'nova-ui-field nova-ui-scroll' }, table);
        tableWrap.style.maxHeight = '320px';
        tableWrap.style.overflowY = 'auto';

        this.detailEl = el('pre', { className: 'nova-ui-field nova-ui-pre' });
        this.bodyEl.append(tableWrap, this.detailEl);

        this.buyBtn = makeUiButton('Buy 1', {
            testId: 'trade-buy-1',
            onClick: event => this.buySelected(clickQuantity(event)),
        });
        this.buyAllBtn = makeUiButton('Buy All', {
            testId: 'trade-buy-all',
            onClick: () => this.buySelected(undefined),
        });
        this.sellBtn = makeUiButton('Sell 1', {
            variant: 'secondary',
            testId: 'trade-sell-1',
            onClick: event => this.sellSelected(clickQuantity(event)),
        });
        this.sellAllBtn = makeUiButton('Sell All', {
            variant: 'secondary',
            testId: 'trade-sell-all',
            onClick: () => this.sellSelected(undefined),
        });
        const doneBtn = makeUiButton('Done', {
            variant: 'secondary',
            testId: 'trade-done',
            onClick: () => this.done(),
        });
        doneBtn.dataset.autofocus = 'true';
        this.footerEl.append(
            this.buyBtn,
            this.buyAllBtn,
            this.sellBtn,
            this.sellAllBtn,
            el('div', { className: 'nova-ui-footer-spacer' }),
            doneBtn,
        );
    }

    protected override onModalKeyDown(event: KeyboardEvent): boolean | void {
        if (!this.controls.isBound || isTextEntryTarget(event.target)) {
            return false;
        }
        if (!event.ctrlKey && !event.metaKey && !event.altKey) {
            if (event.key === 'ArrowUp') {
                this.moveSelection(-1);
                return true;
            }
            if (event.key === 'ArrowDown') {
                this.moveSelection(1);
                return true;
            }
        }
        return super.onModalKeyDown(event);
    }

    override async show(input: Entity): Promise<Entity> {
        await this.buildPromise;
        this.setInput(input);
        this.transactionMessage = '';
        await this.refresh();
        return super.show(input);
    }

    /** Some retail jünk routes exist at spöbs without the commodity flag. */
    async hasJunkTradeLocation(): Promise<boolean> {
        const junkGoods = await this.loadJunkGoods();
        return junkLocationExists(junkGoods, this.planetId);
    }

    private async loadJunkGoods() {
        const ids = await this.gameData.ids;
        return Promise.all(
            (ids.Junk ?? []).map(id => this.gameData.data.Junk.get(id)));
    }

    private async refresh() {
        this.planet = undefined;
        this.offers = [];
        const shipId = this.input.components.get(PlayerStateComponent)?.shipId;
        if (shipId !== undefined) {
            await this.syncCargoCapacity(shipId);
        }
        const state = plainSnapshot(
            this.input.components.get(PlayerStateComponent));
        if (state) {
            try {
                this.planet = await this.gameData.data.Planet.get(this.planetId);
                const junkGoods = await this.loadJunkGoods();
                this.offers = [
                    ...(this.planet.tradeCommodities ?? []),
                    ...junkTradeOffersAt(
                        junkGoods,
                        this.planetId,
                        ncbTestContext(
                            state,
                            this.input.components.get(OutfitsStateComponent),
                        ),
                    ),
                ];
            } catch {
                // A missing stellar is displayed as an unavailable market.
            }
        }
        this.selectionIndex = this.offers.length > 0 ? 0 : -1;
        this.render();
    }

    private async syncCargoCapacity(shipId: string) {
        const shipData = this.input.components.get(ShipDataComponent);
        let capacity = shipData?.cargoCapacity;
        if (capacity === undefined) {
            try {
                capacity = (await this.gameData.data.Ship.get(shipId)).cargoCapacity;
            } catch {
                return;
            }
        }
        const live = this.input.components.get(PlayerStateComponent);
        if (live) {
            setCargoCapacity(live, capacity);
        }
    }

    private moveSelection(delta: number) {
        if (this.offers.length === 0) return;
        this.selectionIndex = Math.max(
            0,
            Math.min(this.offers.length - 1, this.selectionIndex + delta),
        );
        this.render();
    }

    private selected(): TradeDisplayOffer | undefined {
        return this.offers[this.selectionIndex];
    }

    private render() {
        const state = this.input?.components.get(PlayerStateComponent);
        this.setTitle(this.planet?.name ? `${this.planet.name} — Trade Center` : 'Trade Center');
        if (state) {
            const free = getFreeSpace(state);
            this.setHeaderMeta(`${Math.floor(state.credits).toLocaleString()} cr · ${free}t free`);
        } else {
            this.setHeaderMeta('');
        }

        if (this.tableBodyEl && isDomAvailable()) {
            const priceRows = tradePriceRows(this.offers);
            if (this.offers.length === 0) {
                this.tableBodyEl.replaceChildren(
                    el('tr', {},
                        el('td', {
                            textContent: tradeEmptyText(state !== undefined),
                            attrs: { colspan: '3' },
                        }),
                    ),
                );
            } else {
                this.tableBodyEl.replaceChildren(...this.offers.map((offer, idx) => {
                    const isSelected = idx === this.selectionIndex;
                    const held = state ? heldCommodityTons(state, offer.cargoKey ?? offer.commodity) : 0;
                    const priceInfo = priceRows[idx];
                    const priceCell = el('td', {
                        className: 'num',
                        textContent: priceInfo?.text ?? String(offer.price),
                    });
                    if (priceInfo) {
                        priceCell.style.color = hexColor(priceInfo.color);
                    }
                    const row = el('tr', {
                        className: isSelected ? 'is-selected' : '',
                        dataset: { tradeIndex: String(idx) },
                    },
                        el('td', { textContent: `${isSelected ? '▶ ' : ''}${offer.commodity}` }),
                        el('td', { className: 'num', textContent: `${held}t` }),
                        priceCell,
                    );
                    row.addEventListener('click', () => {
                        this.selectionIndex = idx;
                        this.render();
                    });
                    return row;
                }));
            }
        }

        const selected = this.selected();
        if (this.detailEl) {
            this.detailEl.textContent = selected
                ? tradeSelectionText(selected)
                : tradeEmptyText(state !== undefined);
        }
        this.setStatus(
            state
                ? tradeAccountText({
                    credits: state.credits,
                    cargoTons: cargoTons(state),
                    cargoCapacity: state.cargoCapacity,
                    heldCommodityTons: ordinaryCargoTons(state),
                    transactionMessage: this.transactionMessage,
                })
                : '',
        );

        const canBuy = Boolean(
            state && selected && selected.canBuy !== false
            && state.credits >= selected.price
            && getFreeSpace(state) > 0,
        );
        const canSell = Boolean(
            state && selected && selected.canSell !== false
            && heldCommodityTons(state, selected.cargoKey ?? selected.commodity) > 0,
        );
        if (this.buyBtn) this.buyBtn.disabled = !canBuy;
        if (this.buyAllBtn) this.buyAllBtn.disabled = !canBuy;
        if (this.sellBtn) this.sellBtn.disabled = !canSell;
        if (this.sellAllBtn) this.sellAllBtn.disabled = !canSell;
    }

    private buySelected(quantity?: number) {
        const state = this.input.components.get(PlayerStateComponent);
        const selected = this.selected();
        if (!state || !selected) {
            return;
        }
        if (selected.canBuy === false) {
            this.transactionMessage =
                'This stellar does not sell that special cargo.';
            this.render();
            return;
        }
        const freeSpace = getFreeSpace(state);
        if (freeSpace <= 0) {
            this.transactionMessage = 'Not enough cargo space.';
            this.render();
            return;
        }
        const maxAffordable = selected.price > 0
            ? Math.floor(state.credits / selected.price)
            : freeSpace;
        const maxBuyable = Math.min(freeSpace, maxAffordable);
        const tons = quantity !== undefined ? Math.min(quantity, maxBuyable) : maxBuyable;
        if (tons <= 0) {
            this.transactionMessage = state.credits < selected.price
                ? 'Not enough credits.'
                : 'Not enough cargo space.';
            this.render();
            return;
        }
        const result = buyCommodity(state, {
            ...selected,
            commodity: selected.cargoKey ?? selected.commodity,
        } as TradeCommodity, tons);
        this.transactionMessage = result.success
            ? `Bought ${result.tons}t ${selected.commodity} for ${
                result.total.toLocaleString()} cr.`
            : result.reason ?? 'Unable to buy cargo.';
        if (result.success) {
            this.onUpdateShip?.(this.input);
        }
        this.render();
    }

    private sellSelected(quantity?: number) {
        const state = this.input.components.get(PlayerStateComponent);
        const selected = this.selected();
        if (!state || !selected) {
            return;
        }
        if (selected.canSell === false) {
            this.transactionMessage =
                'This stellar does not buy that special cargo.';
            this.render();
            return;
        }
        const commodityKey = selected.cargoKey ?? selected.commodity;
        const held = state.holds
            .filter(hold => hold.commodity === commodityKey && !hold.isMissionCargo)
            .reduce((total, hold) => total + hold.tons, 0);
        if (held <= 0) {
            this.transactionMessage = 'You do not hold that commodity.';
            this.render();
            return;
        }
        const tons = quantity !== undefined ? Math.min(quantity, held) : held;
        const result = sellCommodity(state, {
            ...selected,
            commodity: commodityKey,
        } as TradeCommodity, tons);
        this.transactionMessage = result.success
            ? `Sold ${result.tons}t ${selected.commodity} for ${
                result.total.toLocaleString()} cr.`
            : result.reason ?? 'Unable to sell cargo.';
        if (result.success) {
            this.onUpdateShip?.(this.input);
        }
        this.render();
    }
}

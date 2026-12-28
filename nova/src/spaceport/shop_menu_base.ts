import { PlanetData } from 'novadatainterface/PlanetData';
import * as PIXI from 'pixi.js';
import { Observable, Subscription } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { CombatShopResult, combatShopTransaction } from '../nova_plugin/combat_resources';
import { Bits64 } from '../nova_plugin/contribute';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { OutfitsState } from '../nova_plugin/outfit_plugin';
import { PlayerState } from '../nova_plugin/player_state';
import { formatShopItemDescription } from './availability';
import { ItemGrid, ItemTile } from './item_grid';
import { Menu } from './menu';
import { contributeForPlayer } from './player_contribute_context';
import { playSpaceportSound } from './spaceport_sound';

export interface ShopGridItem {
    name: string;
    id: string;
    desc: string;
    pict: string;
}

export type ShopTransactionResult =
    | { readonly ok: true; readonly result?: CombatShopResult }
    | { readonly ok: false; readonly error: unknown };

const GRID_POSITION = { x: -373, y: -153 } as const;
const PICT_POSITION = { x: 174, y: -152.5 } as const;

/**
 * Shared base for grid-backed spaceport shops (Shipyard, Outfitter):
 * manages item grid mounting/refresh sequencing, picture preview,
 * combat-transaction locking, player/planet state, and NCB contribute lookup.
 */
export abstract class ShopMenuBase<
    TInput,
    TItem extends ShopGridItem,
> extends Menu<TInput> {
    itemGrid?: ItemGrid<TItem>;
    protected readonly pictContainer = new PIXI.Container();
    protected activeTileSub?: Subscription;
    protected playerState?: PlayerState;
    protected planetData?: PlanetData;
    protected refreshPromise?: Promise<void>;
    protected refreshSeq = 0;
    protected combatBusy = false;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
        background = 'nova:8502',
    ) {
        super(gameData, background, controlEvents);
        this.pictContainer.position.set(PICT_POSITION.x, PICT_POSITION.y);
        this.container.addChild(this.pictContainer);
    }

    protected abstract makeItemsGrid(): Promise<ItemGrid<TItem>>;
    protected abstract onItemSelected(tile: ItemTile<TItem> | undefined): void;
    protected abstract shopControls(itemGrid: ItemGrid<TItem>): Record<string, () => void>;
    protected abstract updateCreditsText(): void;
    protected abstract currentOutfitsForContribute(): OutfitsState | undefined;
    protected onGridRefreshed(): void {}

    protected override async build() {
        await super.build();
        if (this.container.destroyed) {
            return;
        }
        const grid = await this.makeItemsGrid();
        if (this.container.destroyed) {
            grid.destroy();
            return;
        }
        this.mountGrid(grid);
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

    protected contribute(): Promise<Bits64 | undefined> {
        if (!this.playerState) {
            return Promise.resolve(undefined);
        }
        return contributeForPlayer(
            this.gameData,
            this.playerState,
            this.currentOutfitsForContribute(),
        );
    }

    protected mountGrid(itemGrid: ItemGrid<TItem>): void {
        if (this.container.destroyed) {
            itemGrid.destroy();
            return;
        }
        this.activeTileSub?.unsubscribe();
        this.pictContainer.removeChildren();
        if (this.itemGrid) {
            this.container.removeChild(this.itemGrid.container);
            this.itemGrid.destroy();
        }
        this.itemGrid = itemGrid;
        this.container.addChild(itemGrid.container);
        itemGrid.drawGrid();
        itemGrid.container.position.set(GRID_POSITION.x, GRID_POSITION.y);
        this.activeTileSub = itemGrid.activeTile.subscribe(
            tile => this.onItemSelected(tile),
        );
        this.controls.controls = {
            left: () => itemGrid.left(),
            right: () => itemGrid.right(),
            up: () => itemGrid.up(),
            down: () => itemGrid.down(),
            ...this.shopControls(itemGrid),
            depart: this.done.bind(this),
        };
    }

    protected async refreshGrid(prebuilt?: ItemGrid<TItem>): Promise<void> {
        // The grid is built asynchronously, so the planet can arrive first.
        // Sequencing prevents stale async builds from overwriting newer state.
        const seq = ++this.refreshSeq;
        await this.buildPromise;
        if (!this.itemGrid || !this.planetData || seq !== this.refreshSeq || this.container.destroyed) {
            prebuilt?.destroy();
            return;
        }
        const itemGrid = prebuilt ?? await this.makeItemsGrid();
        if (seq !== this.refreshSeq || this.container.destroyed) {
            itemGrid.destroy();
            return;
        }
        this.mountGrid(itemGrid);
        this.onGridRefreshed();
    }

    protected setTilePicture(tile: ItemTile<TItem> | undefined): void {
        this.pictContainer.removeChildren();
        if (tile?.largePict && !tile.largePict.destroyed) {
            this.pictContainer.addChild(tile.largePict);
        }
    }

    protected formatItemDescription(item: Pick<ShopGridItem, 'desc' | 'id'>): string {
        return formatShopItemDescription(
            item.desc,
            item.id,
            this.playerState?.gameMode === 'conquest'
                || this.playerState?.gameMode === 'ffa'
                || this.playerState?.gameMode === 'ffa_mega',
            {
                gender: this.playerState?.gender,
                missionBits: this.playerState?.missionBits,
            },
        );
    }

    protected playUiSound(id: string): void {
        playSpaceportSound(this.gameData, id);
    }

    protected async withCombatLock<R>(action: () => Promise<R>): Promise<R> {
        this.combatBusy = true;
        try {
            return await action();
        } finally {
            this.combatBusy = false;
        }
    }

    protected async executeCombatShopTransaction(
        action: 'buy' | 'sell' | 'ship',
        itemId: string,
        outfits: ReadonlyMap<string, number | { count: number }> | undefined,
        rejectLabel: string,
        quantity?: number,
    ): Promise<ShopTransactionResult> {
        try {
            const result = await combatShopTransaction(
                this.playerState!,
                this.planetData!.id,
                action,
                itemId,
                outfits,
                quantity,
            );
            return { ok: true, result };
        } catch (error) {
            console.warn(rejectLabel, error);
            return { ok: false, error };
        }
    }

    protected placeTexts(
        layout: ReadonlyArray<readonly [PIXI.Text, number, number]>,
    ): void {
        for (const [label, x, y] of layout) {
            label.position.set(x, y);
            this.container.addChild(label);
        }
    }

    protected override done() {
        if (!this.combatBusy) {
            super.done();
        }
    }

    override destroy(): void {
        this.refreshSeq++;
        this.activeTileSub?.unsubscribe();
        this.activeTileSub = undefined;
        this.pictContainer.removeChildren();
        this.itemGrid?.destroy();
        this.itemGrid = undefined;
        super.destroy();
    }
}

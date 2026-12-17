import { PlanetData } from 'novadatainterface/PlanetData';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { combatShopTransaction } from '../nova_plugin/combat_resources';
import { Bits64 } from '../nova_plugin/contribute';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { OutfitsState } from '../nova_plugin/outfit_plugin';
import { PlayerState } from '../nova_plugin/player_state';
import { isTextEntryTarget } from '../ui/dom_modal_manager';
import { DomModal, DomModalShellOptions, el, isDomAvailable, makeArtImage } from '../ui/dom_ui';
import { formatShopItemDescription } from './availability';
import { contributeForPlayer } from './player_contribute_context';

export interface ShopGridItem {
    name: string;
    id: string;
    desc: string;
    pict: string;
}

export type ShopTransactionResult =
    | { readonly ok: true }
    | { readonly ok: false; readonly error: unknown };

/**
 * Shared DOM base for tile-grid spaceport shops (Shipyard, Outfitter):
 * manages item catalog loading/sequencing, tile selection, artwork preview,
 * combat-transaction locking, player/planet state, and NCB contribute lookup.
 */
export abstract class ShopMenuBase<
    TInput,
    TItem extends ShopGridItem,
> extends DomModal<TInput> {
    protected items: TItem[] = [];
    protected selectedIndex = -1;
    protected itemCounts = new Map<string, number>();
    protected playerState?: PlayerState;
    protected planetData?: PlanetData;
    protected refreshPromise?: Promise<void>;
    protected refreshSeq = 0;
    protected combatBusy = false;

    protected gridEl?: HTMLDivElement;
    protected detailPaneEl?: HTMLDivElement;
    protected previewSlotEl?: HTMLDivElement;
    protected descriptionEl?: HTMLPreElement;
    protected statsEl?: HTMLDivElement;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
        shellOptions: DomModalShellOptions = {},
    ) {
        super(gameData, controlEvents, {
            size: 'xl',
            ...shellOptions,
        });
        this.initShopLayout();
    }

    private initShopLayout(): void {
        if (!this.bodyEl) return;
        this.gridEl = el('div', { className: 'nova-ui-field nova-ui-grid-pane' });
        this.previewSlotEl = el('div');
        this.descriptionEl = el('pre', { className: 'nova-ui-field nova-ui-pre nova-ui-scroll' });
        this.descriptionEl.style.maxHeight = '170px';
        this.descriptionEl.style.overflowY = 'auto';
        this.statsEl = el('div', { className: 'nova-ui-field nova-ui-kv' });
        this.detailPaneEl = el('div', { className: 'nova-ui-detail-pane' },
            this.previewSlotEl,
            this.descriptionEl,
            this.statsEl,
        );
        const split = el('div', { className: 'nova-ui-split shop-layout' },
            this.gridEl,
            this.detailPaneEl,
        );
        this.bodyEl.append(split);
    }

    protected abstract loadItems(): Promise<TItem[]>;
    protected abstract onItemSelected(item: TItem | undefined): void;
    protected abstract shopControls(): Record<string, () => void>;
    protected abstract updateCreditsText(): void;
    protected abstract currentOutfitsForContribute(): OutfitsState | undefined;
    protected onGridRefreshed(): void {}

    get selection(): TItem | undefined {
        return this.items[this.selectedIndex];
    }

    get itemCount(): number {
        return this.items.length;
    }

    get itemIds(): string[] {
        return this.items.map(item => item.id);
    }

    selectId(id: string): boolean {
        const index = this.items.findIndex(item => item.id === id);
        if (index < 0) return false;
        this.selectIndex(index);
        return true;
    }

    selectIndex(index: number): void {
        if (this.items.length === 0) {
            this.selectedIndex = -1;
            this.renderGrid();
            this.onItemSelected(undefined);
            return;
        }
        const clamped = Math.max(0, Math.min(this.items.length - 1, index));
        this.selectedIndex = clamped;
        this.renderGrid();
        this.onItemSelected(this.items[clamped]);
    }

    protected moveSelection(delta: number): void {
        if (this.items.length === 0) return;
        const next = (this.selectedIndex + delta + this.items.length) % this.items.length;
        this.selectIndex(next);
    }

    protected setCounts(counts: ReadonlyMap<string, number>): void {
        this.itemCounts = new Map(counts);
        this.renderGrid();
    }

    protected override async build() {
        await super.build();
        await this.refreshGrid();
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

    protected bindShopControls(): void {
        this.controls.controls = {
            left: () => this.moveSelection(-1),
            right: () => this.moveSelection(1),
            up: () => this.moveSelection(-3),
            down: () => this.moveSelection(3),
            ...this.shopControls(),
            depart: () => this.done(),
        };
    }

    protected override onModalKeyDown(event: KeyboardEvent): boolean | void {
        if (!this.controls.isBound || isTextEntryTarget(event.target)) {
            return false;
        }
        if (!event.ctrlKey && !event.metaKey && !event.altKey) {
            if (event.key === 'ArrowLeft') { this.moveSelection(-1); return true; }
            if (event.key === 'ArrowRight') { this.moveSelection(1); return true; }
            if (event.key === 'ArrowUp') { this.moveSelection(-3); return true; }
            if (event.key === 'ArrowDown') { this.moveSelection(3); return true; }
        }
        return super.onModalKeyDown(event);
    }

    protected async refreshGrid(prebuilt?: TItem[]): Promise<void> {
        const seq = ++this.refreshSeq;
        if (!this.planetData) {
            this.items = [];
            this.selectedIndex = -1;
            this.renderGrid();
            this.onItemSelected(undefined);
            this.bindShopControls();
            return;
        }
        const previousId = this.selection?.id;
        const nextItems = prebuilt ?? await this.loadItems();
        if (seq !== this.refreshSeq) {
            return;
        }
        this.items = nextItems;
        const keptIndex = previousId ? this.items.findIndex(item => item.id === previousId) : -1;
        this.selectedIndex = this.items.length > 0 ? (keptIndex >= 0 ? keptIndex : 0) : -1;
        this.bindShopControls();
        this.renderGrid();
        this.onItemSelected(this.selection);
        this.onGridRefreshed();
    }

    protected renderGrid(): void {
        if (!this.gridEl || !isDomAvailable()) return;
        if (this.items.length === 0) {
            this.gridEl.replaceChildren(el('p', {
                className: 'nova-ui-pre',
                textContent: 'No items available at this spaceport.',
            }));
            return;
        }
        this.gridEl.replaceChildren(...this.items.map((item, idx) => {
            const isSelected = idx === this.selectedIndex;
            const count = this.itemCounts.get(item.id) ?? 0;
            const img = makeArtImage(item.pict, item.name, 'nova-ui-tile-img');
            const tile = el('button', {
                type: 'button',
                className: isSelected ? 'nova-ui-tile is-selected' : 'nova-ui-tile',
                dataset: { itemId: item.id },
            },
                img,
                el('span', { className: 'nova-ui-tile-name', textContent: item.name }),
                count > 0 ? el('span', { className: 'nova-ui-tile-badge', textContent: `×${count}` }) : undefined,
            );
            tile.addEventListener('click', () => this.selectIndex(idx));
            return tile;
        }));
    }

    protected setPreviewPicture(pictId: string | undefined, alt: string): void {
        if (!this.previewSlotEl || !isDomAvailable()) return;
        this.previewSlotEl.replaceChildren();
        const img = makeArtImage(pictId, alt, 'nova-ui-preview-art');
        if (img) this.previewSlotEl.append(img);
    }

    protected renderStatRows(rows: ReadonlyArray<readonly [string, string, string?]>): void {
        if (!this.statsEl || !isDomAvailable()) return;
        this.statsEl.replaceChildren(...rows.map(([label, value, cls]) =>
            el('div', { className: 'nova-ui-kv-item' },
                el('span', { className: 'nova-ui-kv-label', textContent: label }),
                el('span', { className: cls ? `nova-ui-kv-value ${cls}` : 'nova-ui-kv-value', textContent: value }),
            ),
        ));
    }

    protected formatItemDescription(item: Pick<ShopGridItem, 'desc' | 'id'>): string {
        return formatShopItemDescription(
            item.desc,
            item.id,
            this.playerState?.gameMode === 'conquest',
        );
    }

    protected playUiSound(id: string): void {
        void this.gameData.data.Sound?.get(id).then(sound => {
            sound.play({ volume: 0.8 });
        }).catch(() => {});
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
    ): Promise<ShopTransactionResult> {
        try {
            await combatShopTransaction(
                this.playerState!,
                this.planetData!.id,
                action,
                itemId,
                outfits,
            );
            return { ok: true };
        } catch (error) {
            console.warn(rejectLabel, error);
            return { ok: false, error };
        }
    }

    protected override done() {
        if (!this.combatBusy) {
            super.done();
        }
    }
}

import { PlanetData } from 'novadatainterface/PlanetData';
import { Entity } from 'nova_ecs/entity';
import * as PIXI from 'pixi.js';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import {
    getCollectibleSpriteTexture,
    oreVisualSpec,
    renderOre3DToCanvas,
} from '../display/ore_display_plugin';
import { combatSellHangarItem } from '../nova_plugin/combat_resources';
import {
    conquestStationBonusPercent,
    getPlanetHangarInventory,
    getRareMaterialProfile,
    isSpaceStationStellar,
    PlanetHangarEntry,
    RARE_MATERIAL_PROFILES,
    removePlanetHangarTons,
    summarizeOtherPlanetHangars,
} from '../nova_plugin/conquest_cargo';
import { getMegaHubSpec } from '../nova_plugin/mega_system_hubs';
import { isFfaMegaMode } from '../nova_plugin/conquest_config';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { Button } from './button';
import { ClassicDialog, CLASSIC_MAC_FONT, CLASSIC_MAC_TITLE_FONT } from './classic_dialog';
import { Menu } from './menu';
import { formatPrice } from './outfitter';
import { SHIP_INFO_LAYOUT } from './ship_info_layout';
import { playSpaceportSound } from './spaceport_sound';

export interface HangarInfoInput {
    readonly entry: PlanetHangarEntry;
    readonly planetName: string;
    readonly isStation: boolean;
    readonly stationBonusPercent?: number;
}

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

async function resolveCollectiblePreviewTexture(
    gameData: GameData,
    entry: PlanetHangarEntry,
    customTextureCache?: Map<string, PIXI.Texture>,
): Promise<PIXI.Texture | undefined> {
    const profile = entry.profile ?? getRareMaterialProfile(entry.commodity);
    if (profile) {
        const cached = getCollectibleSpriteTexture(entry.commodity);
        if (cached) {
            return cached;
        }
        try {
            const loaded = await gameData.textureFromPictAsync(profile.iconId, 20);
            if (loaded && loaded !== PIXI.Texture.EMPTY && loaded.width > 1 && loaded.height > 1) {
                return loaded;
            }
        } catch {
            // Fall back to procedural 3D preview below
        }
    }
    try {
        if (typeof document !== 'undefined') {
            const spec = oreVisualSpec(entry.commodity, entry.rarity);
            const cacheKey = `${spec.shape}:${spec.primaryColor}:${spec.secondaryColor}`;
            const cachedCanvasTex = customTextureCache?.get(cacheKey);
            if (cachedCanvasTex && !cachedCanvasTex.destroyed) {
                return cachedCanvasTex;
            }
            const canvas = document.createElement('canvas');
            canvas.width = 160;
            canvas.height = 160;
            const ctx = canvas.getContext('2d');
            if (ctx) {
                renderOre3DToCanvas(ctx, 160, spec, 0.55);
                const texture = PIXI.Texture.from(canvas);
                customTextureCache?.set(cacheKey, texture);
                return texture;
            }
        }
    } catch {
        // Headless test environments gracefully omit preview textures
    }
    return undefined;
}

function destroyTextureMap(cache: Map<string, PIXI.Texture>): void {
    for (const tex of cache.values()) {
        if (!tex.destroyed) {
            tex.destroy(true);
        }
    }
    cache.clear();
}

/**
 * Full-size inspection dialog for any rare/jackpot collectible stored in a
 * planet's Hangar: renders the large custom 3D artwork along with Hard-SF
 * origin, backstory lore, role symbol, and local fabrication discount rules.
 */
export class HangarInfoDialog extends ClassicDialog<HangarInfoInput> {
    private previewSprite?: PIXI.Sprite;
    private animTick?: (ticker: PIXI.Ticker) => void;
    private animTime = 0;
    private readonly customCanvasTextures = new Map<string, PIXI.Texture>();

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            background: SHIP_INFO_LAYOUT.background,
            title: input => {
                const prof = input.entry.profile ?? getRareMaterialProfile(input.entry.commodity);
                return prof ? `${prof.symbol}  ${input.entry.commodity}` : input.entry.commodity;
            },
            titlePosition: { x: 0, y: -252 },
            titleStyle: input => ({
                ...CLASSIC_MAC_TITLE_FONT,
                fontSize: 13,
                fontWeight: 'bold',
                fill: input.entry.rarity === 'jackpot' ? 0xe8e2cc : 0xffffff,
                align: 'center',
            }),
            sections: [
                {
                    type: 'custom',
                    id: 'hangarInfoBody',
                    render: async (container, input) => {
                        for (const child of container.removeChildren()) {
                            child.destroy({ children: true });
                        }
                        this.stopAnim();
                        const { entry, planetName, isStation, stationBonusPercent } = input;
                        const stationPct = stationBonusPercent ?? conquestStationBonusPercent(false);
                        const profile = entry.profile ?? getRareMaterialProfile(entry.commodity);
                        const rarityTag = entry.rarity === 'jackpot' ? 'JACKPOT COLLECTIBLE' : 'RARE MATERIAL';
                        const unitPrice = Math.round(
                            entry.basePrice * (isStation ? (1 + stationPct / 100) : 1),
                        );

                        // Hero showcase well inside upper pane (classic EV Nova monochrome steel framing)
                        const box = new PIXI.Graphics()
                            .rect(-288, -220, 224, 224)
                            .fill({ color: 0x050507, alpha: 0.96 })
                            .stroke({
                                color: 0x4b525c,
                                width: 1,
                                alpha: 0.9,
                            });
                        container.addChild(box);

                        const tex = await resolveCollectiblePreviewTexture(
                            gameData, entry, this.customCanvasTextures,
                        );
                        if (tex && !container.destroyed) {
                            const sprite = new PIXI.Sprite(tex);
                            sprite.anchor.set(0.5);
                            const fit = Math.min(196 / Math.max(1, tex.width), 196 / Math.max(1, tex.height));
                            sprite.scale.set(fit);
                            sprite.position.set(-176, -108);
                            container.addChild(sprite);
                            this.previewSprite = sprite;
                            this.startAnim(fit);
                        }

                        // Detailed Hard-SF metadata & lore on right of hero image
                        const roleLine = profile ? `${profile.symbol} ROLE: ${profile.roleTag.toUpperCase()}` : rarityTag;
                        const capNote = profile && entry.tons > profile.requiredTons
                            ? `\n(Max ${profile.requiredTons}t consumed per build — extra tons stay stored!)`
                            : '';
                        addMaskedText(container, -44, -214, 330, 88, {
                            ...CLASSIC_MAC_FONT,
                            fontSize: 10,
                            fill: 0xd4d4d8,
                            lineHeight: 17,
                        }, [
                            `${rarityTag}  •  ${roleLine}`,
                            `Stored at ${planetName}: ${entry.tons}t`,
                            `Sell Value: ~${formatPrice(unitPrice)} / ton${isStation ? ` (+${stationPct}% Station)` : ''}`,
                            `Stack Value: ~${formatPrice(unitPrice * entry.tons)}`,
                        ].join('\n'));

                        const loreParts: string[] = [];
                        if (profile) {
                            loreParts.push(`PRIMARY SOURCES\n${profile.origin}`);
                            loreParts.push(`BACKGROUND\n${profile.lore}`);
                            loreParts.push(`LOCAL DISCOUNT\n${profile.discountLabel}${capNote}`);
                        } else {
                            loreParts.push('BACKGROUND\nHigh-value collectible stored in your local planetary hangar.');
                        }
                        addMaskedText(container, -44, -120, 330, 236, {
                            ...CLASSIC_MAC_FONT,
                            fontSize: 10,
                            fill: 0xffffff,
                            lineHeight: 14.5,
                        }, loreParts.join('\n\n'));

                        // Divider strip text
                        addMaskedText(container, -290, 146, 580, 20, {
                            ...CLASSIC_MAC_FONT,
                            fontSize: 10,
                            fill: 0xd4d4d8,
                            align: 'center',
                        }, profile
                            ? `Automatic discount applies at ${planetName}'s Shipyard / Outfitter while stored here.`
                            : 'Click Done to return to Hangar Storage.');

                        // Lower-left tip box (clear of metal button block)
                        addMaskedText(container, -290, 180, 240, 74, {
                            ...CLASSIC_MAC_FONT,
                            fontSize: 9,
                            fill: 0x9ca3af,
                            lineHeight: 14,
                        }, `Tip: Keep 2–3t here for big build discounts, or sell manually when you want credits fast. Space Stations pay +${stationPct}% bonus.`);
                    },
                },
            ],
            buttons: [
                {
                    id: 'done',
                    label: 'Done',
                    width: 64,
                    position: { x: 182, y: 210 },
                    isDefault: true,
                    isCancel: true,
                },
            ],
        });
    }

    private startAnim(baseScale: number): void {
        if (typeof window === 'undefined' || !PIXI.Ticker?.shared) {
            return;
        }
        this.animTime = 0;
        const tick = (ticker: PIXI.Ticker) => {
            if (!this.previewSprite || this.previewSprite.destroyed || !this.container.visible) {
                return;
            }
            this.animTime += Math.min(0.05, ticker.deltaMS * 0.001);
            const sway = 0.94 + 0.06 * Math.abs(Math.cos(this.animTime * 1.1));
            this.previewSprite.scale.set(baseScale * sway, baseScale * (0.98 + 0.02 * Math.sin(this.animTime * 1.6)));
            this.previewSprite.rotation = Math.sin(this.animTime * 0.75) * 0.07;
            this.previewSprite.position.y = -108 + Math.sin(this.animTime * 1.4) * 3.5;
        };
        this.animTick = tick;
        PIXI.Ticker.shared.add(tick);
    }

    private stopAnim(): void {
        if (this.animTick && PIXI.Ticker?.shared) {
            PIXI.Ticker.shared.remove(this.animTick);
            this.animTick = undefined;
        }
        this.previewSprite = undefined;
    }

    override async show(input: HangarInfoInput): Promise<HangarInfoInput> {
        try {
            return await super.show(input);
        } finally {
            this.stopAnim();
        }
    }

    protected override done(): void {
        this.stopAnim();
        super.done();
    }

    override destroy(): void {
        this.stopAnim();
        destroyTextureMap(this.customCanvasTextures);
        super.destroy();
    }
}

const HANGAR_PAGE_SIZE = 6;

/**
 * Physical Per-Planet Hangar Storage showcase built on retail PICT 8507 (614×537):
 * left column shows stored rare materials with crisp artwork thumbnails, while
 * the right side features a HUGE animated 3D hero showcase of the selected item
 * plus its intuitive role tag, origin, and capped discount rules.
 */
export class HangarDialog extends Menu<Entity> {
    private planetData?: PlanetData;
    private selectedIndex = 0;
    private scrollOffset = 0;
    private entries: PlanetHangarEntry[] = [];
    private busy = false;
    private statusMessage = '';
    private previewSeq = 0;
    private heroSprite?: PIXI.Sprite;
    private heroBaseScale = 1;
    private heroAnimTick?: (ticker: PIXI.Ticker) => void;
    private heroAnimTime = 0;
    private readonly customCanvasTextures = new Map<string, PIXI.Texture>();

    private readonly infoDialog: HangarInfoDialog;
    private readonly listContainer = new PIXI.Container();
    private readonly heroContainer = new PIXI.Container();
    private readonly titleText = new PIXI.Text({
        text: 'Planetary Hangar Storage',
        style: {
            ...CLASSIC_MAC_TITLE_FONT,
            fontSize: 12,
            fontWeight: 'bold',
            fill: 0xffffff,
            align: 'center',
        },
    });
    private readonly headerText: PIXI.Text;
    private readonly statusText: PIXI.Text;

    private readonly infoBtn: Button;
    private readonly sellOneBtn: Button;
    private readonly sellAllBtn: Button;
    private readonly doneBtn: Button;

    constructor(gameData: GameData, controlEvents: Observable<ControlEvent>) {
        super(gameData, SHIP_INFO_LAYOUT.background, controlEvents);
        this.infoDialog = new HangarInfoDialog(gameData, controlEvents);

        this.titleText.anchor.set(0.5, 0);
        this.titleText.position.set(0, -254);
        this.container.addChild(this.titleText);

        this.headerText = addMaskedText(this.container, -290, -231, 580, 20, {
            ...CLASSIC_MAC_FONT,
            fontSize: 10,
            fill: 0xb8b8b8,
            align: 'center',
        });

        this.listContainer.position.set(-290, -204);
        this.listContainer.eventMode = 'static';
        this.listContainer.hitArea = new PIXI.Rectangle(0, 0, 290, 336);
        this.listContainer.on('wheel', (event: PIXI.FederatedWheelEvent) => {
            if (this.entries.length <= HANGAR_PAGE_SIZE) return;
            this.scrollBy(event.deltaY > 0 ? 1 : -1);
        });
        this.heroContainer.position.set(10, -204);
        this.container.addChild(this.listContainer, this.heroContainer);

        // Divider strip status line
        this.statusText = addMaskedText(this.container, -290, 147, 580, 18, {
            ...CLASSIC_MAC_FONT,
            fontSize: 10,
            fill: 0xd4d4d8,
            align: 'center',
        });

        // Lower-left concise role legend (clear of metal button block)
        const legendText = RARE_MATERIAL_PROFILES
            .map(p => `${p.symbol} ${p.roleTag}`)
            .join('   •   ');
        addMaskedText(this.container, -290, 182, 240, 74, {
            ...CLASSIC_MAC_FONT,
            fontSize: 9,
            fill: 0x9a9a9a,
            lineHeight: 15,
        }, `COLLECTIBLE ROLES\n${legendText}`);

        // Bottom-right metal button strip (non-overlapping inside PICT 8507)
        this.infoBtn = new Button(gameData, 'Info', 42, { x: -24, y: 210 });
        this.sellOneBtn = new Button(gameData, 'Sell 1t', 52, { x: 52, y: 210 });
        this.sellAllBtn = new Button(gameData, 'Sell All', 52, { x: 138, y: 210 });
        this.doneBtn = new Button(gameData, 'Done', 42, { x: 224, y: 210 });

        this.infoBtn.click.subscribe(() => void this.openSelectedInfo());
        this.sellOneBtn.click.subscribe(() => void this.sellSelected(1));
        this.sellAllBtn.click.subscribe(() => void this.sellSelected(undefined));
        this.doneBtn.click.subscribe(() => this.done());
        this.addButtons({
            info: this.infoBtn,
            sellOne: this.sellOneBtn,
            sellAll: this.sellAllBtn,
            done: this.doneBtn,
        });

        this.controls.controls = {
            up: () => this.moveSelection(-1),
            down: () => this.moveSelection(1),
            properties: () => void this.openSelectedInfo(),
            depart: () => this.done(),
        };
    }

    setPlanetData(planetData: PlanetData | undefined): void {
        this.planetData = planetData;
    }

    override async show(input: Entity): Promise<Entity> {
        await this.buildPromise;
        this.setInput(input);
        this.statusMessage = '';
        this.selectedIndex = 0;
        this.scrollOffset = 0;
        this.renderInventory();
        try {
            return await super.show(input);
        } finally {
            this.stopHeroAnim();
        }
    }

    private startHeroAnim(baseScale: number): void {
        this.stopHeroAnim();
        this.heroBaseScale = baseScale;
        if (typeof window === 'undefined' || !PIXI.Ticker?.shared) {
            return;
        }
        this.heroAnimTime = 0;
        const tick = (ticker: PIXI.Ticker) => {
            if (!this.heroSprite || this.heroSprite.destroyed || !this.container.visible) {
                return;
            }
            this.heroAnimTime += Math.min(0.05, ticker.deltaMS * 0.001);
            const sway = 0.91 + 0.09 * Math.abs(Math.cos(this.heroAnimTime * 1.15));
            const pulse = 1 + 0.025 * Math.sin(this.heroAnimTime * 1.9);
            this.heroSprite.scale.set(this.heroBaseScale * sway * pulse, this.heroBaseScale * pulse);
            this.heroSprite.rotation = Math.sin(this.heroAnimTime * 0.85) * 0.09;
            this.heroSprite.position.y = 98 + Math.sin(this.heroAnimTime * 1.5) * 4;
        };
        this.heroAnimTick = tick;
        PIXI.Ticker.shared.add(tick);
    }

    private stopHeroAnim(): void {
        if (this.heroAnimTick && PIXI.Ticker?.shared) {
            PIXI.Ticker.shared.remove(this.heroAnimTick);
            this.heroAnimTick = undefined;
        }
        this.heroSprite = undefined;
    }

    private clampScrollToSelection(): void {
        const maxOffset = Math.max(0, this.entries.length - HANGAR_PAGE_SIZE);
        if (this.selectedIndex < this.scrollOffset) {
            this.scrollOffset = this.selectedIndex;
        } else if (this.selectedIndex >= this.scrollOffset + HANGAR_PAGE_SIZE) {
            this.scrollOffset = this.selectedIndex - HANGAR_PAGE_SIZE + 1;
        }
        this.scrollOffset = Math.max(0, Math.min(maxOffset, this.scrollOffset));
    }

    private scrollBy(delta: number): void {
        const maxOffset = Math.max(0, this.entries.length - HANGAR_PAGE_SIZE);
        const next = Math.max(0, Math.min(maxOffset, this.scrollOffset + delta));
        if (next === this.scrollOffset) return;
        this.scrollOffset = next;
        if (this.selectedIndex < this.scrollOffset) {
            this.selectedIndex = this.scrollOffset;
        } else if (this.selectedIndex >= this.scrollOffset + HANGAR_PAGE_SIZE) {
            this.selectedIndex = this.scrollOffset + HANGAR_PAGE_SIZE - 1;
        }
        this.renderInventory();
    }

    private moveSelection(delta: number): void {
        if (this.entries.length === 0) return;
        this.selectedIndex = (this.selectedIndex + delta + this.entries.length) % this.entries.length;
        this.clampScrollToSelection();
        this.renderInventory();
    }

    private selectedEntry(): PlanetHangarEntry | undefined {
        if (this.entries.length === 0) return undefined;
        const clamped = Math.max(0, Math.min(this.entries.length - 1, this.selectedIndex));
        this.selectedIndex = clamped;
        return this.entries[clamped];
    }

    private clearChildrenDestroy(container: PIXI.Container): void {
        for (const child of container.removeChildren()) {
            child.destroy({ children: true });
        }
    }

    private renderInventory(): void {
        this.clearChildrenDestroy(this.listContainer);
        this.clearChildrenDestroy(this.heroContainer);
        this.stopHeroAnim();
        const seq = ++this.previewSeq;

        const playerState = this.input?.components.get(PlayerStateComponent);
        const planetId = this.planetData?.id ?? playerState?.lastLandedPlanet ?? '';
        const planetName = this.planetData?.name ?? planetId;
        const isStation = isSpaceStationStellar(this.planetData);
        const stationPct = conquestStationBonusPercent(Boolean(playerState && isFfaMegaMode(playerState)));
        const stationBonus = isStation ? (1 + stationPct / 100) : 1;

        this.entries = getPlanetHangarInventory(playerState?.planetHangar, planetId);
        const totalTons = this.entries.reduce((sum, e) => sum + e.tons, 0);
        const otherHangars = summarizeOtherPlanetHangars(
            playerState?.planetHangar,
            planetId,
            id => getMegaHubSpec(id)?.name ?? this.gameData.data.Planet.getCached(id)?.name ?? id,
        );
        const otherSummaryCompact = otherHangars.length > 0
            ? otherHangars.slice(0, 3).map(h => {
                const top = h.items.slice(0, 2).map(it => `${it.tons}t ${it.profile?.symbol ?? it.commodity}`).join(', ');
                return `${h.planetName}: ${top}${h.items.length > 2 ? '…' : ''}`;
            }).join('  •  ')
            : undefined;

        this.titleText.text = `${planetName} — Hangar Storage`;
        this.headerText.text = `Credits: ${formatPrice(Math.floor(playerState?.credits ?? 0))}   •   Stored at ${planetName}: ${totalTons}t`
            + (isStation ? `   •   Station +${stationPct}% Bonus` : '');
        this.statusText.text = this.statusMessage
            || (otherSummaryCompact
                ? `Other Hangars: ${otherSummaryCompact}`
                : 'Select a collectible to inspect its 3D model, discount role, or sell manually.');
        this.statusText.style.fill = this.statusMessage ? 0xffff00 : 0xd4d4d8;

        if (this.entries.length === 0) {
            const emptyBox = new PIXI.Graphics()
                .rect(0, 0, 580, 326)
                .fill({ color: 0x060608, alpha: 0.92 })
                .stroke({ color: 0x3b4048, width: 1 });
            this.listContainer.addChild(emptyBox);

            const shownOtherHangars = otherHangars.slice(0, 4);
            const otherVaultLines = shownOtherHangars.length > 0
                ? `\n\nVaulted at other ports:\n${shownOtherHangars.map(h => {
                    const list = h.items.slice(0, 3)
                        .map(it => `${it.tons}t ${it.profile?.symbol ?? it.commodity}`)
                        .join(', ');
                    const moreItems = h.items.length > 3 ? '…' : '';
                    return `• ${h.planetName} (${h.totalTons}t): ${list}${moreItems}`;
                }).join('\n')}${otherHangars.length > shownOtherHangars.length ? `\n+${otherHangars.length - shownOtherHangars.length} more ports` : ''}`
                : '';

            const emptyMask = new PIXI.Graphics()
                .rect(8, 8, 564, 310)
                .fill(0xffffff);
            const emptyText = new PIXI.Text({
                text: `No rare collectibles stored at ${planetName} yet.\n\nMine comets, Mercury, Charon, outer dwarf planets (Pluto, Haumea, Makemake, Eris, 2026 ED138),\nor combat salvage — rare drops auto-store here when you land!${otherVaultLines}`,
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 10,
                    fill: 0xb8b8b8,
                    lineHeight: 17,
                    align: 'center',
                    wordWrap: true,
                    wordWrapWidth: 520,
                },
            });
            emptyText.anchor.set(0.5);
            emptyText.position.set(290, 160);
            emptyText.mask = emptyMask;
            this.listContainer.addChild(emptyMask, emptyText);

            this.infoBtn.state = 'grey';
            this.sellOneBtn.state = 'grey';
            this.sellAllBtn.state = 'grey';
            return;
        }

        const selected = this.selectedEntry();
        const canAct = Boolean(selected) && !this.busy;
        this.infoBtn.state = canAct ? 'normal' : 'grey';
        this.sellOneBtn.state = canAct ? 'normal' : 'grey';
        this.sellAllBtn.state = canAct ? 'normal' : 'grey';

        // Left column: selectable rows with artwork thumbnails (paginated/scrollable)
        this.clampScrollToSelection();
        const hasPagination = this.entries.length > HANGAR_PAGE_SIZE;
        const rowHeight = hasPagination ? 47 : 50;
        const rowGap = hasPagination ? 4 : 5;
        const visibleCount = Math.min(HANGAR_PAGE_SIZE, this.entries.length - this.scrollOffset);
        for (let slot = 0; slot < visibleCount; slot++) {
            const i = this.scrollOffset + slot;
            const entry = this.entries[i]!;
            const profile = entry.profile ?? getRareMaterialProfile(entry.commodity);
            const isSelected = i === this.selectedIndex;
            const y = slot * (rowHeight + rowGap);
            const row = new PIXI.Container();
            row.position.set(0, y);
            row.eventMode = 'static';
            row.cursor = 'pointer';

            const bg = new PIXI.Graphics()
                .rect(0, 0, 286, rowHeight)
                .fill({
                    color: isSelected ? 0x1e2228 : 0x090a0c,
                    alpha: isSelected ? 0.96 : 0.88,
                })
                .stroke({
                    color: isSelected ? 0x9ca3af : 0x2f333a,
                    width: 1,
                });
            row.addChild(bg);

            // Row thumbnail well (38x38)
            const thumbSize = hasPagination ? 38 : 40;
            const thumbY = Math.floor((rowHeight - thumbSize) / 2);
            const thumbBg = new PIXI.Graphics()
                .rect(6, thumbY, thumbSize, thumbSize)
                .fill({ color: 0x040406, alpha: 0.98 })
                .stroke({ color: 0x3a3f47, width: 0.8, alpha: 0.85 });
            row.addChild(thumbBg);

            const rowIndex = i;
            void resolveCollectiblePreviewTexture(
                this.gameData, entry, this.customCanvasTextures,
            ).then(tex => {
                if (!tex || seq !== this.previewSeq || row.destroyed) return;
                const sp = new PIXI.Sprite(tex);
                sp.anchor.set(0.5);
                const fit = Math.min(
                    (thumbSize - 6) / Math.max(1, tex.width),
                    (thumbSize - 6) / Math.max(1, tex.height),
                );
                sp.scale.set(fit);
                sp.position.set(6 + thumbSize / 2, thumbY + thumbSize / 2);
                row.addChild(sp);
            });

            const label = new PIXI.Text({
                text: `${entry.tons}t  ${entry.commodity}`,
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 10,
                    fontWeight: isSelected ? 'bold' : 'normal',
                    fill: entry.rarity === 'jackpot' ? 0xe8e2cc : 0xffffff,
                },
            });
            label.position.set(54, 7);
            row.addChild(label);

            const estTotal = Math.round(entry.tons * entry.basePrice * stationBonus);
            const valueLabel = new PIXI.Text({
                text: `~${formatPrice(estTotal)}`,
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 9,
                    fill: 0xc8ccd2,
                },
            });
            valueLabel.position.set(54, rowHeight - 17);
            row.addChild(valueLabel);

            const roleTag = new PIXI.Text({
                text: profile ? `${profile.symbol} ${profile.roleTag}` : entry.rarity.toUpperCase(),
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 9,
                    fill: 0x9a9fa8,
                },
            });
            roleTag.anchor.set(1, 0);
            roleTag.position.set(278, rowHeight - 17);
            row.addChild(roleTag);

            row.on('pointertap', () => {
                if (this.busy) return;
                this.selectedIndex = rowIndex;
                this.renderInventory();
            });
            this.listContainer.addChild(row);
        }

        if (hasPagination) {
            const pagerY = visibleCount * (rowHeight + rowGap) + 2;
            const rangeStart = this.scrollOffset + 1;
            const rangeEnd = this.scrollOffset + visibleCount;
            const canPrev = this.scrollOffset > 0;
            const canNext = this.scrollOffset + HANGAR_PAGE_SIZE < this.entries.length;

            const makePagerBtn = (text: string, x: number, enabled: boolean, delta: number) => {
                const btn = new PIXI.Text({
                    text,
                    style: {
                        ...CLASSIC_MAC_FONT,
                        fontSize: 9,
                        fontWeight: 'bold',
                        fill: enabled ? 0xe8df7a : 0x525864,
                    },
                });
                btn.position.set(x, pagerY);
                if (enabled) {
                    btn.eventMode = 'static';
                    btn.cursor = 'pointer';
                    btn.on('pointertap', () => this.scrollBy(delta));
                }
                this.listContainer.addChild(btn);
            };
            makePagerBtn('▲ Prev', 4, canPrev, -HANGAR_PAGE_SIZE);
            const countText = new PIXI.Text({
                text: `${rangeStart}–${rangeEnd} of ${this.entries.length}`,
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 9,
                    fill: 0x9a9fa8,
                },
            });
            countText.anchor.set(0.5, 0);
            countText.position.set(143, pagerY);
            this.listContainer.addChild(countText);
            makePagerBtn('Next ▼', 242, canNext, HANGAR_PAGE_SIZE);
        }

        // Right column: classic EV Nova monochrome display frame for the 3D collectible artwork
        if (selected) {
            const prof = selected.profile ?? getRareMaterialProfile(selected.commodity);
            const stageBg = new PIXI.Graphics()
                .rect(0, 0, 280, 198)
                .fill({ color: 0x050507, alpha: 0.96 })
                .stroke({ color: 0x4b525c, width: 1, alpha: 0.9 });
            this.heroContainer.addChild(stageBg);

            const roleBadge = new PIXI.Text({
                text: prof ? `${prof.symbol} ${prof.roleTag.toUpperCase()}` : selected.rarity.toUpperCase(),
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 9,
                    fontWeight: 'bold',
                    fill: selected.rarity === 'jackpot' ? 0xe8e2cc : 0xb8b8b8,
                },
            });
            roleBadge.anchor.set(0.5, 0);
            roleBadge.position.set(140, 8);
            this.heroContainer.addChild(roleBadge);

            const estUnit = Math.round(selected.basePrice * stationBonus);
            const capText = prof && selected.tons > prof.requiredTons
                ? `Ready (${selected.tons}t held — max ${prof.requiredTons}t used per build)`
                : prof
                    ? `Needs ${prof.requiredTons}t for discount (${selected.tons}/${prof.requiredTons}t stored)`
                    : 'Stored locally';
            const infoLines = [
                `${selected.commodity}  •  ${selected.tons}t`,
                `~${formatPrice(estUnit)} / ton  (${formatPrice(estUnit * selected.tons)} total)`,
                prof ? prof.discountLabel : '',
                capText,
                prof ? `Found: ${prof.origin}` : '',
            ].filter(Boolean).join('\n');

            addMaskedText(this.heroContainer, 4, 208, 272, 118, {
                ...CLASSIC_MAC_FONT,
                fontSize: 10,
                fill: 0xffffff,
                lineHeight: 15.5,
            }, infoLines);

            void resolveCollectiblePreviewTexture(
                this.gameData, selected, this.customCanvasTextures,
            ).then(tex => {
                if (!tex || seq !== this.previewSeq || this.heroContainer.destroyed) return;
                const sp = new PIXI.Sprite(tex);
                sp.anchor.set(0.5);
                const fit = Math.min(164 / Math.max(1, tex.width), 164 / Math.max(1, tex.height));
                sp.scale.set(fit);
                sp.position.set(140, 98);
                this.heroContainer.addChild(sp);
                this.heroSprite = sp;
                this.startHeroAnim(fit);
            });
        }
    }

    private async openSelectedInfo(): Promise<void> {
        const entry = this.selectedEntry();
        if (!entry || this.busy) return;
        this.suspendControls();
        this.stopHeroAnim();
        this.container.addChild(this.infoDialog.container);
        try {
            const playerState = this.input?.components.get(PlayerStateComponent);
            await this.infoDialog.show({
                entry,
                planetName: this.planetData?.name ?? 'this port',
                isStation: isSpaceStationStellar(this.planetData),
                stationBonusPercent: conquestStationBonusPercent(Boolean(playerState && isFfaMegaMode(playerState))),
            });
        } catch (error) {
            console.warn('Failed to display hangar collectible info dialog', error);
        } finally {
            if (this.infoDialog.container.parent === this.container) {
                this.container.removeChild(this.infoDialog.container);
            }
            this.resumeControls();
            this.renderInventory();
        }
    }

    private async sellSelected(quantity: number | undefined): Promise<void> {
        const entry = this.selectedEntry();
        const playerState = this.input?.components.get(PlayerStateComponent);
        const planetId = this.planetData?.id ?? playerState?.lastLandedPlanet;
        if (!entry || !playerState || !planetId || this.busy) {
            return;
        }
        this.busy = true;
        this.renderInventory();
        try {
            const sellTons = quantity !== undefined ? Math.min(entry.tons, quantity) : entry.tons;
            let earned = 0;
            if (playerState.combatResources) {
                const receipt = await combatSellHangarItem(
                    playerState,
                    planetId,
                    entry.commodity,
                    sellTons,
                );
                earned = receipt.soldHangarCredits ?? 0;
            } else if (playerState.planetHangar) {
                const removed = removePlanetHangarTons(
                    playerState.planetHangar,
                    planetId,
                    entry.commodity,
                    sellTons,
                );
                const stationPct = conquestStationBonusPercent(isFfaMegaMode(playerState));
                const stationMult = isSpaceStationStellar(this.planetData)
                    ? (1 + stationPct / 100)
                    : 1;
                earned = Math.round(removed * entry.basePrice * stationMult);
                playerState.credits += earned;
            }
            this.statusMessage = `Sold ${sellTons}t ${entry.commodity} for +${formatPrice(earned)}!`;
            playSpaceportSound(this.gameData, 'nova:151');
        } catch (error) {
            this.statusMessage = error instanceof Error ? error.message : 'Sale failed.';
        } finally {
            this.busy = false;
            this.renderInventory();
        }
    }

    protected override done(): void {
        if (!this.busy) {
            this.stopHeroAnim();
            super.done();
        }
    }

    override destroy(): void {
        this.previewSeq++;
        this.stopHeroAnim();
        this.infoDialog.destroy();
        destroyTextureMap(this.customCanvasTextures);
        super.destroy();
    }
}

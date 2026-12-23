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
    CONQUEST_STATION_BONUS_PERCENT,
    getPlanetHangarInventory,
    getRareMaterialProfile,
    isSpaceStationStellar,
    PlanetHangarEntry,
    RARE_MATERIAL_PROFILES,
    removePlanetHangarTons,
} from '../nova_plugin/conquest_cargo';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { Button } from './button';
import { ClassicDialog, CLASSIC_MAC_FONT, CLASSIC_MAC_TITLE_FONT } from './classic_dialog';
import { Menu } from './menu';
import { formatPrice } from './outfitter';
import { SHIP_INFO_LAYOUT } from './ship_info_layout';

export interface HangarInfoInput {
    readonly entry: PlanetHangarEntry;
    readonly planetName: string;
    readonly isStation: boolean;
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
            const canvas = document.createElement('canvas');
            canvas.width = 160;
            canvas.height = 160;
            const ctx = canvas.getContext('2d');
            if (ctx) {
                renderOre3DToCanvas(ctx, 160, spec, 0.55);
                return PIXI.Texture.from(canvas);
            }
        }
    } catch {
        // Headless test environments gracefully omit preview textures
    }
    return undefined;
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
                fontSize: 14,
                fontWeight: 'bold',
                fill: input.entry.rarity === 'jackpot' ? 0xfcd34d : 0x67e8f9,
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
                        const { entry, planetName, isStation } = input;
                        const profile = entry.profile ?? getRareMaterialProfile(entry.commodity);
                        const rarityTag = entry.rarity === 'jackpot' ? 'JACKPOT COLLECTIBLE' : 'RARE MATERIAL';
                        const unitPrice = Math.round(
                            entry.basePrice * (isStation ? (1 + CONQUEST_STATION_BONUS_PERCENT / 100) : 1),
                        );

                        // Big hero showcase box inside upper pane
                        const box = new PIXI.Graphics()
                            .roundRect(-288, -220, 224, 224, 8)
                            .fill({ color: 0x060c18, alpha: 0.96 })
                            .stroke({
                                color: entry.rarity === 'jackpot' ? 0xf59e0b : 0x38bdf8,
                                width: 1.6,
                                alpha: 0.8,
                            });
                        container.addChild(box);

                        const tex = await resolveCollectiblePreviewTexture(gameData, entry);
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
                            fontSize: 11,
                            fill: entry.rarity === 'jackpot' ? 0xfde68a : 0x7dd3fc,
                            lineHeight: 18,
                        }, [
                            `${rarityTag}  •  ${roleLine}`,
                            `Stored at ${planetName}: ${entry.tons}t`,
                            `Sell Value: ~${formatPrice(unitPrice)} / ton${isStation ? ' (+25% Station)' : ''}`,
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
                            fill: 0xf1f5f9,
                            lineHeight: 15,
                        }, loreParts.join('\n\n'));

                        // Divider strip text
                        addMaskedText(container, -290, 146, 580, 20, {
                            ...CLASSIC_MAC_FONT,
                            fontSize: 10,
                            fill: 0x86efac,
                            align: 'center',
                        }, profile
                            ? `Automatic discount applies at ${planetName}'s Shipyard / Outfitter while stored here.`
                            : 'Click Done to return to Hangar Storage.');

                        // Lower-left tip box (clear of metal button block)
                        addMaskedText(container, -290, 180, 240, 74, {
                            ...CLASSIC_MAC_FONT,
                            fontSize: 9,
                            fill: 0x94a3b8,
                            lineHeight: 14,
                        }, 'Tip: Keep 2–3t here for big build discounts, or sell manually when you want credits fast. Space Stations pay +25% bonus.');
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
}

/**
 * Physical Per-Planet Hangar Storage showcase built on retail PICT 8507 (614×537):
 * left column shows stored rare materials with crisp artwork thumbnails, while
 * the right side features a HUGE animated 3D hero showcase of the selected item
 * plus its intuitive role tag, origin, and capped discount rules.
 */
export class HangarDialog extends Menu<Entity> {
    private planetData?: PlanetData;
    private selectedIndex = 0;
    private entries: PlanetHangarEntry[] = [];
    private busy = false;
    private statusMessage = '';
    private previewSeq = 0;
    private heroSprite?: PIXI.Sprite;
    private heroBaseScale = 1;
    private heroAnimTick?: (ticker: PIXI.Ticker) => void;
    private heroAnimTime = 0;

    private readonly infoDialog: HangarInfoDialog;
    private readonly listContainer = new PIXI.Container();
    private readonly heroContainer = new PIXI.Container();
    private readonly titleText = new PIXI.Text({
        text: 'Planetary Hangar Storage',
        style: {
            ...CLASSIC_MAC_TITLE_FONT,
            fontSize: 13,
            fontWeight: 'bold',
            fill: 0x7dd3fc,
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
            fill: 0xcbd5e1,
            align: 'center',
        });

        this.listContainer.position.set(-290, -204);
        this.heroContainer.position.set(10, -204);
        this.container.addChild(this.listContainer, this.heroContainer);

        // Divider strip status line
        this.statusText = addMaskedText(this.container, -290, 147, 580, 18, {
            ...CLASSIC_MAC_FONT,
            fontSize: 10,
            fill: 0x86efac,
            align: 'center',
        });

        // Lower-left concise role legend (clear of metal button block)
        const legendText = RARE_MATERIAL_PROFILES
            .map(p => `${p.symbol} ${p.roleTag}`)
            .join('   •   ');
        addMaskedText(this.container, -290, 182, 240, 74, {
            ...CLASSIC_MAC_FONT,
            fontSize: 9,
            fill: 0x94a3b8,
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

    private moveSelection(delta: number): void {
        if (this.entries.length === 0) return;
        this.selectedIndex = (this.selectedIndex + delta + this.entries.length) % this.entries.length;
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
        const stationBonus = isStation ? (1 + CONQUEST_STATION_BONUS_PERCENT / 100) : 1;

        this.entries = getPlanetHangarInventory(playerState?.planetHangar, planetId);
        const totalTons = this.entries.reduce((sum, e) => sum + e.tons, 0);

        this.titleText.text = `${planetName} — Hangar Storage`;
        this.headerText.text = `Credits: ${formatPrice(Math.floor(playerState?.credits ?? 0))}   •   Stored at ${planetName}: ${totalTons}t`
            + (isStation ? '   •   Station +25% Bonus' : '');
        this.statusText.text = this.statusMessage || 'Select a collectible to inspect its 3D model, discount role, or sell manually.';

        if (this.entries.length === 0) {
            const emptyBox = new PIXI.Graphics()
                .roundRect(0, 0, 580, 326, 8)
                .fill({ color: 0x070e1c, alpha: 0.9 })
                .stroke({ color: 0x334155, width: 1.2 });
            this.listContainer.addChild(emptyBox);

            const emptyText = new PIXI.Text({
                text: `No rare collectibles stored at ${planetName} yet.\n\nMine comets, Sol dwarf planets (Ceres, Pluto, Haumea, Makemake, Eris, 2026 ED138),\nor combat salvage — rare drops auto-store here when you land!`,
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 11,
                    fill: 0x94a3b8,
                    lineHeight: 18,
                    align: 'center',
                    wordWrap: true,
                    wordWrapWidth: 500,
                },
            });
            emptyText.anchor.set(0.5);
            emptyText.position.set(290, 160);
            this.listContainer.addChild(emptyText);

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

        // Left column: selectable rows with artwork thumbnails
        const rowHeight = 50;
        const maxRows = Math.min(6, this.entries.length);
        for (let i = 0; i < maxRows; i++) {
            const entry = this.entries[i]!;
            const profile = entry.profile ?? getRareMaterialProfile(entry.commodity);
            const isSelected = i === this.selectedIndex;
            const y = i * (rowHeight + 5);
            const row = new PIXI.Container();
            row.position.set(0, y);
            row.eventMode = 'static';
            row.cursor = 'pointer';

            const accent = entry.rarity === 'jackpot' ? 0xfbbf24 : 0x38bdf8;
            const bg = new PIXI.Graphics()
                .roundRect(0, 0, 286, rowHeight, 5)
                .fill({
                    color: isSelected ? 0x16314c : 0x0a1322,
                    alpha: isSelected ? 0.96 : 0.85,
                })
                .stroke({
                    color: isSelected ? accent : 0x334155,
                    width: isSelected ? 1.5 : 0.9,
                });
            row.addChild(bg);

            // Row thumbnail well (40x40)
            const thumbBg = new PIXI.Graphics()
                .roundRect(6, 5, 40, 40, 4)
                .fill({ color: 0x050a14, alpha: 0.95 })
                .stroke({ color: accent, width: 0.8, alpha: 0.45 });
            row.addChild(thumbBg);

            const rowIndex = i;
            void resolveCollectiblePreviewTexture(this.gameData, entry).then(tex => {
                if (!tex || seq !== this.previewSeq || row.destroyed) return;
                const sp = new PIXI.Sprite(tex);
                sp.anchor.set(0.5);
                const fit = Math.min(34 / Math.max(1, tex.width), 34 / Math.max(1, tex.height));
                sp.scale.set(fit);
                sp.position.set(26, 25);
                row.addChild(sp);
            });

            const label = new PIXI.Text({
                text: `${entry.tons}t  ${entry.commodity}`,
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 10,
                    fontWeight: 'bold',
                    fill: entry.rarity === 'jackpot' ? 0xfcd34d : 0x7dd3fc,
                },
            });
            label.position.set(54, 8);
            row.addChild(label);

            const estTotal = Math.round(entry.tons * entry.basePrice * stationBonus);
            const valueLabel = new PIXI.Text({
                text: `~${formatPrice(estTotal)}`,
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 9,
                    fill: 0x86efac,
                },
            });
            valueLabel.position.set(54, 32);
            row.addChild(valueLabel);

            const roleTag = new PIXI.Text({
                text: profile ? `${profile.symbol} ${profile.roleTag}` : entry.rarity.toUpperCase(),
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 9,
                    fill: 0xcbd5e1,
                },
            });
            roleTag.anchor.set(1, 0);
            roleTag.position.set(278, 32);
            row.addChild(roleTag);

            row.on('pointertap', () => {
                if (this.busy) return;
                this.selectedIndex = rowIndex;
                this.renderInventory();
            });
            this.listContainer.addChild(row);
        }

        // Right column: HUGE live-animated collectible hero showcase!
        if (selected) {
            const prof = selected.profile ?? getRareMaterialProfile(selected.commodity);
            const accent = selected.rarity === 'jackpot' ? 0xfbbf24 : 0x38bdf8;
            const stageBg = new PIXI.Graphics()
                .roundRect(0, 0, 280, 198, 8)
                .fill({ color: 0x050b16, alpha: 0.96 })
                .stroke({ color: accent, width: 1.5, alpha: 0.8 });
            this.heroContainer.addChild(stageBg);

            // Subtle radial spotlight behind the floating hero item
            const glow = new PIXI.Graphics()
                .circle(140, 98, 66)
                .fill({ color: accent, alpha: 0.09 })
                .circle(140, 98, 42)
                .fill({ color: accent, alpha: 0.08 });
            this.heroContainer.addChild(glow);

            const roleBadge = new PIXI.Text({
                text: prof ? `${prof.symbol} ${prof.roleTag.toUpperCase()}` : selected.rarity.toUpperCase(),
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 9,
                    fontWeight: 'bold',
                    fill: accent,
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
                fill: 0xe2e8f0,
                lineHeight: 16,
            }, infoLines);

            void resolveCollectiblePreviewTexture(this.gameData, selected).then(tex => {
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
            await this.infoDialog.show({
                entry,
                planetName: this.planetData?.name ?? 'this port',
                isStation: isSpaceStationStellar(this.planetData),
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
                const stationMult = isSpaceStationStellar(this.planetData)
                    ? (1 + CONQUEST_STATION_BONUS_PERCENT / 100)
                    : 1;
                earned = Math.round(removed * entry.basePrice * stationMult);
                playerState.credits += earned;
            }
            this.statusMessage = `Sold ${sellTons}t ${entry.commodity} for +${formatPrice(earned)}!`;
            void this.gameData.data.Sound?.get('nova:151').then(s => s.play({ volume: 0.8 })).catch(() => {});
        } catch (error) {
            this.statusMessage = error instanceof Error ? error.message : 'Sale failed.';
        } finally {
            this.busy = false;
            this.renderInventory();
        }
    }

    protected override done(): void {
        if (!this.busy) {
            super.done();
        }
    }
}

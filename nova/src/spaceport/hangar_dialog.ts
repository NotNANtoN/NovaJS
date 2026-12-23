import { PlanetData } from 'novadatainterface/PlanetData';
import { Entity } from 'nova_ecs/entity';
import * as PIXI from 'pixi.js';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { oreVisualSpec, renderOre3DToCanvas } from '../display/ore_display_plugin';
import { combatSellHangarItem } from '../nova_plugin/combat_resources';
import {
    CONQUEST_STATION_BONUS_PERCENT,
    getPlanetHangarInventory,
    getRareMaterialProfile,
    isSpaceStationStellar,
    PlanetHangarEntry,
    removePlanetHangarTons,
} from '../nova_plugin/conquest_cargo';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { Button } from './button';
import { ClassicDialog, CLASSIC_MAC_FONT, CLASSIC_MAC_TITLE_FONT } from './classic_dialog';
import { Menu } from './menu';
import { formatPrice } from './outfitter';

export interface HangarInfoInput {
    readonly entry: PlanetHangarEntry;
    readonly planetName: string;
    readonly isStation: boolean;
}

/**
 * Ship-Info-style inspection dialog for any rare/jackpot collectible stored
 * in a planet's Hangar: renders a large 3D preview of the collectible along
 * with its grounded Hard-SF origin, background lore, and local Shipyard /
 * Outfitter fabrication discount rules.
 */
export class HangarInfoDialog extends ClassicDialog<HangarInfoInput> {
    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            background: 'nova:8525',
            title: input => input.entry.commodity,
            titlePosition: { x: 0, y: -188 },
            titleStyle: input => ({
                ...CLASSIC_MAC_TITLE_FONT,
                fontSize: 13,
                fontWeight: 'bold',
                fill: input.entry.rarity === 'jackpot' ? 0xfcd34d : 0x67e8f9,
                align: 'center',
            }),
            sections: [
                {
                    type: 'custom',
                    id: 'hangarInfoBody',
                    render: async (container, input) => {
                        container.removeChildren();
                        const { entry, planetName, isStation } = input;
                        const profile = entry.profile ?? getRareMaterialProfile(entry.commodity);
                        const rarityTag = entry.rarity === 'jackpot' ? 'JACKPOT COLLECTIBLE' : 'RARE MATERIAL';
                        const unitPrice = Math.round(
                            entry.basePrice * (isStation ? (1 + CONQUEST_STATION_BONUS_PERCENT / 100) : 1),
                        );

                        // Large 3D preview box on upper-left
                        const previewBg = new PIXI.Graphics()
                            .roundRect(-195, -155, 118, 118, 6)
                            .fill({ color: 0x070d17, alpha: 0.92 })
                            .stroke({
                                color: entry.rarity === 'jackpot' ? 0xf59e0b : 0x38bdf8,
                                width: 1.2,
                                alpha: 0.75,
                            });
                        container.addChild(previewBg);

                        try {
                            if (typeof document !== 'undefined') {
                                const spec = oreVisualSpec(entry.commodity, entry.rarity);
                                const canvas = document.createElement('canvas');
                                canvas.width = 96;
                                canvas.height = 96;
                                const ctx = canvas.getContext('2d');
                                if (ctx) {
                                    renderOre3DToCanvas(ctx, 96, spec, 0.55);
                                    const sprite = new PIXI.Sprite(PIXI.Texture.from(canvas));
                                    sprite.anchor.set(0.5);
                                    sprite.position.set(-136, -96);
                                    container.addChild(sprite);
                                }
                            }
                        } catch {
                            // Headless test environments without 2D canvas gracefully skip preview
                        }

                        // Metadata column next to the 3D preview
                        const metaText = new PIXI.Text({
                            text: [
                                rarityTag,
                                `Stored at ${planetName}: ${entry.tons}t`,
                                `Local Sell Value: ~${formatPrice(unitPrice)} / ton${isStation ? ' (+25% Station)' : ''}`,
                                `Total Value: ~${formatPrice(unitPrice * entry.tons)}`,
                            ].join('\n'),
                            style: {
                                ...CLASSIC_MAC_FONT,
                                fontSize: 10,
                                fill: 0xe2e8f0,
                                lineHeight: 16,
                                wordWrap: true,
                                wordWrapWidth: 268,
                            },
                        });
                        metaText.position.set(-64, -148);
                        container.addChild(metaText);

                        const sections: string[] = [];
                        if (profile) {
                            sections.push(`PRIMARY SOURCES\n${profile.origin}`);
                            sections.push(`BACKGROUND\n${profile.lore}`);
                            sections.push(`LOCAL FABRICATION DISCOUNT\n${profile.discountLabel}\n(Applied automatically at ${planetName}'s Shipyard or Outfitter while stored here.)`);
                        } else {
                            sections.push('BACKGROUND\nHigh-value deep-space collectible stored in your local planetary hangar bay. Sell manually for credits or hold for local fabrication.');
                        }

                        const bodyText = new PIXI.Text({
                            text: sections.join('\n\n'),
                            style: {
                                ...CLASSIC_MAC_FONT,
                                fontSize: 10,
                                fill: 0xf8fafc,
                                lineHeight: 15,
                                wordWrap: true,
                                wordWrapWidth: 392,
                            },
                        });
                        bodyText.position.set(-195, -22);
                        container.addChild(bodyText);
                    },
                },
            ],
            buttons: [
                {
                    id: 'done',
                    label: 'Done',
                    width: 72,
                    position: { x: 130, y: 174 },
                    isDefault: true,
                    isCancel: true,
                },
            ],
        });

        const bgContainer = new PIXI.Container();
        const topCap = gameData.spriteFromPict('nova:8524');
        topCap.anchor.set(0.5, 0);
        topCap.position.set(0, -207);

        const middle = gameData.spriteFromPict('nova:8525');
        middle.anchor.set(0.5, 0);
        middle.position.set(0, -198);

        const bottomCap = gameData.spriteFromPict('nova:8526');
        bottomCap.anchor.set(0.5, 0);
        bottomCap.position.set(0, 167);

        bgContainer.addChild(topCap, middle, bottomCap);
        bgContainer.eventMode = 'static';
        if (this.container.children.length > 0) {
            this.container.removeChildAt(0);
        }
        this.container.addChildAt(bgContainer, 0);
    }
}

/**
 * Physical Per-Planet Hangar Storage dialog shown inside Arena / Conquest
 * Spaceports: lets pilots inspect rare collectibles stored on THIS planet
 * (with Info backstory/discount details) or sell them manually for credits.
 */
export class HangarDialog extends Menu<Entity> {
    private planetData?: PlanetData;
    private selectedIndex = 0;
    private entries: PlanetHangarEntry[] = [];
    private busy = false;
    private statusMessage = '';

    private readonly infoDialog: HangarInfoDialog;
    private readonly listContainer = new PIXI.Container();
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
    private readonly headerText = new PIXI.Text({
        text: '',
        style: {
            ...CLASSIC_MAC_FONT,
            fontSize: 10,
            fill: 0xcbd5e1,
            align: 'left',
            wordWrap: true,
            wordWrapWidth: 396,
        },
    });
    private readonly statusText = new PIXI.Text({
        text: '',
        style: {
            ...CLASSIC_MAC_FONT,
            fontSize: 10,
            fill: 0x86efac,
            align: 'left',
            wordWrap: true,
            wordWrapWidth: 396,
        },
    });

    private readonly infoBtn: Button;
    private readonly sellOneBtn: Button;
    private readonly sellAllBtn: Button;
    private readonly doneBtn: Button;

    constructor(gameData: GameData, controlEvents: Observable<ControlEvent>) {
        super(gameData, 'nova:8525', controlEvents);
        this.infoDialog = new HangarInfoDialog(gameData, controlEvents);

        // Assemble authentic 3-part EV Nova retail briefing frame (8524 + 8525 + 8526)
        const bgContainer = new PIXI.Container();
        const topCap = gameData.spriteFromPict('nova:8524');
        topCap.anchor.set(0.5, 0);
        topCap.position.set(0, -207);

        const middle = gameData.spriteFromPict('nova:8525');
        middle.anchor.set(0.5, 0);
        middle.position.set(0, -198);

        const bottomCap = gameData.spriteFromPict('nova:8526');
        bottomCap.anchor.set(0.5, 0);
        bottomCap.position.set(0, 167);

        bgContainer.addChild(topCap, middle, bottomCap);
        bgContainer.eventMode = 'static';
        if (this.container.children.length > 0) {
            this.container.removeChildAt(0);
        }
        this.container.addChildAt(bgContainer, 0);

        this.titleText.anchor.set(0.5, 0);
        this.titleText.position.set(0, -188);
        this.headerText.position.set(-198, -162);
        this.listContainer.position.set(-198, -124);
        this.statusText.position.set(-198, 138);
        this.container.addChild(this.titleText, this.headerText, this.listContainer, this.statusText);

        this.infoBtn = new Button(gameData, 'Info', 56, { x: -196, y: 174 });
        this.sellOneBtn = new Button(gameData, 'Sell 1t', 70, { x: -102, y: 174 });
        this.sellAllBtn = new Button(gameData, 'Sell All', 70, { x: 6, y: 174 });
        this.doneBtn = new Button(gameData, 'Done', 64, { x: 118, y: 174 });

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
        return super.show(input);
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

    private renderInventory(): void {
        for (const child of this.listContainer.removeChildren()) {
            child.destroy({ children: true });
        }
        const playerState = this.input?.components.get(PlayerStateComponent);
        const planetId = this.planetData?.id ?? playerState?.lastLandedPlanet ?? '';
        const planetName = this.planetData?.name ?? planetId;
        const isStation = isSpaceStationStellar(this.planetData);
        const stationBonus = isStation ? (1 + CONQUEST_STATION_BONUS_PERCENT / 100) : 1;

        this.entries = getPlanetHangarInventory(playerState?.planetHangar, planetId);
        const totalTons = this.entries.reduce((sum, e) => sum + e.tons, 0);

        this.titleText.text = `${planetName} — Hangar Storage`;
        this.headerText.text = `Credits: ${formatPrice(Math.floor(playerState?.credits ?? 0))}   |   Stored here: ${totalTons}t`
            + (isStation ? '   (Station +25% sale bonus)' : '')
            + '\nStored rare materials automatically unlock Shipyard & Outfitter discounts on this world.';
        this.statusText.text = this.statusMessage;

        if (this.entries.length === 0) {
            const emptyText = new PIXI.Text({
                text: `No rare collectibles stored at ${planetName} yet.\n\nMine comets, Sol dwarf planets (Ceres, Pluto, Haumea, Makemake, Eris, 2026 ED138), or combat salvage, then land here to store rare materials automatically.`,
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 10,
                    fill: 0x94a3b8,
                    lineHeight: 16,
                    wordWrap: true,
                    wordWrapWidth: 390,
                },
            });
            emptyText.position.set(4, 18);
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

        const rowHeight = 40;
        const maxRows = Math.min(6, this.entries.length);
        for (let i = 0; i < maxRows; i++) {
            const entry = this.entries[i]!;
            const isSelected = i === this.selectedIndex;
            const y = i * (rowHeight + 4);
            const row = new PIXI.Container();
            row.position.set(0, y);
            row.eventMode = 'static';
            row.cursor = 'pointer';

            const bg = new PIXI.Graphics()
                .roundRect(0, 0, 396, rowHeight, 4)
                .fill({
                    color: isSelected ? 0x17314a : 0x0b1422,
                    alpha: isSelected ? 0.95 : 0.8,
                })
                .stroke({
                    color: isSelected
                        ? (entry.rarity === 'jackpot' ? 0xfbbf24 : 0x38bdf8)
                        : 0x334155,
                    width: isSelected ? 1.4 : 0.8,
                });
            row.addChild(bg);

            const estTotal = Math.round(entry.tons * entry.basePrice * stationBonus);
            const title = new PIXI.Text({
                text: `${entry.tons}t  ${entry.commodity}`,
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 11,
                    fontWeight: 'bold',
                    fill: entry.rarity === 'jackpot' ? 0xfcd34d : 0x7dd3fc,
                },
            });
            title.position.set(10, 5);
            row.addChild(title);

            const valueLabel = new PIXI.Text({
                text: `~${formatPrice(estTotal)}`,
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 10,
                    fill: 0x86efac,
                },
            });
            valueLabel.anchor.set(1, 0);
            valueLabel.position.set(386, 6);
            row.addChild(valueLabel);

            const sub = new PIXI.Text({
                text: entry.profile?.discountLabel ?? 'Rare collectible — click Info for details',
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 9,
                    fill: 0x94a3b8,
                },
            });
            sub.position.set(10, 22);
            row.addChild(sub);

            row.on('pointertap', () => {
                if (this.busy) return;
                this.selectedIndex = i;
                this.renderInventory();
            });
            this.listContainer.addChild(row);
        }
    }

    private async openSelectedInfo(): Promise<void> {
        const entry = this.selectedEntry();
        if (!entry || this.busy) return;
        this.suspendControls();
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

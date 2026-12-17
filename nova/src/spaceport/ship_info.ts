import { GovtData } from 'novadatainterface/GovtData';
import { OutfitData } from 'novadatainterface/OutfitData';
import { plainSnapshot } from 'nova_ecs/draft_snapshot';
import { Entity } from 'nova_ecs/entity';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import { DomModal, el, makeUiButton } from '../ui/dom_ui';
import { MenuControls } from './menu_controls';
import {
    shipInfoCargo,
    shipInfoFacts,
    shipInfoMissions,
    shipInfoOutfits,
    shipInfoStanding,
    StatusLadders,
} from './ship_info_content';

/**
 * Pilot & Ship Status dialog ("P"), available both in flight and while landed.
 */
export class ShipInfo extends DomModal<Entity> {
    private factsEl?: HTMLPreElement;
    private outfitsEl?: HTMLPreElement;
    private summaryEl?: HTMLDivElement;
    private missionsEl?: HTMLPreElement;
    private standingEl?: HTMLPreElement;
    private systemName?: string;
    private governments = new Map<string, GovtData>();
    private ladders: StatusLadders = {};
    /** STR# 4000 'All Cargo', which names each mission CargoType. */
    private cargoNames: readonly string[] = [];
    private referenceData?: Promise<void>;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            title: 'Pilot & Ship Status',
            size: 'lg',
            closeOnBackdropClick: true,
            testId: 'ship-info',
        });
        this.buildDom();
        this.controls = new MenuControls(controlEvents, {
            properties: () => this.done(),
            depart: () => this.done(),
        });
    }

    private buildDom(): void {
        if (!this.bodyEl || !this.footerEl) return;
        this.factsEl = el('pre', { className: 'nova-ui-pre' });
        this.outfitsEl = el('pre', { className: 'nova-ui-pre' });
        this.standingEl = el('pre', { className: 'nova-ui-pre' });
        this.missionsEl = el('pre', { className: 'nova-ui-pre' });
        this.summaryEl = el('div', { className: 'nova-ui-field' });
        this.summaryEl.style.color = '#ffd588';

        const makeCard = (heading: string, content: HTMLElement) =>
            el('section', { className: 'nova-ui-field' },
                el('h3', { className: 'nova-ui-section-title', textContent: heading }),
                content,
            );

        const topGrid = el('div', { className: 'nova-ui-info-grid' },
            makeCard('Pilot & Vessel', this.factsEl),
            makeCard('Installed Outfits', this.outfitsEl),
        );
        const bottomGrid = el('div', { className: 'nova-ui-info-grid' },
            makeCard('Government Standing', this.standingEl),
            makeCard('Active Missions', this.missionsEl),
        );

        this.bodyEl.append(topGrid, this.summaryEl, bottomGrid);

        const doneBtn = makeUiButton('Done', {
            testId: 'ship-info-done',
            onClick: () => this.done(),
        });
        doneBtn.dataset.autofocus = 'true';
        this.footerEl.append(doneBtn);
    }

    protected override onEnter(): void {
        this.done();
    }

    setSystemName(name: string | undefined): void {
        this.systemName = name;
    }

    override async show(input: Entity): Promise<Entity> {
        await this.buildPromise;
        this.setInput(input);
        await this.render();
        return super.show(input);
    }

    private async render(): Promise<void> {
        // Copied before the first await: loading governments and outfit names
        // lets the world step, which revokes these component drafts.
        const state = plainSnapshot(
            this.input.components.get(PlayerStateComponent));
        const shipData = plainSnapshot(
            this.input.components.get(ShipDataComponent));
        const outfits = plainSnapshot(
            this.input.components.get(OutfitsStateComponent));
        await this.loadReferenceData(state?.legalRecords);

        const factsText = shipInfoFacts(state, shipData?.name, this.systemName, this.ladders);
        const outfitsText = shipInfoOutfits(outfits, await this.outfitNames(outfits));
        const cargoText = shipInfoCargo(state, this.cargoNames);
        const missionsText = shipInfoMissions(state);
        const standingText = shipInfoStanding(state, this.governments, this.ladders);

        this.setTitle(
            state?.pilotName ? `Pilot Status — ${state.pilotName}` : 'Pilot & Ship Status',
            this.systemName ? `Current location: ${this.systemName}` : undefined,
        );
        if (this.factsEl) this.factsEl.textContent = factsText;
        if (this.outfitsEl) this.outfitsEl.textContent = outfitsText;
        if (this.summaryEl) this.summaryEl.textContent = cargoText;
        if (this.missionsEl) this.missionsEl.textContent = missionsText;
        if (this.standingEl) this.standingEl.textContent = standingText;
    }

    /**
     * Pull the retail word ladders once, then the governments the pilot has a
     * record with. Missing resources leave the compiled-in ladders in place.
     */
    private async loadReferenceData(
        records: Record<string, number> | undefined,
    ): Promise<void> {
        this.referenceData ??= this.loadLadders();
        await this.referenceData;
        await Promise.all(Object.keys(records ?? {})
            .filter(id => !this.governments.has(id))
            .map(async id => {
                try {
                    const govt = await this.gameData.data.Govt?.get(id);
                    if (govt) {
                        this.governments.set(id, govt);
                    }
                } catch {
                    // Fall back to showing the raw government id.
                }
            }));
    }

    private async loadLadders(): Promise<void> {
        const lists = this.gameData.data.StringList;
        if (!lists) {
            return;
        }
        const read = async (id: string) => {
            try {
                const list = await lists.get(id);
                return list.strings.length > 0 ? list.strings : undefined;
            } catch {
                return undefined;
            }
        };
        // STR# 134 is the legal-record ladder and 138 the combat ratings.
        this.ladders = {
            legal: await read('nova:134'),
            combat: await read('nova:138'),
        };
        this.cargoNames = await read('nova:4000') ?? [];
    }

    private async outfitNames(
        outfits: ReadonlyMap<string, unknown> | Record<string, unknown> | undefined,
    ): Promise<Map<string, string>> {
        const names = new Map<string, string>();
        if (!outfits) {
            return names;
        }
        const keys = typeof (outfits as any).keys === 'function'
            ? [...(outfits as any).keys()]
            : Object.keys(outfits);
        await Promise.all(keys.map(async id => {
            try {
                const outfit: OutfitData = await this.gameData.data.Outfit.get(id);
                names.set(id, outfit.name);
            } catch {
                // An outfit from a missing plug-in still deserves a row.
            }
        }));
        return names;
    }
}

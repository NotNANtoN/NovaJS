import { ShipData } from 'novadatainterface/ShipData';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { DomModal, el, makeArtImage, makeUiButton } from '../ui/dom_ui';
import { MenuControls } from './menu_controls';
import {
    shipyardInfoLeftColumn,
    shipyardInfoMiddleColumn,
    shipyardInfoPictId,
    shipyardInfoTitle,
    shipyardInfoWeaponsColumn,
} from './shipyard_info_content';

export class ShipyardInfoDialog extends DomModal<ShipData> {
    private artSlotEl?: HTMLDivElement;
    private leftColEl?: HTMLPreElement;
    private midColEl?: HTMLPreElement;
    private weaponsColEl?: HTMLPreElement;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            title: 'Ship Specifications',
            size: 'lg',
            closeOnBackdropClick: true,
            testId: 'shipyard-info',
        });
        this.buildDom();
        this.controls = new MenuControls(controlEvents, {
            depart: () => this.done(),
            properties: () => this.done(),
        });
    }

    private buildDom(): void {
        if (!this.bodyEl || !this.footerEl) return;
        this.artSlotEl = el('div');
        this.leftColEl = el('pre', { className: 'nova-ui-field nova-ui-pre' });
        this.midColEl = el('pre', { className: 'nova-ui-field nova-ui-pre' });
        this.weaponsColEl = el('pre', { className: 'nova-ui-field nova-ui-pre' });
        const cols = el('div', { className: 'nova-ui-kv' },
            this.leftColEl,
            this.midColEl,
            this.weaponsColEl,
        );
        this.bodyEl.append(this.artSlotEl, cols);

        const doneBtn = makeUiButton('Done', {
            testId: 'shipyard-info-done',
            onClick: () => this.done(),
        });
        doneBtn.dataset.autofocus = 'true';
        this.footerEl.append(doneBtn);
    }

    protected override onEnter(): void {
        this.done();
    }

    override async show(ship: ShipData): Promise<ShipData> {
        this.setInput(ship);
        this.setTitle(shipyardInfoTitle(ship));
        if (this.leftColEl) this.leftColEl.textContent = shipyardInfoLeftColumn(ship);
        if (this.midColEl) this.midColEl.textContent = shipyardInfoMiddleColumn(ship);
        if (this.weaponsColEl) this.weaponsColEl.textContent = 'Standard Weapons\n\nLoading…';

        if (this.artSlotEl) {
            this.artSlotEl.replaceChildren();
            const pictId = shipyardInfoPictId(ship);
            const img = makeArtImage(pictId, ship.name);
            if (img) {
                if (ship.pict && ship.pict !== pictId) {
                    img.addEventListener('error', () => {
                        const fallback = makeArtImage(ship.pict, ship.name);
                        if (fallback && this.artSlotEl) {
                            this.artSlotEl.replaceChildren(fallback);
                        }
                    }, { once: true });
                }
                this.artSlotEl.append(img);
            }
        }

        void shipyardInfoWeaponsColumn(
            ship,
            this.gameData.data.Outfit!,
            this.gameData.data.Weapon!,
        ).then(text => {
            if (this.weaponsColEl) this.weaponsColEl.textContent = text;
        }).catch(() => {
            if (this.weaponsColEl) this.weaponsColEl.textContent = 'Standard Weapons\n\nNone';
        });

        return super.show(ship);
    }
}

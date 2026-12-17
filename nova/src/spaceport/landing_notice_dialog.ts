import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { MissionNotice } from '../nova_plugin/mission_plugin';
import { DomModal, el, makeArtImage, makeUiButton } from '../ui/dom_ui';
import { MenuControls } from './menu_controls';

export class LandingNoticeDialog extends DomModal<MissionNotice> {
    private briefRowEl?: HTMLDivElement;
    private textEl?: HTMLPreElement;
    private graphicSlotEl?: HTMLDivElement;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            title: 'Mission Notice',
            size: 'md',
            closeOnBackdropClick: true,
            testId: 'landing-notice',
        });
        this.buildDom();
        this.controls = new MenuControls(controlEvents, {
            depart: () => this.done(),
            fullscreen: () => this.done(),
        });
    }

    private buildDom(): void {
        if (!this.bodyEl || !this.footerEl) return;
        this.textEl = el('pre', { className: 'nova-ui-pre nova-ui-brief-text nova-ui-scroll' });
        this.graphicSlotEl = el('div');
        this.briefRowEl = el('div', { className: 'nova-ui-field nova-ui-brief-layout' },
            this.textEl,
            this.graphicSlotEl,
        );
        this.bodyEl.append(this.briefRowEl);

        const okBtn = makeUiButton('OK', {
            testId: 'landing-notice-ok',
            onClick: () => this.done(),
        });
        okBtn.dataset.autofocus = 'true';
        this.footerEl.append(okBtn);
    }

    protected override onEnter(): void {
        this.done();
    }

    override async show(notice: MissionNotice): Promise<MissionNotice> {
        this.setInput(notice);
        this.render(notice);
        return super.show(notice);
    }

    private render(notice: MissionNotice): void {
        const heading = notice.kind === 'success'
            ? 'Mission Complete'
            : (notice.kind === 'failure' ? 'Mission Failed' : 'Mission Notice');
        this.setTitle(heading);
        if (this.titleEl) {
            this.titleEl.style.color = notice.kind === 'failure' ? '#ff857a' : '#ffd588';
        }
        if (this.textEl) {
            this.textEl.textContent = notice.text;
        }
        if (this.graphicSlotEl) {
            this.graphicSlotEl.replaceChildren();
            if (notice.graphic && notice.graphic > 0) {
                const img = makeArtImage(`nova:${notice.graphic}`, heading, 'nova-ui-brief-graphic');
                if (img) this.graphicSlotEl.append(img);
            }
        }
    }
}

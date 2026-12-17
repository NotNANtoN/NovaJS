import { MissionOfferLocation } from 'novadatainterface/MissionData';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { MAXIMUM_ESCORTS } from '../nova_plugin/escort_terms';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { isTextEntryTarget } from '../ui/dom_modal_manager';
import { el, makeUiButton, setElementVisible } from '../ui/dom_ui';
import {
    BAR_STRING_LISTS,
    BarFlavorKind,
    RetailStringLists,
    barButtonLabel,
    barFlavorText,
    barRumorText,
} from './bar_content';
import { resolveBarEscortCandidates } from './bar_escorts';
import { GambleDialog } from './gamble_dialog';
import { HireEscortDialog } from './hire_escort_dialog';
import { MenuControls } from './menu_controls';
import { MissionBoard } from './mission_bbs';

export class Bar extends MissionBoard {
    private readonly currentPlanetId: string;
    private readonly missionControls: MenuControls['controls'];
    private readonly gambleDialog: GambleDialog;
    private readonly hireDialog: HireEscortDialog;

    private hubContentEl?: HTMLPreElement;
    private hubFooterEl?: HTMLDivElement;
    private gambleBtn?: HTMLButtonElement;
    private holovidBtn?: HTMLButtonElement;
    private hireBtn?: HTMLButtonElement;
    private missionsBtn?: HTMLButtonElement;
    private doneBtn?: HTMLButtonElement;
    private mode: 'hub' | 'missions' = 'hub';

    private flavorKind: BarFlavorKind = 'news';
    private flavorIndex = 0;
    private retailStrings: RetailStringLists = {};
    private retailStringsPromise?: Promise<void>;
    private subDialogOpen = false;

    constructor(
        gameData: GameData,
        planetId: string,
        controlEvents: Observable<ControlEvent>,
        onInfo?: () => void | Promise<void>,
    ) {
        super(
            gameData,
            planetId,
            controlEvents,
            MissionOfferLocation.Bar,
            'Spaceport Cantina · News, rumors, escorts & local contacts',
            onInfo,
        );
        this.currentPlanetId = planetId;
        this.missionControls = { ...this.controls.controls };
        this.gambleDialog = new GambleDialog(gameData, controlEvents);
        this.hireDialog = new HireEscortDialog(gameData, controlEvents);

        this.buildBarDom();
        void this.loadRetailStrings().then(() => {
            if (this.gambleBtn) this.gambleBtn.textContent = barButtonLabel(this.retailStrings, 'gamble') ?? 'Gamble';
            if (this.holovidBtn) this.holovidBtn.textContent = barButtonLabel(this.retailStrings, 'holovid') ?? 'Holovid';
            if (this.hireBtn) this.hireBtn.textContent = barButtonLabel(this.retailStrings, 'hireEscort') ?? 'Hire Escort';
            if (this.doneBtn) this.doneBtn.textContent = barButtonLabel(this.retailStrings, 'done') ?? 'Done';
            this.renderFlavor();
        });
        this.showHub(false);
    }

    private buildBarDom(): void {
        if (this.bodyEl) {
            this.hubContentEl = el('pre', { className: 'nova-ui-field nova-ui-pre nova-ui-scroll' });
            this.hubContentEl.style.minHeight = '190px';
            this.hubContentEl.style.maxHeight = '320px';
            this.hubContentEl.style.overflowY = 'auto';
            this.bodyEl.append(this.hubContentEl);
        }
        if (this.footerEl) {
            this.gambleBtn = makeUiButton('Gamble', {
                testId: 'bar-gamble',
                onClick: () => void this.openGamble(),
            });
            this.holovidBtn = makeUiButton('Holovid', {
                variant: 'secondary',
                testId: 'bar-holovid',
                onClick: () => {
                    this.flavorKind = 'holovid';
                    this.flavorIndex++;
                    this.renderFlavor();
                },
            });
            this.hireBtn = makeUiButton('Hire Escort', {
                testId: 'bar-hire-escort',
                onClick: () => void this.openHireEscort(),
            });
            this.missionsBtn = makeUiButton('Ask Around', {
                testId: 'bar-missions',
                onClick: () => this.showMissions(),
            });
            const rumorsBtn = makeUiButton('Rumors', {
                variant: 'secondary',
                testId: 'bar-rumors',
                onClick: () => {
                    this.flavorKind = 'rumors';
                    this.flavorIndex++;
                    this.renderFlavor();
                },
            });
            this.doneBtn = makeUiButton('Done', {
                variant: 'secondary',
                testId: 'bar-done',
                onClick: () => this.done(),
            });
            this.doneBtn.dataset.autofocus = 'true';

            this.hubFooterEl = el('div', { className: 'nova-ui-footer' });
            this.hubFooterEl.style.padding = '0';
            this.hubFooterEl.style.border = 'none';
            this.hubFooterEl.style.background = 'transparent';
            this.hubFooterEl.style.width = '100%';
            this.hubFooterEl.append(
                this.gambleBtn,
                this.holovidBtn,
                this.hireBtn,
                this.missionsBtn,
                rumorsBtn,
                el('div', { className: 'nova-ui-footer-spacer' }),
                this.doneBtn,
            );
            this.footerEl.append(this.hubFooterEl);
        }
        if (this.boardFooterEl) {
            const backBtn = makeUiButton('Back to Bar', {
                variant: 'secondary',
                testId: 'bar-back-to-hub',
                onClick: () => this.showHub(),
            });
            this.boardFooterEl.insertBefore(backBtn, this.boardFooterEl.firstChild);
        }
    }

    protected override onEscape(): void {
        if (this.mode === 'missions') {
            this.showHub();
        } else {
            this.done();
        }
    }

    protected override onModalKeyDown(event: KeyboardEvent): boolean | void {
        if (this.mode === 'hub') {
            if (!this.controls.isBound || isTextEntryTarget(event.target)) {
                return false;
            }
            if (!event.ctrlKey && !event.metaKey && !event.altKey) {
                if (event.key === 'ArrowUp') {
                    this.flavorIndex--;
                    this.renderFlavor();
                    return true;
                }
                if (event.key === 'ArrowDown') {
                    this.flavorIndex++;
                    this.renderFlavor();
                    return true;
                }
            }
            return super.onModalKeyDown(event);
        }
        return super.onModalKeyDown(event);
    }

    protected override onOffersUpdated(): void {
        if (this.missionsBtn) {
            this.missionsBtn.disabled = this.offerCount === 0;
            this.missionsBtn.textContent = this.offerCount > 0
                ? `Ask Around (${this.offerCount})`
                : 'Ask Around';
        }
    }

    override async show(input: Parameters<MissionBoard['show']>[0]) {
        await this.loadRetailStrings();
        this.setInput(input);
        const showing = super.show(input);
        this.showHub();
        return showing;
    }

    private showHub(bind = true) {
        this.mode = 'hub';
        setElementVisible(this.boardSplitEl, false);
        setElementVisible(this.boardFooterEl, false);
        setElementVisible(this.hubContentEl, true);
        setElementVisible(this.hubFooterEl, true);
        this.onOffersUpdated();
        this.setStatus('');
        this.controls.controls = {
            up: () => {
                this.flavorIndex--;
                this.renderFlavor();
            },
            down: () => {
                this.flavorIndex++;
                this.renderFlavor();
            },
            missions: () => this.showMissions(),
            depart: () => this.done(),
        };
        if (bind) {
            this.controls.bind();
        }
        this.renderFlavor();
        if (this.visible) {
            this.focusInitialElement();
        }
    }

    private showMissions() {
        if (this.offerCount === 0) return;
        this.mode = 'missions';
        setElementVisible(this.hubContentEl, false);
        setElementVisible(this.hubFooterEl, false);
        setElementVisible(this.boardSplitEl, true);
        setElementVisible(this.boardFooterEl, true);
        this.controls.controls = this.missionControls;
        this.controls.bind();
        if (this.visible) {
            this.focusInitialElement();
        }
    }

    private async loadRetailStrings() {
        if (this.retailStringsPromise) {
            return this.retailStringsPromise;
        }
        this.retailStringsPromise = (async () => {
            const stringLists = this.gameData.data.StringList;
            if (!stringLists) return;
            const load = async (id: number) => {
                try {
                    return (await stringLists.get(`nova:${id}`)).strings;
                } catch {
                    return undefined;
                }
            };
            const [buttons, messages, commercials, news] = await Promise.all([
                load(BAR_STRING_LISTS.buttons),
                load(BAR_STRING_LISTS.messages),
                load(BAR_STRING_LISTS.commercials),
                load(BAR_STRING_LISTS.news),
            ]);
            this.retailStrings = { buttons, messages, commercials, news };
        })();
        return this.retailStringsPromise;
    }

    private async openGamble() {
        if (this.subDialogOpen) return;
        const playerState = this.input?.components?.get(PlayerStateComponent);
        if (!playerState) return;
        this.subDialogOpen = true;
        this.suspendControls();
        try {
            await this.gambleDialog.show({
                credits: playerState.credits ?? 0,
                lastWager: 0,
                lastResult: 'Place your bet against the cantina dealer.',
                totalWon: 0,
                onCreditsChange: (newCredits) => {
                    playerState.credits = newCredits;
                    this.onUpdateShip?.(this.input);
                },
            });
        } finally {
            this.subDialogOpen = false;
            this.onUpdateShip?.(this.input);
            if (this.container.visible) {
                this.showHub();
            }
        }
    }

    private async openHireEscort() {
        if (this.subDialogOpen) return;
        const playerState = this.input?.components?.get(PlayerStateComponent);
        if (!playerState) return;
        this.subDialogOpen = true;
        this.suspendControls();
        try {
            const candidates = await resolveBarEscortCandidates(
                this.gameData,
                this.currentPlanetId,
                playerState,
            );
            if (!this.container.visible) return;
            await this.hireDialog.show({
                credits: playerState.credits ?? 0,
                roster: playerState.escorts ?? [],
                candidates,
                selectedCandidateIndex: 0,
                onHire: (candidate) => {
                    if (!playerState.escorts) {
                        playerState.escorts = [];
                    }
                    if (playerState.escorts.length >= MAXIMUM_ESCORTS) {
                        return false;
                    }
                    playerState.credits = Math.max(0, (playerState.credits ?? 0) - candidate.terms.hirePrice);
                    playerState.escorts.push({
                        id: `${candidate.id}:${Date.now()}`,
                        shipId: candidate.id,
                        dailyPay: candidate.terms.dailyPay,
                    });
                    this.onUpdateShip?.(this.input);
                    return true;
                },
            });
        } finally {
            this.subDialogOpen = false;
            this.onUpdateShip?.(this.input);
            if (this.container.visible) {
                this.showHub();
            }
        }
    }

    cancelSubDialogs(): void {
        this.subDialogOpen = false;
        this.gambleDialog.container.visible = false;
        this.gambleDialog.suspendControls();
        this.hireDialog.container.visible = false;
        this.hireDialog.suspendControls();
    }

    override dispose(): void {
        this.gambleDialog.dispose();
        this.hireDialog.dispose();
        super.dispose();
    }

    private renderFlavor() {
        const playerState = this.input?.components?.get(PlayerStateComponent);
        let displayText: string;
        if (this.flavorKind === 'rumors' || this.flavorKind === 'leads') {
            displayText = barRumorText({
                planetName: this.currentPlanetId,
                credits: playerState?.credits,
                combatRating: playerState?.kills,
                missionBits: playerState?.missionBits,
            }, this.flavorIndex);
        } else {
            const text = barFlavorText(this.retailStrings, this.flavorKind, this.flavorIndex);
            displayText = (text && text.trim().length > 0)
                ? text
                : barRumorText({
                    planetName: this.currentPlanetId,
                    credits: playerState?.credits,
                    combatRating: playerState?.kills,
                    missionBits: playerState?.missionBits,
                }, this.flavorIndex);
        }
        if (this.hubContentEl) {
            this.hubContentEl.textContent = displayText;
        }
    }
}

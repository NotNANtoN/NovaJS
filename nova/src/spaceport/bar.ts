import { MissionOfferLocation } from 'novadatainterface/MissionData';
import * as PIXI from 'pixi.js';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { isArenaMode } from '../nova_plugin/conquest_config';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { MAXIMUM_ESCORTS } from '../nova_plugin/escort_terms';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import {
    BarChatSnapshotDto,
    fetchBarChatSnapshot,
    notifyBarLeave,
    postBarChatMessage,
} from './bar_chat_client';
import {
    BAR_STRING_LISTS,
    BarFlavorKind,
    RetailStringLists,
    barButtonLabel,
    barFlavorText,
    barRumorText,
} from './bar_content';
import { resolveBarEscortCandidates } from './bar_escorts';
import { BAR_LAYOUT, barButtonSlots } from './bar_layout';
import { Button } from './button';
import { GambleDialog } from './gamble_dialog';
import { HireEscortDialog } from './hire_escort_dialog';
import { MenuControls } from './menu_controls';
import { MissionBoard } from './mission_bbs';

const BAR_CHAT_POLL_INTERVAL_MS = 2_500;

export function formatBarLoungeHeader(snapshot: BarChatSnapshotDto | undefined): string {
    const pilots = snapshot?.pilotsInPort ?? [];
    if (pilots.length === 0) {
        return 'Pilots in Port (1): You';
    }
    const names = pilots.slice(0, 6).map(p => p.pilotName).join(', ');
    const extra = pilots.length > 6 ? ` +${pilots.length - 6} more` : '';
    return `Pilots in Port (${pilots.length}): ${names}${extra}`;
}

export function formatBarChatLines(snapshot: BarChatSnapshotDto | undefined, maxLines = 6): string {
    const messages = snapshot?.messages ?? [];
    if (messages.length === 0) {
        return 'The cantina is quiet.\nSay hello to other pilots docked here!';
    }
    const recent = messages.slice(-maxLines);
    return recent.map(m => `${m.pilotName}: ${m.text}`).join('\n');
}

export class Bar extends MissionBoard {
    private readonly currentPlanetId: string;
    private readonly hub = new PIXI.Container();
    private readonly inheritedVisibility:
        ReadonlyMap<PIXI.Container, boolean>;
    private readonly content = new PIXI.Text({
        text: '',
        style: {
            fontFamily: 'Geneva, Chicago, Arial, sans-serif',
            fontSize: 10,
            fill: 0xffffff,
            align: 'left',
            wordWrap: true,
            wordWrapWidth: BAR_LAYOUT.text.width,
        },
    });
    private readonly loungeText = new PIXI.Text({
        text: '',
        style: {
            fontFamily: 'Geneva, Chicago, Arial, sans-serif',
            fontSize: 10,
            fill: 0xdbeafe,
            align: 'left',
            wordWrap: true,
            wordWrapWidth: BAR_LAYOUT.picture.width - 4,
        },
    });
    private readonly missionControls: MenuControls['controls'];
    private readonly gambleDialog: GambleDialog;
    private readonly hireDialog: HireEscortDialog;
    private gambleButton!: Button;
    private holovidButton!: Button;
    private hireButton!: Button;
    private missionsButton!: Button;
    private rumorsButton!: Button;
    private chatButton!: Button;
    private doneButton!: Button;
    private flavorKind: BarFlavorKind = 'news';
    private flavorIndex = 0;
    private retailStrings: RetailStringLists = {};
    private retailStringsPromise?: Promise<void>;
    private chatActive = false;
    private barOpen = false;
    private chatSnapshot?: BarChatSnapshotDto;
    private chatStatus = '';
    private chatPollTimer?: ReturnType<typeof setInterval>;
    private chatFormEl?: HTMLFormElement;
    private chatInputEl?: HTMLInputElement;
    private chatSending = false;
    private chatSessionSeq = 0;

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
            '',
            onInfo,
        );
        this.currentPlanetId = planetId;

        this.missionControls = { ...this.controls.controls };
        this.inheritedVisibility = new Map(this.container.children.map(child =>
            [child, child.visible] as const));

        const background = gameData.spriteFromPict(BAR_LAYOUT.background);
        background.anchor.set(0.5);
        background.eventMode = 'static';
        (background as { interactive?: boolean }).interactive = true;
        this.hub.addChild(background);

        this.content.position.set(BAR_LAYOUT.text.x, BAR_LAYOUT.text.y);
        const mask = new PIXI.Graphics();
        mask.rect(
            BAR_LAYOUT.text.x,
            BAR_LAYOUT.text.y,
            BAR_LAYOUT.text.width,
            BAR_LAYOUT.text.height,
        ).fill(0xffffff);
        this.content.mask = mask;
        this.hub.addChild(mask, this.content);

        this.loungeText.position.set(BAR_LAYOUT.picture.x + 2, BAR_LAYOUT.picture.y + 2);
        const loungeMask = new PIXI.Graphics();
        loungeMask.rect(
            BAR_LAYOUT.picture.x,
            BAR_LAYOUT.picture.y,
            BAR_LAYOUT.picture.width,
            BAR_LAYOUT.picture.height,
        ).fill(0xffffff);
        this.loungeText.mask = loungeMask;
        this.hub.addChild(loungeMask, this.loungeText);

        this.gambleDialog = new GambleDialog(gameData, controlEvents);
        this.hireDialog = new HireEscortDialog(gameData, controlEvents);
        this.container.addChild(
            this.gambleDialog.container,
            this.hireDialog.container,
        );

        const firstRow = barButtonSlots([45, 48, 75]);
        const secondRow = barButtonSlots([45, 50, 35]);
        const gamble = new Button(gameData, 'Gamble', firstRow[0]!.width, {
            x: firstRow[0]!.x,
            y: firstRow[0]!.y,
        });
        const holovid = new Button(gameData, 'Holovid', firstRow[1]!.width, {
            x: firstRow[1]!.x,
            y: firstRow[1]!.y,
        });
        const hire = new Button(gameData, 'Hire Escort', firstRow[2]!.width, {
            x: firstRow[2]!.x,
            y: firstRow[2]!.y,
        });
        const missions = new Button(
            gameData, 'Ask Around', secondRow[0]!.width, {
                x: secondRow[0]!.x,
                y: secondRow[0]!.y + 28,
            });
        const rumors = new Button(
            gameData, 'Rumors', secondRow[1]!.width, {
                x: secondRow[1]!.x,
                y: secondRow[1]!.y + 28,
            });
        const chat = new Button(
            gameData, 'Lounge Chat', firstRow[2]!.width, {
                x: firstRow[2]!.x,
                y: firstRow[2]!.y,
            });
        const done = new Button(gameData, 'Done', secondRow[2]!.width, {
            x: secondRow[2]!.x,
            y: secondRow[2]!.y + 28,
        });

        this.gambleButton = gamble;
        this.holovidButton = holovid;
        this.hireButton = hire;
        this.missionsButton = missions;
        this.rumorsButton = rumors;
        this.chatButton = chat;
        this.doneButton = done;

        gamble.click.subscribe(() => this.openGamble());
        hire.click.subscribe(() => this.openHireEscort());
        holovid.click.subscribe(() => {
            this.setChatActive(false);
            this.flavorKind = 'holovid';
            this.flavorIndex++;
            this.renderFlavor();
        });
        rumors.click.subscribe(() => {
            this.setChatActive(false);
            this.flavorKind = 'rumors';
            this.flavorIndex++;
            this.renderFlavor();
        });
        chat.click.subscribe(() => {
            this.setChatActive(!this.chatActive);
            if (this.chatActive) {
                void this.refreshBarChat(true);
            }
            this.renderFlavor();
        });

        missions.click.subscribe(() => this.showMissions());
        done.click.subscribe(this.done.bind(this));
        for (const button of [gamble, holovid, hire, missions, rumors, chat, done]) {
            this.hub.addChild(button.container);
        }
        this.container.addChild(this.hub);

        const cycle = (delta: number) => {
            if (this.chatActive) return;
            this.flavorIndex += delta;
            this.renderFlavor();
        };
        this.controls.controls = {
            up: () => cycle(-1),
            down: () => cycle(1),
            missions: () => this.showMissions(),
            depart: this.done.bind(this),
        };

        void this.loadRetailStrings().then(() => {
            gamble.setText(barButtonLabel(this.retailStrings, 'gamble')
                ?? 'Gamble');
            holovid.setText(barButtonLabel(this.retailStrings, 'holovid')
                ?? 'Holovid');
            hire.setText(barButtonLabel(this.retailStrings, 'hireEscort')
                ?? 'Hire Escort');
            done.setText(barButtonLabel(this.retailStrings, 'done') ?? 'Done');
            this.renderFlavor();
        });
        // Lay the hub out, but leave the keys alone: this runs when the
        // spaceport is built, and binding here would leave the bar listening
        // for its own keys while the pilot is still on the landing screen.
        this.showHub(false);
    }

    private isArenaPilot(): boolean {
        return isArenaMode(this.input?.components?.get(PlayerStateComponent));
    }

    override async show(input: Parameters<MissionBoard['show']>[0]) {
        this.barOpen = true;
        this.chatSessionSeq++;
        this.chatStatus = '';
        await this.loadRetailStrings();
        const showing = super.show(input);
        const arena = isArenaMode(input?.components?.get(PlayerStateComponent));
        this.setChatActive(arena);
        this.showHub();
        this.startBarChatPolling();
        try {
            return await showing;
        } finally {
            this.cleanupBarSession();
        }
    }

    override done(): void {
        this.cleanupBarSession();
        super.done();
    }

    closeSession(): void {
        this.cleanupBarSession();
    }

    override destroy(): void {
        this.cleanupBarSession();
        this.gambleDialog.destroy();
        this.hireDialog.destroy();
        super.destroy();
    }

    private cleanupBarSession(): void {
        const wasOpen = this.barOpen;
        this.barOpen = false;
        this.chatSessionSeq++;
        this.stopBarChatPolling();
        this.unmountChatInput();
        if (wasOpen) {
            const gameMode = this.input?.components?.get(PlayerStateComponent)?.gameMode;
            void notifyBarLeave(this.currentPlanetId, gameMode);
        }
    }

    private setChatActive(active: boolean): void {
        this.chatActive = active;
        if (active && this.barOpen) {
            this.mountChatInput();
        } else {
            this.unmountChatInput();
        }
        this.updateButtonVisibility();
    }

    private updateButtonVisibility(): void {
        const arena = this.isArenaPilot();
        if (arena) {
            this.gambleButton.container.visible = false;
            this.hireButton.container.visible = false;
            this.missionsButton.container.visible = false;
            this.holovidButton.container.visible = true;
            this.rumorsButton.container.visible = true;
            this.chatButton.container.visible = true;
            this.chatButton.setText(this.chatActive ? 'Chat (Live)' : 'Lounge Chat');
            this.chatButton.state = this.chatActive ? 'clicked' : 'normal';
            this.doneButton.container.visible = true;
        } else {
            this.gambleButton.container.visible = true;
            this.holovidButton.container.visible = true;
            this.hireButton.container.visible = true;
            this.missionsButton.container.visible = true;
            this.rumorsButton.container.visible = true;
            this.chatButton.container.visible = false;
            this.doneButton.container.visible = true;
        }
    }

    private startBarChatPolling(): void {
        this.stopBarChatPolling();
        void this.refreshBarChat(true);
        this.chatPollTimer = setInterval(() => {
            if (!this.barOpen || this.container.destroyed) {
                this.stopBarChatPolling();
                return;
            }
            void this.refreshBarChat(true);
        }, BAR_CHAT_POLL_INTERVAL_MS);
    }

    private stopBarChatPolling(): void {
        if (this.chatPollTimer !== undefined) {
            clearInterval(this.chatPollTimer);
            this.chatPollTimer = undefined;
        }
    }

    private async refreshBarChat(heartbeat: boolean): Promise<void> {
        const seq = this.chatSessionSeq;
        const gameMode = this.input?.components?.get(PlayerStateComponent)?.gameMode;
        const snapshot = await fetchBarChatSnapshot(this.currentPlanetId, gameMode, heartbeat);
        if (!snapshot || !this.barOpen || seq !== this.chatSessionSeq || this.container.destroyed) {
            return;
        }
        this.chatSnapshot = snapshot;
        this.renderFlavor();
    }

    private mountChatInput(): void {
        if (typeof document === 'undefined' || this.chatFormEl) return;
        const form = document.createElement('form');
        form.setAttribute('data-nova-bar-chat', 'true');
        form.style.position = 'fixed';
        form.style.left = '50%';
        form.style.top = 'calc(50% + 168px)';
        form.style.transform = 'translateX(-50%)';
        form.style.zIndex = '1200';
        form.style.display = 'flex';
        form.style.gap = '6px';
        form.style.padding = '6px 8px';
        form.style.background = '#0b1220';
        form.style.border = '1px solid #475569';
        form.style.borderRadius = '4px';
        form.style.boxShadow = '0 6px 18px rgba(0, 0, 0, 0.7)';
        form.style.width = '300px';
        form.style.boxSizing = 'border-box';

        const input = document.createElement('input');
        input.type = 'text';
        input.maxLength = 200;
        input.placeholder = 'Chat with pilots in port... (Enter)';
        input.style.flex = '1';
        input.style.background = '#111827';
        input.style.color = '#f8fafc';
        input.style.border = '1px solid #334155';
        input.style.borderRadius = '3px';
        input.style.padding = '4px 6px';
        input.style.fontFamily = 'Geneva, Arial, sans-serif';
        input.style.fontSize = '12px';
        input.style.outline = 'none';

        const sendBtn = document.createElement('button');
        sendBtn.type = 'submit';
        sendBtn.textContent = 'Send';
        sendBtn.style.background = '#1e3a5f';
        sendBtn.style.color = '#e0f2fe';
        sendBtn.style.border = '1px solid #525864';
        sendBtn.style.borderRadius = '3px';
        sendBtn.style.padding = '4px 10px';
        sendBtn.style.fontFamily = 'Geneva, Arial, sans-serif';
        sendBtn.style.fontSize = '12px';
        sendBtn.style.cursor = 'pointer';

        const stopKeyPropagation = (ev: KeyboardEvent) => {
            if (ev.key === 'Escape') {
                input.blur();
                ev.stopPropagation();
                return;
            }
            ev.stopPropagation();
        };
        input.addEventListener('keydown', stopKeyPropagation);
        input.addEventListener('keyup', stopKeyPropagation);

        form.addEventListener('submit', (ev) => {
            ev.preventDefault();
            const text = input.value.trim();
            if (!text || this.chatSending) return;
            input.value = '';
            void this.sendChatMessage(text);
        });

        form.append(input, sendBtn);
        document.body.appendChild(form);
        this.chatFormEl = form;
        this.chatInputEl = input;
    }

    private unmountChatInput(): void {
        if (this.chatFormEl) {
            this.chatFormEl.remove();
            this.chatFormEl = undefined;
            this.chatInputEl = undefined;
        }
    }

    private async sendChatMessage(text: string): Promise<void> {
        if (this.chatSending || !this.barOpen) return;
        const seq = this.chatSessionSeq;
        this.chatSending = true;
        this.chatStatus = '';
        const gameMode = this.input?.components?.get(PlayerStateComponent)?.gameMode;
        try {
            const result = await postBarChatMessage(this.currentPlanetId, gameMode, text);
            if (!this.barOpen || seq !== this.chatSessionSeq || this.container.destroyed) {
                return;
            }
            if (result.ok) {
                this.chatSnapshot = result.snapshot;
                this.chatStatus = '';
            } else {
                this.chatStatus = result.error;
            }
            this.renderFlavor();
        } finally {
            this.chatSending = false;
        }
    }

    private showHub(bind = true) {
        for (const child of this.inheritedVisibility.keys()) {
            child.visible = false;
        }
        this.hub.visible = true;
        this.missionsButton.setText('Ask Around');
        this.missionsButton.state = this.offerCount > 0 ? 'normal' : 'grey';
        this.updateButtonVisibility();
        this.controls.controls = {
            up: () => {
                if (this.chatActive) return;
                this.flavorIndex--;
                this.renderFlavor();
            },
            down: () => {
                if (this.chatActive) return;
                this.flavorIndex++;
                this.renderFlavor();
            },
            missions: () => {
                if (!this.isArenaPilot()) {
                    this.showMissions();
                }
            },
            depart: this.done.bind(this),
        };
        if (bind) {
            this.controls.bind();
        }
        this.renderFlavor();
    }

    private showMissions() {
        if (this.offerCount === 0 || this.isArenaPilot()) {
            return;
        }
        this.setChatActive(false);
        this.hub.visible = false;
        for (const [child, visible] of this.inheritedVisibility) {
            child.visible = visible;
        }
        this.controls.controls = this.missionControls;
        this.controls.bind();
    }

    private async loadRetailStrings() {
        if (this.retailStringsPromise) {
            return this.retailStringsPromise;
        }
        this.retailStringsPromise = (async () => {
            const stringLists = this.gameData.data.StringList;
            if (!stringLists) {
                return;
            }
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
        const playerState = this.input?.components?.get(PlayerStateComponent);
        if (!playerState) return;
        this.setChatActive(false);
        this.controls.unbind();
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
            this.onUpdateShip?.(this.input);
            if (this.barOpen && !this.container.destroyed) {
                this.showHub();
            }
        }
    }

    private async openHireEscort() {
        const playerState = this.input?.components?.get(PlayerStateComponent);
        if (!playerState) return;
        this.setChatActive(false);
        this.controls.unbind();
        try {
            const candidates = await resolveBarEscortCandidates(
                this.gameData,
                this.currentPlanetId,
                playerState,
            );
            if (!this.barOpen || this.container.destroyed) return;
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
            this.onUpdateShip?.(this.input);
            if (this.barOpen && !this.container.destroyed) {
                this.showHub();
            }
        }
    }

    private renderFlavor() {
        if (this.content.destroyed || this.loungeText.destroyed) return;
        const playerState = this.input?.components?.get(PlayerStateComponent);
        const header = formatBarLoungeHeader(this.chatSnapshot);
        if (this.chatActive) {
            this.content.text = this.chatStatus
                ? `${header}\n\n${this.chatStatus}`
                : `${header}\n\nSpaceport Lounge — chat live with pilots currently docked at this port.`;
            this.loungeText.visible = true;
            this.loungeText.text = formatBarChatLines(this.chatSnapshot, 6);
            return;
        }
        this.loungeText.visible = Boolean(this.chatSnapshot && this.chatSnapshot.pilotsInPort.length > 0);
        this.loungeText.text = this.loungeText.visible ? `${header}\n${formatBarChatLines(this.chatSnapshot, 3)}` : '';

        if (this.flavorKind === 'rumors' || this.flavorKind === 'leads') {
            this.content.text = barRumorText({
                planetName: this.currentPlanetId,
                credits: playerState?.credits,
                combatRating: playerState?.kills,
                missionBits: playerState?.missionBits,
            }, this.flavorIndex);
        } else {
            const text = barFlavorText(
                this.retailStrings,
                this.flavorKind,
                this.flavorIndex,
            );
            this.content.text = (text && text.trim().length > 0)
                ? text
                : barRumorText({
                    planetName: this.currentPlanetId,
                    credits: playerState?.credits,
                    combatRating: playerState?.kills,
                    missionBits: playerState?.missionBits,
                }, this.flavorIndex);
        }
    }
}

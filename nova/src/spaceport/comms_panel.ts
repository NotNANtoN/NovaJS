import { Entity } from 'nova_ecs/entity';
import { deepEqual } from 'nova_ecs/deep_equal';
import { Observable } from 'rxjs';
import * as PIXI from 'pixi.js';
import { assertNever } from '../common/assert';
import { GameData } from '../client/gamedata/GameData';
import {
    AssistanceFailureReason, AssistanceOutcomeComponent, AssistanceRequestComponent,
} from '../nova_plugin/assistance_plugin';
import {
    ASSISTANCE_PRICE, assistanceDecision, assistanceGenerosity, AssistanceOutcome,
    COMMS_CHANNEL_STRING_LIST, COMMS_STRING_LIST, CommsBlockName, commsLineIndex, hailPromptBlock,
} from '../nova_plugin/comms';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { DisabledComponent, PlayerDeathComponent } from '../nova_plugin/death_plugin';
import {
    DemandTributeRequestComponent,
    DominationOutcomeComponent,
    HOSTILE_BRIBE_COST,
    MercyOutcomeComponent,
    MercyRequestComponent,
} from '../nova_plugin/domination_plugin';
import { EscortOrderComponent } from '../nova_plugin/escort_plugin';
import { GovernmentRelation, canHailGovernment, getGovernmentCommName } from '../nova_plugin/govt_relations';
import {
    acceptMission, MissionDestinationOptions, ResolvedMissionDestinations, startPendingNcbMissions,
} from '../nova_plugin/mission_plugin';
import { executeSetOperations, parseSetExpression } from '../nova_plugin/ncb';
import { createNcbHandlers } from '../nova_plugin/ncb_handlers';
import { PersFlags } from '../nova_plugin/pers';
import { effectiveFuelCapacity } from '../nova_plugin/fuel';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { ShipDataComponent, ShipPhysicsComponent } from '../nova_plugin/ship_plugin';
import { SurrenderOutcomeComponent, SurrenderRequestComponent } from '../nova_plugin/surrender_plugin';
import { TargetComponent } from '../nova_plugin/target_component';
import { Button } from './button';
import {
    COMMS_ESCORT_BACKGROUND, COMMS_LAYOUT, COMMS_PLANET_BACKGROUND,
    COMMS_SHIP_BACKGROUND, commsButtonSlots, commsMessageBounds,
} from './comms_panel_layout';
import { Menu } from './menu';
import { MenuControls } from './menu_controls';
import { ConcourseMissionOffer } from './mission_bbs';
import { findPersLinkOffer, notifyPersLinkAccepted, PersLinkInfo } from './pers_link_offer';

/** STR# 7100: përs CommQuote lines. */
const PERS_COMM_QUOTES = 'nova:7100';
/** Brushed EV Nova steel scrollbar thumb color. */
export const COMMS_SCROLLBAR_THUMB_COLOR = 0x8c929a;

const COMMS_FONT = {
    fontFamily: 'Geneva, Arial, sans-serif',
    fontSize: 11,
    lineHeight: 15,
    fill: 0xe0e0e0,
    align: 'left',
    wordWrap: true,
    breakWords: true,
} as const;

const FORMATION_LABELS: Record<string, string> = {
    wedge: 'V-formation',
    line: 'Line Abreast formation',
    column: 'Column formation',
    diamond: 'Diamond formation',
};

/** What the panel needs to know about the ship on the other end. */
export interface HailTarget {
    name: string;
    /** How this ship's government regards the pilot. */
    relation: GovernmentRelation;
    /** The pilot's legal record with that government. */
    record: number;
    /** True when this ship is currently fighting the pilot. */
    hostile: boolean;
    isEscort?: boolean;
    isPlanet?: boolean;
    roadsideAssistance?: boolean;
    disabled?: boolean;
    /** spöb resource id of a hailed planet (dominatedStellars key). */
    planetId?: string;
    /** spöb OnDominate set expression of a hailed planet. */
    onDominate?: string;
    /** Set when the hailed ship is a përs; its LinkMission may be offered. */
    pers?: PersLinkInfo;
}

type CommsChannelMode =
    | { kind: 'planet'; name: string }
    | { kind: 'escort'; name: string }
    | { kind: 'hostile'; name: string }
    | { kind: 'friendly'; name: string; relation: GovernmentRelation; record: number; roadsideAssistance: boolean };

function classifyChannel(target: HailTarget | undefined): CommsChannelMode {
    const name = target?.name ?? '';
    if (target?.isPlanet) return { kind: 'planet', name };
    if (target?.isEscort) return { kind: 'escort', name };
    const relation = target?.relation ?? 'neutral';
    if (target?.hostile || relation === 'enemy') return { kind: 'hostile', name };
    return {
        kind: 'friendly',
        name,
        relation,
        record: target?.record ?? 0,
        roadsideAssistance: target?.roadsideAssistance ?? false,
    };
}

function backgroundForMode(mode: CommsChannelMode): string {
    switch (mode.kind) {
        case 'escort': return COMMS_ESCORT_BACKGROUND;
        case 'planet': return COMMS_PLANET_BACKGROUND;
        case 'hostile':
        case 'friendly': return COMMS_SHIP_BACKGROUND;
        default: return assertNever(mode, 'Unknown comms channel mode');
    }
}

/**
 * Retail's hail dialog, opened with the hail key while a ship is targeted.
 * Every line spoken here is looked up in `STR#` 3000 so the ships use the
 * game's own words.
 */
export class Comms extends Menu<Entity> {
    private readonly message: PIXI.Text;
    private readonly messageViewport = new PIXI.Container();
    private readonly messageMask = new PIXI.Graphics();
    private readonly scrollbar = new PIXI.Graphics();
    private readonly buttons: { assistance: Button; greetings: Button; close: Button; mercy: Button };
    private readonly mercyBaseX: number;
    private messageScrollOffset = 0;
    private currentFrameWidth: number = COMMS_LAYOUT.width;
    private currentFrameHeight: number = COMMS_LAYOUT.height;
    private target?: HailTarget;
    private lines?: readonly string[];
    private channelLines?: readonly string[];
    /** Set while a rescuer is waiting to be paid. */
    private pendingPrice = 0;
    private hailedUuid?: string;
    private assistanceHelper?: string;
    private assistanceSequence?: number;
    private assistancePoll?: ReturnType<typeof setInterval>;
    private pendingShipboardOffer?: ConcourseMissionOffer;
    private pendingDestinationOptions?: (resolved: ResolvedMissionDestinations) => MissionDestinationOptions;
    private isOfferingContract = false;
    private acceptingContract = false;
    private lifecycle = 0;
    private backgroundGeneration = 0;
    // Menu's spriteFromPict may still assign its texture after it is detached.
    private initialBackground?: PIXI.Container;
    private finishShow?: () => void;
    private assistanceDeadline = 0;
    private surrenderPoll?: ReturnType<typeof setInterval>;
    private surrenderDeadline = 0;
    private surrenderTarget?: string;
    private surrenderSequence?: number;
    /** përs whose quote was shown this session (Flags 0x0080 "only once"). */
    private readonly persQuotesShown = new Set<string>();
    private dominationPoll?: ReturnType<typeof setInterval>;
    private dominationDeadline = 0;
    private dominationPlanetId?: string;
    private dominationSequence?: number;
    private mercyPoll?: ReturnType<typeof setInterval>;
    private mercyDeadline = 0;
    private mercyTarget?: string;
    private mercySequence?: number;
    private static readonly OUTCOME_TIMEOUT_MS = 120_000;

    constructor(gameData: GameData, controlEvents: Observable<ControlEvent>) {
        super(gameData, COMMS_LAYOUT.background, controlEvents);
        this.initialBackground = this.container.children[0];

        const initialBounds = commsMessageBounds();
        this.message = new PIXI.Text({ text: '', style: COMMS_FONT });
        this.message.position.set(initialBounds.x + 2, initialBounds.y);
        this.message.style.wordWrapWidth = Math.max(80, initialBounds.width - 10);

        this.messageViewport.label = 'CommsMessageViewport';
        this.messageViewport.eventMode = 'static';
        this.messageViewport.addChild(this.message);
        this.messageViewport.mask = this.messageMask;
        this.messageViewport.on('wheel', (event: PIXI.FederatedWheelEvent) => {
            this.scrollMessageBy(event.deltaY > 0 ? 22 : -22);
        });
        this.container.addChild(this.messageMask, this.messageViewport, this.scrollbar);

        const [closeSlot, greetSlot, assistSlot] = commsButtonSlots(
            [82, 78, 110],
            COMMS_LAYOUT,
            10,
            6,
        );
        const close = new Button(gameData, 'Close Channel', closeSlot.width, closeSlot);
        const greetings = new Button(gameData, 'Greetings', greetSlot.width, greetSlot);
        const assistance = new Button(gameData, 'Request Assistance', assistSlot.width, assistSlot);
        const mercy = new Button(
            gameData,
            'Beg for Mercy',
            assistSlot.width,
            { x: assistSlot.x, y: COMMS_LAYOUT.mercyY },
        );
        this.mercyBaseX = assistSlot.x;
        mercy.container.visible = false;
        this.buttons = { assistance, greetings, close, mercy };
        this.addButtons(this.buttons);
        this.syncMessageLayout(false);

        close.click.subscribe(this.done.bind(this));
        greetings.click.subscribe(this.sayGreetings.bind(this));
        assistance.click.subscribe(this.requestAssistance.bind(this));
        mercy.click.subscribe(this.begForMercy.bind(this));

        this.controls = new MenuControls(controlEvents, {
            hail: this.done.bind(this),
            depart: this.done.bind(this),
        });
    }

    private setMessageText(text: string): void {
        this.message.text = text;
        this.syncMessageLayout(true);
    }

    private appendMessageText(addition: string, separator = '\n'): void {
        const prefix = this.message.text;
        this.message.text = prefix ? `${prefix}${separator}${addition}`.trim() : addition.trim();
        this.syncMessageLayout(true);
    }

    private scrollMessageBy(deltaY: number): void {
        this.messageScrollOffset = (this.messageScrollOffset ?? 0) + deltaY;
        this.syncMessageLayout(false);
    }

    private syncMessageLayout(scrollToBottom = true): void {
        if (!this.messageMask || !this.messageViewport || !this.message?.style) {
            return;
        }
        const hostile = Boolean(this.buttons?.mercy?.container?.visible);
        const bounds = commsMessageBounds({
            frameWidth: this.currentFrameWidth,
            frameHeight: this.currentFrameHeight,
            hostile,
        });

        let clipHeight = bounds.height;
        if (hostile && this.buttons?.mercy?.container) {
            const mercyBtn = this.buttons.mercy.container;
            const mercyY = Math.min(
                COMMS_LAYOUT.mercyY,
                COMMS_LAYOUT.footerY - COMMS_LAYOUT.buttonHeight - 5,
            );
            const mercyHit = mercyBtn.hitArea instanceof PIXI.Rectangle
                ? mercyBtn.hitArea.width
                : 136;
            const maxX = Math.floor(this.currentFrameWidth / 2) - 10 - mercyHit;
            const minX = -Math.floor(this.currentFrameWidth / 2) + 10;
            mercyBtn.position.set(
                Math.max(minX, Math.min(maxX, this.mercyBaseX)),
                mercyY,
            );
            clipHeight = Math.max(36, Math.min(bounds.height, mercyY - 8 - bounds.y));
        }

        this.message.style.wordWrapWidth = Math.max(80, bounds.width - 10);

        this.messageMask.clear();
        this.messageMask.rect(bounds.x, bounds.y, bounds.width, clipHeight).fill(0xffffff);
        this.messageViewport.hitArea = new PIXI.Rectangle(
            bounds.x,
            bounds.y,
            bounds.width,
            clipHeight,
        );

        const textHeight = typeof document !== 'undefined' ? this.message.height : 0;
        const maxScroll = Math.max(0, Math.ceil(textHeight) - clipHeight);
        if (scrollToBottom) {
            this.messageScrollOffset = maxScroll;
        } else {
            this.messageScrollOffset = Math.max(0, Math.min(maxScroll, this.messageScrollOffset ?? 0));
        }
        this.message.position.set(bounds.x + 2, bounds.y - this.messageScrollOffset);

        if (this.scrollbar) {
            this.scrollbar.clear();
            if (maxScroll > 0) {
                const trackX = bounds.x + bounds.width - 4;
                const trackY = bounds.y + 2;
                const trackH = Math.max(12, clipHeight - 4);
                const thumbH = Math.max(14, Math.round(trackH * (clipHeight / Math.max(clipHeight, textHeight))));
                const thumbRange = Math.max(0, trackH - thumbH);
                const thumbY = trackY + Math.round((this.messageScrollOffset / maxScroll) * thumbRange);
                this.scrollbar.rect(trackX, trackY, 3, trackH).fill({ color: 0xffffff, alpha: 0.14 });
                this.scrollbar.rect(trackX, thumbY, 3, thumbH).fill({ color: COMMS_SCROLLBAR_THUMB_COLOR, alpha: 0.85 });
            }
        }
    }

    async setBackgroundPict(pictId: string) {
        const generation = this.backgroundGeneration = (this.backgroundGeneration ?? 0) + 1;
        try {
            const sprite = await this.gameData.spriteFromPictAsync(pictId);
            if (generation !== this.backgroundGeneration) {
                sprite.destroy();
                return;
            }
            sprite.eventMode = 'static';
            sprite.anchor.set(0.5);
            if (sprite.width >= 200 && sprite.height >= 120) {
                this.currentFrameWidth = sprite.width;
                this.currentFrameHeight = sprite.height;
            }
            if (this.container.children.length > 0) {
                const previous = this.container.removeChildAt(0);
                if (previous !== this.initialBackground) previous.destroy();
                this.container.addChildAt(sprite, 0);
            } else {
                this.container.addChild(sprite);
            }
            this.syncMessageLayout(false);
        } catch (error) {
            console.warn(`Failed to load comms background ${pictId}`, error);
        }
    }

    setTarget(target: HailTarget | undefined) {
        this.done();
        this.target = target;
        void this.setBackgroundPict(backgroundForMode(classifyChannel(target)));
    }

    override async show(input: Entity): Promise<Entity> {
        this.done();
        const lifecycle = this.lifecycle;
        void this.setBackgroundPict(backgroundForMode(classifyChannel(this.target)));
        this.setInput(input);
        const result = new Promise<Entity>(resolve => {
            this.finishShow = () => resolve(input);
        });
        void this.prepareShow(input).catch(error => {
            if (this.lifecycle === lifecycle) {
                console.warn('Failed to open comms', error);
                this.done();
            }
        });
        return result;
    }

    private contextKey(input: Entity): readonly unknown[] {
        const state = input.components.get(PlayerStateComponent);
        return [
            state?.currentSystem,
            state?.shipId,
            state?.diedAt,
            input.components.get(TargetComponent)?.target,
            input.components.get(PlayerDeathComponent),
        ];
    }

    private contextGuard() {
        const input = this.input;
        const lifecycle = this.lifecycle;
        const key = this.contextKey(input);
        return () => {
            if (this.lifecycle !== lifecycle) return false;
            if (this.input !== input || !deepEqual(this.contextKey(input), key)) {
                this.done();
                return false;
            }
            return true;
        };
    }

    private async prepareShow(input: Entity) {
        const current = this.contextGuard();
        await this.buildPromise;
        if (!current()) return;
        this.hailedUuid = input.components.get(TargetComponent)?.target;
        this.pendingPrice = 0;
        this.assistanceHelper = undefined;
        this.assistanceSequence = undefined;
        this.buttons.assistance.setText('Request Assistance');
        this.pendingShipboardOffer = undefined;
        this.pendingDestinationOptions = undefined;
        this.isOfferingContract = false;
        if (!current()) return;
        await this.loadLines();
        if (!current()) return;
        this.openChannel();
        this.mountToStage();
        this.container.visible = true;
        this.controls.bind();
        this.reconcileAssistance();
        void this.sayPersQuote(current);
        void this.offerPersLinkMission(input, current);
    }

    /** EV Nova Bible, përs CommQuote: one-based index into STR# 7100. */
    private async sayPersQuote(current: () => boolean) {
        const pers = this.target?.pers;
        if (!pers || pers.commQuote === undefined || pers.commQuote < 1) return;
        if ((pers.flags & PersFlags.hailOnce) !== 0 && this.persQuotesShown.has(pers.persId)) return;
        const strings = await this.gameData.data.StringList?.get(PERS_COMM_QUOTES)
            .then(list => list.strings).catch(() => undefined);
        const quote = strings?.[pers.commQuote - 1];
        if (!quote || !current()) return;
        this.persQuotesShown.add(pers.persId);
        this.appendMessageText(`"${quote}"`, '\n\n');
    }

    /**
     * EV Nova Bible, përs LinkMission: a hailed përs (without Flags 0x0200)
     * whose linked mïsn is available offers it here; Request Assistance becomes
     * the accept button and Close Channel declines.
     */
    private async offerPersLinkMission(input: Entity, current: () => boolean) {
        const pers = this.target?.pers;
        const ship = this.hailedUuid;
        if (!pers || !ship || this.target?.hostile) return;
        try {
            const link = await findPersLinkOffer(this.gameData, input, pers, 'hail', ship);
            if (!link || !current()) return;
            this.pendingShipboardOffer = link.offer;
            this.pendingDestinationOptions = link.destinationOptions;
            this.isOfferingContract = true;
            this.appendMessageText(link.offer.displayText, '\n\n');
            this.buttons.assistance.setText(link.offer.mission.acceptButton || 'Accept');
        } catch (error) {
            console.warn('Could not load përs mission offer', error);
        }
    }

    private say(block: CommsBlockName, suffix = '') {
        const line = this.lines?.[commsLineIndex(block)] ?? '';
        this.appendMessageText(`${line}${suffix}`, '\n');
    }

    private openChannel() {
        const mode = classifyChannel(this.target);
        this.buttons.mercy.container.visible = false;
        switch (mode.kind) {
            case 'planet':
                this.buttons.greetings.setText('Greetings');
                this.buttons.assistance.setText('Demand Tribute');
                this.setMessageText(`Communications channel open to ${mode.name}.\n\nTraffic Control: "Approach vector clear. Welcome to ${mode.name}, Captain."`);
                return;
            case 'escort':
                this.buttons.greetings.setText('Form Up');
                this.buttons.assistance.setText('Attack Target');
                this.setMessageText(`Channel open to escort ${mode.name}.\n\nEscort Pilot: "Awaiting orders, Flagship. All fleet systems green."`);
                return;
            case 'hostile':
                this.buttons.greetings.setText('Demand Yield');
                this.buttons.assistance.setText('Offer Bribe');
                this.buttons.mercy.setText('Beg for Mercy');
                this.buttons.mercy.container.visible = true;
                this.setMessageText(`Channel open to hostile vessel ${mode.name}.\n\nHostile Pilot: "Power down your shields and prepare to be boarded!"`);
                return;
            case 'friendly': {
                this.buttons.greetings.setText('Greetings');
                this.buttons.assistance.setText('Request Assistance');
                const prefix = this.channelLines?.[commsLineIndex('channelOpen')] ?? '';
                this.setMessageText(prefix ? `${prefix}${mode.name}.` : `Channel open to ${mode.name}.`);
                this.say(hailPromptBlock({ relation: mode.relation, hostile: false, record: mode.record }));
                return;
            }
            default:
                assertNever(mode, 'Unknown comms channel mode');
        }
    }

    private sayGreetings() {
        const mode = classifyChannel(this.target);
        switch (mode.kind) {
            case 'planet':
                this.setMessageText(`${mode.name} Traffic Control: "Safe travels, Captain. Transmitting current landing and trade advisories."`);
                return;
            case 'escort':
                this.orderFormUp();
                return;
            case 'hostile':
                this.demandSurrender();
                return;
            case 'friendly':
                this.say(mode.relation === 'ally' || mode.record > 0 ? 'greetingWarm' : 'greetingIndifferent');
                return;
            default:
                assertNever(mode, 'Unknown comms channel mode');
        }
    }

    private orderFormUp() {
        const name = this.target?.name ?? 'Escort';
        let shapeName = 'V-formation';
        if (this.input) {
            const currentOrder = this.input.components.get(EscortOrderComponent);
            const currentShape = currentOrder?.formationShape ?? 'wedge';
            shapeName = FORMATION_LABELS[currentShape] ?? 'formation';
            this.input.components.set(EscortOrderComponent, {
                mode: 'formation',
                sequence: (currentOrder?.sequence ?? 0) + 1,
                formationShape: currentShape,
            });
        }
        this.appendMessageText(`${name}: "Acknowledged, Flagship. Rejoining ${shapeName} alongside you."`, '\n\n');
    }

    private demandPlanetTribute() {
        if (this.dominationPoll !== undefined || !this.input) {
            return;
        }
        const name = this.target?.name ?? 'Stellar';
        // Keyed by spöb id so it survives the planet entity being recreated.
        const targetId = this.target?.planetId ?? this.hailedUuid ?? 'planet';
        const planetUuid = this.hailedUuid ?? targetId;
        const state = this.input.components.get(PlayerStateComponent);
        if (!state) {
            return;
        }
        if (state.dominatedStellars?.includes(targetId)) {
            this.appendMessageText(`${name} Traffic Control: "We are already paying your daily tribute! Please do not bombard our orbital installations."`, '\n\n');
            return;
        }

        const previousReq = this.input.components.get(DemandTributeRequestComponent);
        const previousOut = this.input.components.get(DominationOutcomeComponent);
        const sequence = Math.max(previousReq?.sequence ?? 0, previousOut?.sequence ?? 0) + 1;
        this.dominationPlanetId = targetId;
        this.dominationSequence = sequence;
        this.input.components.set(DemandTributeRequestComponent, {
            planetId: targetId,
            planetUuid,
            sequence,
        });
        this.setMessageText(`${name} Traffic Control: "Evaluating your ultimatum..."`);
        this.dominationDeadline = Date.now() + Comms.OUTCOME_TIMEOUT_MS;
        const current = this.contextGuard();
        const poll = setInterval(() => {
            if (!current()) {
                clearInterval(poll);
                if (this.dominationPoll === poll) this.dominationPoll = undefined;
                return;
            }
            this.updateDominationOutcome();
        }, 100);
        (poll as { unref?: () => void }).unref?.();
        this.dominationPoll = poll;
    }

    private updateDominationOutcome() {
        const outcome = this.input?.components.get(DominationOutcomeComponent);
        const name = this.target?.name ?? outcome?.planetName ?? 'Stellar';
        if (outcome && outcome.planetId === this.dominationPlanetId
            && outcome.sequence === this.dominationSequence) {
            switch (outcome.status) {
                case 'too-weak':
                    this.setMessageText(`${name} Traffic Control: "Ha! You think a ship like yours can intimidate ${name}? Come back when you command a real warship!"`
                        + (outcome.reason ? `\n\n(${outcome.reason})` : ''));
                    break;
                case 'uninhabited':
                    this.setMessageText(`${name}: "No inhabited governance detected. Tribute cannot be demanded here."`);
                    break;
                case 'already-dominated':
                    this.setMessageText(`${name} Traffic Control: "We are already paying your daily tribute! Please hold your fire."`);
                    break;
                case 'siege-started':
                    this.setMessageText(`${name} Defense Control: "Never! Launching planetary defense fleet (${outcome.totalDefenders ?? 0} vessels)! Prepare to be annihilated!"\n\nClose channel and defeat the defense fleet to force ${name}'s surrender.`);
                    break;
                case 'siege-active':
                    this.setMessageText(`${name} Defense Control: "Our orbital defense fleet is still fighting! (${outcome.remainingDefenders ?? 0}/${outcome.totalDefenders ?? 0} vessels remaining). We will not surrender while they stand!"`);
                    break;
                case 'dominated': {
                    const initial = outcome.initialTribute ?? 5_000;
                    const daily = outcome.dailyTribute ?? initial;
                    const state = this.input?.components.get(PlayerStateComponent);
                    if (state) {
                        state.dominatedStellars = state.dominatedStellars ?? [];
                        if (!state.dominatedStellars.includes(outcome.planetId)) {
                            state.dominatedStellars.push(outcome.planetId);
                        }
                        const onDominate = this.target?.onDominate;
                        if (onDominate?.trim()) {
                            try {
                                executeSetOperations(parseSetExpression(onDominate),
                                    state.missionBits, { handlers: createNcbHandlers({ state }) });
                            } catch (error) {
                                console.warn(`Could not run OnDominate '${onDominate}'`, error);
                            }
                        }
                    }
                    this.setMessageText(`${name} Traffic Control: "We cannot withstand your orbital superiority! We submit to your rule. ${initial.toLocaleString()} credits tribute transferred, and ${daily.toLocaleString()} credits daily tribute will follow."`);
                    break;
                }
                default:
                    this.setMessageText(`${name} Traffic Control: "${outcome.reason ?? 'Your ultimatum was rejected.'}"`);
                    break;
            }
        } else if (Date.now() >= this.dominationDeadline) {
            this.setMessageText('Tribute demand timed out; orbital defense response unknown.');
        } else {
            return;
        }
        this.stopDominationOutcomePolling();
    }

    private stopDominationOutcomePolling() {
        if (this.dominationPoll !== undefined) {
            clearInterval(this.dominationPoll);
            this.dominationPoll = undefined;
        }
    }

    private demandSurrender() {
        if (this.surrenderPoll !== undefined || !this.input || !this.hailedUuid) return;
        const request = this.input.components.get(SurrenderRequestComponent);
        const outcome = this.input.components.get(SurrenderOutcomeComponent);
        // Resume an unacknowledged request, including one sent outside this panel.
        const pending = request && (!outcome || outcome.sequence < request.sequence
            || (outcome.sequence === request.sequence && outcome.target !== request.target));
        this.surrenderTarget = pending ? request.target : this.hailedUuid;
        this.surrenderSequence = pending
            ? request.sequence : Math.max(request?.sequence ?? 0, outcome?.sequence ?? 0) + 1;
        if (!pending) {
            this.input.components.set(SurrenderRequestComponent, {
                target: this.surrenderTarget, sequence: this.surrenderSequence,
            });
        }
        this.setMessageText('Surrender demand awaiting server response.');
        this.surrenderDeadline = Date.now() + Comms.OUTCOME_TIMEOUT_MS;
        const current = this.contextGuard();
        const poll = setInterval(() => {
            if (!current()) {
                clearInterval(poll);
                if (this.surrenderPoll === poll) this.surrenderPoll = undefined;
                return;
            }
            this.updateSurrenderOutcome();
        }, 100);
        this.surrenderPoll = poll;
    }

    private updateSurrenderOutcome() {
        const outcome = this.input?.components.get(SurrenderOutcomeComponent);
        if (!outcome || outcome.target !== this.surrenderTarget || outcome.sequence !== this.surrenderSequence) {
            if (Date.now() < this.surrenderDeadline) return;
            this.setMessageText('Surrender response timed out; result unknown. No new demand was sent.');
            this.stopSurrenderOutcomePolling();
            return;
        }
        const name = this.target?.name ?? 'Target vessel';
        switch (outcome.status) {
            case 'paid':
                this.say('takeItAndGo');
                this.appendMessageText(`Surrender confirmed: ${outcome.amount.toLocaleString()} credits transferred.`, '\n\n');
                break;
            case 'rejected':
                switch (outcome.reason) {
                    case 'refused':
                    case 'target-unavailable': this.say('mockingRefusal'); break;
                    case 'no-credits':
                    case 'cannot-afford': this.say('cannotAffordDemand'); break;
                    case 'already-surrendered': this.setMessageText(`${name} has already surrendered all available credits.`); break;
                    case 'out-of-range': this.setMessageText(`${name} is out of communication range. (out-of-range)`); break;
                    default: this.say('inYourDreams'); break;
                }
                break;
            default:
                assertNever(outcome.status, 'Unknown surrender outcome status');
        }
        this.stopSurrenderOutcomePolling();
    }

    private stopSurrenderOutcomePolling() {
        if (this.surrenderPoll !== undefined) {
            clearInterval(this.surrenderPoll);
            this.surrenderPoll = undefined;
        }
    }

    private async acceptContract() {
        if (this.acceptingContract) return;
        const input = this.input;
        const lifecycle = this.lifecycle;
        const offer = this.pendingShipboardOffer;
        const state = structuredClone(input?.components.get(PlayerStateComponent));
        if (!state || !offer) return;
        const baseline = structuredClone(state);
        const current = this.contextGuard();
        this.acceptingContract = true;
        try {
            const options = this.pendingDestinationOptions
                ? this.pendingDestinationOptions(offer.resolved)
                : { initialPlanetId: '', resolved: offer.resolved };
            const accepted = acceptMission(state, offer.mission, options);
            if (!accepted) {
                this.setMessageText('Contract could not be accepted. Check mission capacity, cargo space and destination.');
                return;
            }
            await startPendingNcbMissions(this.gameData, state, options);
            if (!current()) return;
            const fresh = input.components.get(PlayerStateComponent);
            if (!deepEqual(fresh, baseline)) {
                this.setMessageText('Pilot state changed while loading the contract. Please try again.');
                return;
            }
            input.components.set(PlayerStateComponent, state);
            if (this.target?.pers && this.hailedUuid) {
                notifyPersLinkAccepted(input, this.hailedUuid, offer.mission.id, accepted.missionUuid);
            }
            this.setMessageText('Contract confirmed!');
            this.buttons.assistance.setText('Request Assistance');
            this.isOfferingContract = false;
            this.pendingShipboardOffer = undefined;
            this.pendingDestinationOptions = undefined;
        } catch (error) {
            if (this.lifecycle === lifecycle) {
                this.setMessageText('Contract could not be loaded. Please try again.');
                console.warn('Comms contract acceptance failed', error);
            }
        } finally {
            if (this.lifecycle === lifecycle) this.acceptingContract = false;
        }
    }

    private requestAssistance() {
        if (this.isOfferingContract && this.pendingShipboardOffer) {
            void this.acceptContract();
            return;
        }
        const mode = classifyChannel(this.target);
        switch (mode.kind) {
            case 'planet': this.demandPlanetTribute(); return;
            case 'escort': this.orderAttackTarget(); return;
            case 'hostile': this.offerBribe(); return;
            case 'friendly': break;
            default: assertNever(mode, 'Unknown comms channel mode');
        }
        if (this.assistancePoll !== undefined || this.reconcileAssistance()) return;
        const state = this.input?.components.get(PlayerStateComponent);
        const shipData = this.input?.components.get(ShipDataComponent);
        const helper = this.hailedUuid;
        if (!state || !helper) return;

        if (this.pendingPrice > 0) {
            this.acceptPrice(this.pendingPrice);
            return;
        }
        const request = this.input.components.get(AssistanceRequestComponent);
        const decision = assistanceDecision({
            relation: mode.relation,
            hostile: false,
            record: mode.record,
            fuel: state.fuel ?? 0,
            fuelCapacity: effectiveFuelCapacity(
                shipData,
                this.input.components.get(ShipPhysicsComponent),
                state.shipId,
            ),
            disabled: Boolean(this.input.components.get(DisabledComponent)),
            roadsideAssistance: mode.roadsideAssistance,
            isEscort: false,
            generosity: assistanceGenerosity(this.input.uuid, helper),
        });
        this.say(decision.block, this.priceSuffix(decision.outcome, decision.price));
        if (decision.outcome === 'granted') {
            this.submitAssistance('request', helper, request?.sequence ?? 0);
        } else if (decision.outcome === 'wantsPayment') {
            this.pendingPrice = decision.price;
            this.buttons.assistance.setText('Accept Price');
        }
    }

    private priceSuffix(outcome: AssistanceOutcome, price: number): string {
        return outcome === 'wantsPayment' && price > 0 ? ` (${price} credits)` : '';
    }

    private orderAttackTarget() {
        const name = this.target?.name ?? 'Escort';
        const targetUuid = this.input?.components.get(TargetComponent)?.target;
        if (!targetUuid) {
            this.appendMessageText(`${name}: "No target currently locked on flagship sensors."`, '\n\n');
            return;
        }
        if (this.input) {
            const currentOrder = this.input.components.get(EscortOrderComponent);
            this.input.components.set(EscortOrderComponent, {
                mode: 'attack',
                sequence: (currentOrder?.sequence ?? 0) + 1,
                targetUuid,
            });
        }
        this.appendMessageText(`${name}: "Target locked! Engaging target with full weapon batteries."`, '\n\n');
    }

    private offerBribe() {
        const state = this.input?.components.get(PlayerStateComponent);
        const name = this.target?.name ?? 'Vessel';
        if (!state || state.credits < HOSTILE_BRIBE_COST) {
            this.appendMessageText(`${name}: "You don't even have ${HOSTILE_BRIBE_COST.toLocaleString()} credits to offer! Die!"`, '\n\n');
            return;
        }
        this.submitMercyRequest('bribe');
    }

    private begForMercy() {
        this.submitMercyRequest('mercy');
    }

    private submitMercyRequest(kind: 'mercy' | 'bribe') {
        if (this.mercyPoll !== undefined || !this.input || !this.hailedUuid) {
            return;
        }
        const prevReq = this.input.components.get(MercyRequestComponent);
        const prevOut = this.input.components.get(MercyOutcomeComponent);
        const sequence = Math.max(prevReq?.sequence ?? 0, prevOut?.sequence ?? 0) + 1;
        this.mercyTarget = this.hailedUuid;
        this.mercySequence = sequence;
        this.input.components.set(MercyRequestComponent, {
            target: this.hailedUuid,
            sequence,
            kind,
        });
        this.setMessageText(kind === 'bribe'
            ? `Transmitting bribe offer (${HOSTILE_BRIBE_COST.toLocaleString()} cr)...`
            : 'Transmitting plea for mercy...');
        this.mercyDeadline = Date.now() + Comms.OUTCOME_TIMEOUT_MS;
        const current = this.contextGuard();
        const poll = setInterval(() => {
            if (!current()) {
                clearInterval(poll);
                if (this.mercyPoll === poll) this.mercyPoll = undefined;
                return;
            }
            this.updateMercyOutcome();
        }, 100);
        (poll as { unref?: () => void }).unref?.();
        this.mercyPoll = poll;
    }

    private updateMercyOutcome() {
        const outcome = this.input?.components.get(MercyOutcomeComponent);
        const name = this.target?.name ?? 'Vessel';
        if (outcome && outcome.target === this.mercyTarget
            && outcome.sequence === this.mercySequence) {
            if (outcome.accepted) {
                if (this.target) {
                    this.target.hostile = false;
                }
                if (this.buttons?.mercy?.container) {
                    this.buttons.mercy.container.visible = false;
                }
                if (outcome.kind === 'bribe') {
                    this.say('pleasureDoingBusiness');
                    const cost = outcome.cost ?? HOSTILE_BRIBE_COST;
                    this.appendMessageText(`${name}: "Credits received (${cost.toLocaleString()} cr). We will hold fire. Get out of our sight!"`, '\n\n');
                } else {
                    this.say('leaveYouAlone');
                    this.appendMessageText(`${name} agrees to spare your ship and breaks off the attack!`, '\n\n');
                }
            } else if (outcome.reason === 'cannot-afford') {
                this.say('dieCheapskate');
                this.appendMessageText(`${name}: "You cannot afford the ${(outcome.cost ?? HOSTILE_BRIBE_COST).toLocaleString()} cr bribe!"`, '\n\n');
            } else {
                this.say('mockingRefusal');
                this.appendMessageText(`${name}: "Mercy? Not today, pilot!"`, '\n\n');
            }
        } else if (Date.now() >= this.mercyDeadline) {
            this.setMessageText('No response to your transmission.');
        } else {
            return;
        }
        this.stopMercyOutcomePolling();
    }

    private stopMercyOutcomePolling() {
        if (this.mercyPoll !== undefined) {
            clearInterval(this.mercyPoll);
            this.mercyPoll = undefined;
        }
    }

    private acceptPrice(price: number) {
        const state = this.input?.components.get(PlayerStateComponent);
        const helper = this.hailedUuid;
        if (!state || !helper) return;
        if (state.credits < price) {
            this.say('cannotAfford');
            return;
        }
        const request = this.input.components.get(AssistanceRequestComponent);
        this.pendingPrice = 0;
        this.buttons.assistance.setText('Request Assistance');
        this.submitAssistance('accept', helper, request?.sequence ?? 0);
    }

    private submitAssistance(action: 'request' | 'accept', helper: string, previousSequence: number) {
        if (!this.input || this.reconcileAssistance()) return;
        const outcome = this.input.components.get(AssistanceOutcomeComponent);
        const request = this.input.components.get(AssistanceRequestComponent);
        const sequence = Math.max(previousSequence, request?.sequence ?? 0, outcome?.sequence ?? 0) + 1;
        this.input.components.set(AssistanceRequestComponent, { helper, sequence, action });
        this.assistanceHelper = helper;
        this.assistanceSequence = sequence;
        this.say('onMyWay');
        this.startAssistanceOutcomePolling();
    }

    private reconcileAssistance(): boolean {
        const outcome = this.input?.components.get(AssistanceOutcomeComponent);
        const request = this.input?.components.get(AssistanceRequestComponent);
        // A paid rescue remains authoritative even when a later request was ignored.
        const pending = outcome?.phase === 'approaching'
            ? outcome
            : request && (!outcome || request.sequence > outcome.sequence
                || (request.sequence === outcome.sequence && request.helper !== outcome.helper))
                ? request : undefined;
        if (!pending) return false;
        this.assistanceHelper = pending.helper;
        this.assistanceSequence = pending.sequence;
        this.pendingPrice = 0;
        this.say('onMyWay');
        this.startAssistanceOutcomePolling();
        return true;
    }

    private startAssistanceOutcomePolling() {
        // Reconciliation may switch the watched rescue, but must not extend the wait.
        if (this.assistancePoll !== undefined) return;
        this.assistanceDeadline = Date.now() + Comms.OUTCOME_TIMEOUT_MS;
        const current = this.contextGuard();
        const poll = setInterval(() => {
            if (!current()) {
                clearInterval(poll);
                if (this.assistancePoll === poll) this.assistancePoll = undefined;
                return;
            }
            this.updateAssistanceOutcome();
        }, 100);
        this.assistancePoll = poll;
    }

    private stopAssistanceOutcomePolling() {
        if (this.assistancePoll !== undefined) {
            clearInterval(this.assistancePoll);
            this.assistancePoll = undefined;
        }
    }

    private updateAssistanceOutcome() {
        const helper = this.assistanceHelper;
        const sequence = this.assistanceSequence;
        const outcome = this.input?.components.get(AssistanceOutcomeComponent);
        if (outcome?.phase === 'approaching'
            && (outcome.helper !== helper || outcome.sequence !== sequence)) {
            // The server may retain a paid rescue and ignore the request we sent.
            // Watch that rescue explicitly, never treat its result as ours.
            this.assistanceHelper = outcome.helper;
            this.assistanceSequence = outcome.sequence;
        }
        if (!helper || sequence === undefined || !outcome
            || outcome.helper !== helper || outcome.sequence !== sequence
            || outcome.phase === 'approaching') {
            if (this.assistanceDeadline && Date.now() >= this.assistanceDeadline) {
                this.stopAssistanceOutcomePolling();
                this.setMessageText('Assistance response timed out; rescue status unknown. Reopen or request assistance to check again.');
            }
            return;
        }
        switch (outcome.phase) {
            case 'completed':
                this.say('takeItAndGo');
                break;
            case 'failed': {
                this.say(this.failureBlock(outcome.reason));
                const explanation = outcome.reason === 'helper-disabled'
                    ? 'The assisting ship is disabled and cannot complete the rescue.'
                    : outcome.reason === 'government-unavailable'
                        ? 'Assistance is unavailable because government information could not be verified.'
                        : '';
                if (explanation) this.appendMessageText(explanation, '\n');
                const refunded = outcome.refundedCredits;
                if (refunded !== undefined && Number.isFinite(refunded) && refunded > 0) {
                    this.appendMessageText(`Server confirmed a refund of ${refunded.toLocaleString()} credits.`, '\n');
                }
                break;
            }
            default:
                assertNever(outcome.phase, 'Unknown assistance outcome phase');
        }
        this.stopAssistanceOutcomePolling();
    }

    private failureBlock(reason: AssistanceFailureReason | undefined): CommsBlockName {
        if (reason === undefined) return 'cannotHelp';
        switch (reason) {
            case 'cannot-afford': return 'cannotAfford';
            case 'hostile': return 'inYourDreams';
            case 'not-stranded': return 'notInTrouble';
            case 'payment-required': return 'helpForPay';
            case 'refused': return 'tooBusy';
            case 'invalid-request': case 'invalid-helper': case 'helper-disabled':
            case 'government-unavailable': case 'invalid-player': case 'busy':
            case 'timeout': case 'helper-destroyed': case 'player-destroyed':
            case 'helper-jumped': case 'player-jumped': case 'helper-left-system':
            case 'player-left-system':
                return 'cannotHelp';
            default:
                return assertNever(reason, 'Unknown assistance failure reason');
        }
    }

    protected override done() {
        this.lifecycle = (this.lifecycle ?? 0) + 1;
        this.backgroundGeneration = (this.backgroundGeneration ?? 0) + 1;
        this.stopAssistanceOutcomePolling();
        this.stopSurrenderOutcomePolling();
        this.stopDominationOutcomePolling();
        this.stopMercyOutcomePolling();
        this.acceptingContract = false;
        const finishShow = this.finishShow;
        this.finishShow = undefined;
        this.container.visible = false;
        this.unmountFromStage();
        this.controls.unbind();
        this.pendingShipboardOffer = undefined;
        this.pendingDestinationOptions = undefined;
        this.isOfferingContract = false;
        this.pendingPrice = 0;
        finishShow?.();
    }

    override destroy(): void {
        this.done();
        super.destroy();
    }

    private async loadLines() {
        const lists = this.gameData.data.StringList;
        if (!lists) return;
        this.lines ??= await lists.get(COMMS_STRING_LIST).then(list => list.strings).catch(() => undefined);
        this.channelLines ??= await lists.get(COMMS_CHANNEL_STRING_LIST).then(list => list.strings).catch(() => undefined);
    }
}

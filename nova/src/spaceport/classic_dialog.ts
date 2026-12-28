import * as PIXI from "pixi.js";
import { Observable } from "rxjs";
import { GameData } from "../client/gamedata/GameData";
import { ControlEvent } from "../nova_plugin/controls_plugin";
import { domModalManager, isTextEntryTarget } from "../ui/dom_modal_manager";
import { Button } from "./button";
import { Menu } from "./menu";

export const CLASSIC_MAC_FONT = {
    fontFamily: "Geneva, Monaco, Chicago, Arial, sans-serif",
    fontSize: 11,
    fill: 0xffffff,
    align: "left",
} as const;

export const CLASSIC_MAC_TITLE_FONT = {
    fontFamily: "Geneva, Chicago, Arial, sans-serif",
    fontSize: 13,
    fontWeight: "bold" as const,
    fill: 0xffd588,
    align: "center" as const,
};

export interface ClassicDialogPosition {
    x: number;
    y: number;
}

export type ClassicDialogTextSection<TData> = {
    type: "text";
    id?: string;
    position: ClassicDialogPosition;
    content: string | ((data: TData) => string);
    style?: PIXI.TextStyleOptions;
    width?: number;
};

export type ClassicDialogColumnsSection<TData> = {
    type: "columns";
    id?: string;
    position: ClassicDialogPosition;
    colWidth?: number;
    items: Array<{
        label: string;
        value: string | ((data: TData) => string);
        color?: number;
    }>;
};

export type ClassicDialogCustomSection<TData> = {
    type: "custom";
    id?: string;
    preserveChildren?: boolean;
    render: (
        container: PIXI.Container,
        data: TData,
        gameData: GameData,
    ) => void | Promise<void>;
};

export type ClassicDialogSection<TData> =
    | ClassicDialogTextSection<TData>
    | ClassicDialogColumnsSection<TData>
    | ClassicDialogCustomSection<TData>;

export interface ClassicDialogButton<TData> {
    id: string;
    label: string;
    width?: number;
    position: ClassicDialogPosition;
    isDefault?: boolean;
    isCancel?: boolean;
    /** Keep the dialog open after running `action` instead of dismissing it. */
    keepOpen?: boolean;
    action?: (
        dialog: ClassicDialog<TData>,
        data: TData,
    ) => void | TData | Promise<void | TData>;
}

export interface ClassicDialogConfig<TData> {
    background?: string;
    title?: string | ((data: TData) => string);
    titlePosition?: ClassicDialogPosition;
    titleStyle?:
        | PIXI.TextStyleOptions
        | ((data: TData) => PIXI.TextStyleOptions);
    subtitle?: string | ((data: TData) => string);
    subtitlePosition?: ClassicDialogPosition;
    sections?: ClassicDialogSection<TData>[];
    buttons?: ClassicDialogButton<TData>[];
    onShow?: (
        dialog: ClassicDialog<TData>,
        data: TData,
    ) => void | Promise<void>;
    customControls?: Record<
        string,
        (dialog: ClassicDialog<TData>, data: TData) => void
    >;
}

export const DEFAULT_DIALOG_BACKGROUND = "nova:8517";

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
    return (typeof value === "object" || typeof value === "function")
        && value !== null
        && typeof (value as PromiseLike<T>).then === "function";
}

/**
 * Declarative Classic Mac OS Dialog for Escape Velocity Nova spaceport,
 * info sheets, prompts, notices, and interactions.
 */
export class ClassicDialog<TData> extends Menu<TData> {
    private readonly titleText = new PIXI.Text({ text: "", style: CLASSIC_MAC_TITLE_FONT });
    private readonly subtitleText = new PIXI.Text({
        text: "",
        style: {
            ...CLASSIC_MAC_FONT,
            fontSize: 10,
            fill: 0xb0b0b0,
            align: "center",
        },
    });
    private readonly sectionContainers = new Map<string, PIXI.Container>();
    private readonly sectionTexts = new Map<string, PIXI.Text>();
    private readonly buttonsMap = new Map<string, Button>();
    private readonly defaultBtn?: ClassicDialogButton<TData>;
    private readonly cancelBtn?: ClassicDialogButton<TData>;
    private customOutput?: TData;
    private waitingForResult = false;
    private actionInFlight = false;
    private activeKeyHandler?: (e: KeyboardEvent) => void;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
        private readonly config: ClassicDialogConfig<TData>,
    ) {
        super(
            gameData,
            config.background || DEFAULT_DIALOG_BACKGROUND,
            controlEvents,
        );

        this.defaultBtn = (config.buttons || []).find((b) => b.isDefault);
        this.cancelBtn = (config.buttons || []).find((b) => b.isCancel);

        // Title setup
        const titlePos = config.titlePosition || { x: 0, y: -68 };
        this.titleText.anchor.set(0.5, 0);
        this.titleText.position.set(titlePos.x, titlePos.y);
        if (config.titleStyle && typeof config.titleStyle !== "function") {
            Object.assign(this.titleText.style, config.titleStyle);
        }
        this.container.addChild(this.titleText);

        // Subtitle setup
        if (config.subtitle) {
            const subPos = config.subtitlePosition || { x: 0, y: titlePos.y + 18 };
            this.subtitleText.anchor.set(0.5, 0);
            this.subtitleText.position.set(subPos.x, subPos.y);
            this.container.addChild(this.subtitleText);
        }

        // Setup sections
        for (let i = 0; i < (config.sections || []).length; i++) {
            const sec = config.sections![i];
            const sectionId = sec.id || `section_${i}`;

            if (sec.type === "text") {
                const style: PIXI.TextStyleOptions = {
                    ...CLASSIC_MAC_FONT,
                    ...(sec.width ? { wordWrap: true, wordWrapWidth: sec.width } : {}),
                    ...(sec.style || {}),
                };
                const textNode = new PIXI.Text({ text: "", style });
                textNode.position.set(sec.position.x, sec.position.y);
                this.container.addChild(textNode);
                this.sectionTexts.set(sectionId, textNode);
            } else if (sec.type === "columns") {
                const colContainer = new PIXI.Container();
                colContainer.position.set(sec.position.x, sec.position.y);
                this.container.addChild(colContainer);
                this.sectionContainers.set(sectionId, colContainer);
            } else if (sec.type === "custom") {
                const customContainer = new PIXI.Container();
                this.container.addChild(customContainer);
                this.sectionContainers.set(sectionId, customContainer);
            }
        }

        // Setup buttons
        const buttonInstances: Record<string, Button> = {};
        for (const btnConfig of config.buttons || []) {
            const btn = new Button(
                gameData,
                btnConfig.label,
                btnConfig.width || 60,
                btnConfig.position,
            );
            this.buttonsMap.set(btnConfig.id, btn);
            buttonInstances[btnConfig.id] = btn;

            btn.click.subscribe(() => {
                void this.triggerButton(btnConfig);
            });
        }
        this.addButtons(buttonInstances);

        // Controls binding
        const controlsMap: Record<string, () => void> = {};

        const defaultBtn = this.defaultBtn;
        if (defaultBtn) {
            const defaultAction = () => {
                void this.triggerButton(defaultBtn);
            };
            controlsMap.buy = defaultAction;
            controlsMap.properties = defaultAction;
        }

        const cancelBtn = this.cancelBtn;
        if (cancelBtn) {
            const cancelAction = () => {
                void this.triggerButton(cancelBtn);
            };
            controlsMap.depart = cancelAction;
        } else {
            controlsMap.depart = () => {
                if (this.waitingForResult && !this.actionInFlight) {
                    this.closeWithResult();
                }
            };
        }

        if (config.customControls) {
            for (const [key, handler] of Object.entries(config.customControls)) {
                controlsMap[key] = () => handler(this, this.input);
            }
        }

        this.controls.controls = controlsMap;
    }

    getTitleText(): PIXI.Text {
        return this.titleText;
    }

    getButton(id: string): Button | undefined {
        return this.buttonsMap.get(id);
    }

    /** True while the dialog is visible and actively awaiting user input. */
    protected get isWaitingForResult(): boolean {
        return !this.container.destroyed && this.container.visible && this.waitingForResult;
    }

    /** True when keyboard shortcuts may trigger dialog actions (matches ClassicDialog's own keyHandler guard). */
    protected get isActiveDialog(): boolean {
        return this.isWaitingForResult && !this.actionInFlight;
    }

    private async triggerButton(btnConfig: ClassicDialogButton<TData>): Promise<void> {
        if (!this.waitingForResult || this.actionInFlight) {
            return;
        }
        const btn = this.buttonsMap.get(btnConfig.id);
        if (btn && (!btn.container.visible || btn.container.eventMode === 'none')) {
            return;
        }
        this.actionInFlight = true;
        try {
            if (btnConfig.action) {
                const maybeResult = btnConfig.action(this, this.input);
                const result = isPromiseLike(maybeResult) ? await maybeResult : maybeResult;
                if (result !== undefined) {
                    this.customOutput = result;
                }
            }
            if (this.waitingForResult && !btnConfig.keepOpen) {
                this.closeWithResult();
            }
        } finally {
            this.actionInFlight = false;
        }
    }

    private closeWithResult() {
        this.waitingForResult = false;
        if (this.customOutput !== undefined) {
            this.input = this.customOutput;
        }
        this.done();
    }

    override async show(input: TData): Promise<TData> {
        await this.buildPromise;
        this.setInput(input);
        this.customOutput = undefined;
        this.waitingForResult = false;
        this.actionInFlight = false;

        // Render title
        if (typeof this.config.title === "function") {
            this.titleText.text = this.config.title(input);
        } else if (this.config.title) {
            this.titleText.text = this.config.title;
        }
        if (typeof this.config.titleStyle === "function") {
            Object.assign(this.titleText.style, this.config.titleStyle(input));
        }

        // Render subtitle
        if (typeof this.config.subtitle === "function") {
            this.subtitleText.text = this.config.subtitle(input);
        } else if (this.config.subtitle) {
            this.subtitleText.text = this.config.subtitle;
        }

        // Sync button visibility & initial state BEFORE awaiting async custom section renders
        if (this.config.onShow) {
            await this.config.onShow(this, input);
        }

        // Render sections
        for (let i = 0; i < (this.config.sections || []).length; i++) {
            const sec = this.config.sections![i];
            const sectionId = sec.id || `section_${i}`;

            if (sec.type === "text") {
                const textNode = this.sectionTexts.get(sectionId);
                if (textNode) {
                    textNode.text =
                        typeof sec.content === "function"
                            ? sec.content(input)
                            : sec.content;
                }
            } else if (sec.type === "columns") {
                const container = this.sectionContainers.get(sectionId);
                if (container) {
                    for (const child of container.removeChildren()) {
                        child.destroy({ children: true });
                    }
                    let currentY = 0;
                    for (const item of sec.items) {
                        const valStr =
                            typeof item.value === "function"
                                ? item.value(input)
                                : item.value;
                        const labelText = new PIXI.Text({
                            text: item.label,
                            style: {
                                ...CLASSIC_MAC_FONT,
                                fill: item.color ?? 0xcccccc,
                            },
                        });
                        labelText.position.set(0, currentY);

                        const valueText = new PIXI.Text({
                            text: valStr,
                            style: {
                                ...CLASSIC_MAC_FONT,
                                fill: 0xffffff,
                                fontWeight: "bold",
                            },
                        });
                        valueText.position.set(sec.colWidth || 120, currentY);

                        container.addChild(labelText, valueText);
                        currentY += 18;
                    }
                }
            } else if (sec.type === "custom") {
                const container = this.sectionContainers.get(sectionId);
                if (container) {
                    const removed = container.removeChildren();
                    if (!sec.preserveChildren) {
                        for (const child of removed) {
                            child.destroy({ children: true });
                        }
                    }
                    await sec.render(container, input, this.gameData);
                }
            }
        }

        const keyHandler = (e: KeyboardEvent) => {
            if (!this.container.visible || !this.waitingForResult || this.actionInFlight) return;
            if (isTextEntryTarget(e.target)) return;
            if (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter' || e.key === ' ' || e.code === 'Space') {
                if (domModalManager.isBlockingFlightKeys()) return;
                e.preventDefault();
                e.stopPropagation();
                if (this.defaultBtn) {
                    void this.triggerButton(this.defaultBtn);
                } else if (this.cancelBtn) {
                    void this.triggerButton(this.cancelBtn);
                }
            } else if (e.key === 'Escape' || e.code === 'Escape') {
                if (domModalManager.hasOpenModal()) return;
                e.preventDefault();
                e.stopPropagation();
                if (this.cancelBtn) {
                    void this.triggerButton(this.cancelBtn);
                } else {
                    this.closeWithResult();
                }
            }
        };

        this.detachKeyHandler();
        this.activeKeyHandler = keyHandler;
        if (typeof window !== 'undefined') {
            window.addEventListener('keydown', keyHandler, true);
        }

        this.waitingForResult = true;
        try {
            return await super.show(input);
        } finally {
            this.waitingForResult = false;
            this.detachKeyHandler();
        }
    }

    private detachKeyHandler(): void {
        if (this.activeKeyHandler && typeof window !== 'undefined') {
            window.removeEventListener('keydown', this.activeKeyHandler, true);
            this.activeKeyHandler = undefined;
        }
    }

    override destroy(): void {
        this.waitingForResult = false;
        this.detachKeyHandler();
        super.destroy();
    }
}

/**
 * Factory helper for creating declarative Classic Mac OS dialogs.
 */
export function createClassicDialog<TData = void>(
    gameData: GameData,
    controlEvents: Observable<ControlEvent>,
    config: ClassicDialogConfig<TData>,
): ClassicDialog<TData> {
    return new ClassicDialog(gameData, controlEvents, config);
}

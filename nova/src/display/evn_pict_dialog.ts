import { NovaDataType } from 'novadatainterface/NovaDataInterface';
import { artworkUrl } from '../client/artwork_url';
import { CLASSIC_HUD_CSS } from './classic_hud_theme';

export const EVN_PICT_8507_WIDTH = 614;
export const EVN_PICT_8507_HEIGHT = 537;

export const EVN_PICT_8524_WIDTH = 441;
export const EVN_PICT_8524_HEIGHT = 414;

export function evnPictUrl(pictId: string): string {
    return artworkUrl(NovaDataType.PictImage, pictId);
}

/**
 * Authentic 25px-tall retail EV Nova 3-slice steel button (`PICT 7500-7502`
 * normal, `PICT 7503-7505` pressed) with weathered brushed-steel CSS fallback
 * for headless tests or TCs without button PICTs.
 */
export function createEvnRetailButton(
    label: string,
    innerWidth: number,
    onClick: () => void,
    options: { datasetKey?: string; disabled?: boolean } = {},
): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    if (options.datasetKey) {
        btn.dataset[options.datasetKey] = '';
    }
    btn.disabled = Boolean(options.disabled);
    const totalWidth = Math.max(48, Math.round(innerWidth) + 26);
    btn.style.cssText = `
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: ${totalWidth}px;
        height: 25px;
        padding: 0;
        border: none;
        box-shadow: inset 0 0 0 1px #4e545e;
        border-radius: 0;
        background: linear-gradient(180deg, #3c4047 0%, #24272c 52%, #191b1f 100%);
        color: ${options.disabled ? '#555860' : '#ffffff'};
        font-family: Charcoal, ${CLASSIC_HUD_CSS.fontFamily};
        font-size: 12px;
        font-weight: 600;
        letter-spacing: 0.02em;
        cursor: ${options.disabled ? 'default' : 'pointer'};
        user-select: none;
        overflow: hidden;
        box-sizing: border-box;
    `;

    const leftCap = document.createElement('span');
    const midTile = document.createElement('span');
    const rightCap = document.createElement('span');
    const labelSpan = document.createElement('span');

    const applyVisualState = (state: 'normal' | 'clicked' | 'grey') => {
        const ids = state === 'clicked'
            ? ['nova:7503', 'nova:7504', 'nova:7505']
            : state === 'grey'
                ? ['nova:7506', 'nova:7507', 'nova:7508']
                : ['nova:7500', 'nova:7501', 'nova:7502'];
        leftCap.style.cssText = `
            position: absolute; left: 0; top: 0; width: 13px; height: 25px;
            background-image: url('${evnPictUrl(ids[0])}');
            background-size: 13px 25px; background-repeat: no-repeat;
            pointer-events: none;
        `;
        midTile.style.cssText = `
            position: absolute; left: 13px; right: 13px; top: 0; height: 25px;
            background-image: url('${evnPictUrl(ids[1])}');
            background-size: auto 25px; background-repeat: repeat-x;
            pointer-events: none;
        `;
        rightCap.style.cssText = `
            position: absolute; right: 0; top: 0; width: 13px; height: 25px;
            background-image: url('${evnPictUrl(ids[2])}');
            background-size: 13px 25px; background-repeat: no-repeat;
            pointer-events: none;
        `;
        labelSpan.style.color = state === 'clicked'
            ? '#a0a4ac'
            : state === 'grey'
                ? '#4c5058'
                : '#ffffff';
    };

    labelSpan.textContent = label;
    labelSpan.style.cssText = `
        position: relative;
        z-index: 1;
        line-height: 25px;
        text-shadow: 0 1px 0 #000000;
        pointer-events: none;
    `;

    applyVisualState(options.disabled ? 'grey' : 'normal');
    btn.append(leftCap, midTile, rightCap, labelSpan);

    if (!options.disabled) {
        btn.addEventListener('pointerdown', () => applyVisualState('clicked'));
        btn.addEventListener('pointerup', () => applyVisualState('normal'));
        btn.addEventListener('pointerleave', () => applyVisualState('normal'));
        btn.addEventListener('pointercancel', () => applyVisualState('normal'));
        btn.addEventListener('click', (event) => {
            event.stopPropagation();
            btn.blur();
            applyVisualState('normal');
            onClick();
        });
    }

    return btn;
}

export interface Evn8507DialogElements {
    readonly root: HTMLDivElement;
    readonly upperWell: HTMLDivElement;
    readonly dividerStrip: HTMLDivElement;
    readonly lowerLeftWell: HTMLDivElement;
    readonly buttonTray: HTMLDivElement;
}

/**
 * Builds the authentic retail EV Nova `PICT 8507` (614x537) status/standings
 * dialog chassis (matching `ShipInfo` and `HangarDialog` slot geometry) with
 * crisp weathered-steel fallback styling when `PictImage` is absent.
 */
export function createEvn8507DialogChassis(datasetKey: string): Evn8507DialogElements {
    const root = document.createElement('div');
    root.dataset[datasetKey] = '';
    root.dataset.evnPictChassis = 'nova:8507';
    root.style.cssText = `
        position: fixed;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        width: ${EVN_PICT_8507_WIDTH}px;
        height: ${EVN_PICT_8507_HEIGHT}px;
        max-width: 96vw;
        max-height: 94vh;
        display: none;
        background-color: #2b2e34;
        background-image: url('${evnPictUrl('nova:8507')}'), linear-gradient(180deg, #3c4048 0%, #282b31 48%, #1f2228 100%);
        background-size: ${EVN_PICT_8507_WIDTH}px ${EVN_PICT_8507_HEIGHT}px, 100% 100%;
        background-repeat: no-repeat;
        border: none;
        border-radius: 0;
        box-shadow: inset 0 0 0 1px #59606c, 0 12px 36px rgba(0, 0, 0, 0.85);
        font-family: ${CLASSIC_HUD_CSS.fontFamily};
        color: #ffffff;
        user-select: none;
        pointer-events: auto;
        box-sizing: border-box;
        z-index: 520;
    `;

    // Upper pure-#000000 CRT well: measured slot x=4, y=2, w=603, h=404
    const upperWell = document.createElement('div');
    upperWell.dataset.evnUpperWell = '';
    upperWell.style.cssText = `
        position: absolute;
        left: 6px;
        top: 4px;
        width: 600px;
        height: 400px;
        background: #000000;
        border: 1px solid #353942;
        box-sizing: border-box;
        padding: 8px 10px;
        overflow-y: auto;
        overflow-x: hidden;
        display: flex;
        flex-direction: column;
    `;

    // Divider strip: measured slot x=4, y=410, w=603, h=27
    const dividerStrip = document.createElement('div');
    dividerStrip.dataset.evnDividerStrip = '';
    dividerStrip.style.cssText = `
        position: absolute;
        left: 6px;
        top: 410px;
        width: 600px;
        height: 27px;
        background: #000000;
        border: 1px solid #353942;
        box-sizing: border-box;
        padding: 0 10px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-size: 10px;
        color: #e8df7a;
    `;

    // Lower-left CRT well: measured slot x=12, y=444, w=244, h=80 (clear of button block)
    const lowerLeftWell = document.createElement('div');
    lowerLeftWell.dataset.evnLowerWell = '';
    lowerLeftWell.style.cssText = `
        position: absolute;
        left: 12px;
        top: 444px;
        width: 248px;
        height: 82px;
        background: #000000;
        border: 1px solid #353942;
        box-sizing: border-box;
        padding: 6px 8px;
        display: flex;
        align-items: center;
        gap: 8px;
        overflow: hidden;
    `;

    // Bottom-right steel button block
    const buttonTray = document.createElement('div');
    buttonTray.dataset.evnButtonTray = '';
    buttonTray.style.cssText = `
        position: absolute;
        left: 274px;
        top: 444px;
        width: 328px;
        height: 82px;
        display: flex;
        align-items: flex-end;
        justify-content: flex-end;
        gap: 10px;
        padding: 0 8px 10px 8px;
        box-sizing: border-box;
    `;

    root.append(upperWell, dividerStrip, lowerLeftWell, buttonTray);
    return { root, upperWell, dividerStrip, lowerLeftWell, buttonTray };
}

export interface Evn8524DialogElements {
    readonly root: HTMLDivElement;
    readonly titleEl: HTMLDivElement;
    readonly bodyWell: HTMLDivElement;
    readonly buttonTray: HTMLDivElement;
}

/**
 * Builds the authentic retail 3-piece `PICT 8524/8525/8526` (441x414) EV Nova
 * briefing/controls dialog chassis (matching `LandingNoticeDialog`), with crisp
 * weathered brushed-steel fallback styling when `PictImage` is absent.
 */
export function createEvn8524DialogChassis(datasetKey: string): Evn8524DialogElements {
    const root = document.createElement('div');
    root.dataset[datasetKey] = '';
    root.dataset.evnPictChassis = 'nova:8524/8525/8526';
    root.style.cssText = `
        position: fixed;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        width: ${EVN_PICT_8524_WIDTH}px;
        height: ${EVN_PICT_8524_HEIGHT}px;
        max-width: 94vw;
        max-height: 92vh;
        display: none;
        background-color: #2b2e34;
        background-image:
            url('${evnPictUrl('nova:8524')}'),
            url('${evnPictUrl('nova:8526')}'),
            url('${evnPictUrl('nova:8525')}'),
            linear-gradient(180deg, #3c4048 0%, #282b31 50%, #1e2126 100%);
        background-position: 0 0, 0 374px, 0 9px, 0 0;
        background-size: 441px 9px, 441px 40px, 441px 365px, 100% 100%;
        background-repeat: no-repeat;
        border: none;
        border-radius: 0;
        box-shadow: inset 0 0 0 1px #59606c, 0 12px 34px rgba(0, 0, 0, 0.85);
        font-family: ${CLASSIC_HUD_CSS.fontFamily};
        color: #ffffff;
        user-select: none;
        pointer-events: auto;
        box-sizing: border-box;
        z-index: 525;
    `;

    const titleEl = document.createElement('div');
    titleEl.style.cssText = `
        position: absolute;
        left: 16px;
        right: 16px;
        top: 14px;
        text-align: center;
        font-size: 12px;
        font-weight: 700;
        letter-spacing: 0.08em;
        color: #e8df7a;
        text-shadow: 0 1px 0 #000000;
    `;

    const bodyWell = document.createElement('div');
    bodyWell.dataset.evnBodyWell = '';
    bodyWell.style.cssText = `
        position: absolute;
        left: 16px;
        top: 38px;
        width: 409px;
        height: 326px;
        background: #000000;
        border: 1px solid #353942;
        box-sizing: border-box;
        padding: 10px 12px;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
    `;

    const buttonTray = document.createElement('div');
    buttonTray.dataset.evnButtonTray = '';
    buttonTray.style.cssText = `
        position: absolute;
        left: 16px;
        right: 16px;
        bottom: 8px;
        height: 28px;
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 8px;
    `;

    root.append(titleEl, bodyWell, buttonTray);
    return { root, titleEl, bodyWell, buttonTray };
}

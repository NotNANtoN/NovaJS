const STYLE_ID = 'nova-start-menu-styles';

export const PILOT_STATS_RED = '#98000e';

export const PANEL_STYLE = `
  box-sizing: border-box; border: 2px solid #77766f; border-radius: 3px;
  background:
    linear-gradient(rgba(110, 24, 20, .48), rgba(13, 8, 8, .96)),
    repeating-linear-gradient(0deg, rgba(255, 255, 255, .035) 0 1px,
      rgba(0, 0, 0, .04) 1px 3px),
    #211b1a;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, .35),
    inset 0 -2px 0 rgba(0, 0, 0, .8),
    0 4px 14px rgba(0, 0, 0, .8);
`;

const START_MENU_CSS = `
.nova-menu-root {
  position: fixed; inset: 0; z-index: 1000; overflow: auto;
  display: flex; align-items: center; justify-content: center;
  padding: 12px; box-sizing: border-box;
  color: #f4f0e4; font-family: Charcoal, Geneva, Arial, sans-serif;
  background: radial-gradient(circle at 50% 35%, #190c10 0%, #050508 62%, #000 100%);
}
.nova-menu-root.nova-escape-root {
  display: none; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, .78);
}
.nova-menu-scene {
  position: relative;
  width: min(96vw, 1024px);
  max-width: 1024px;
  display: flex; align-items: center; justify-content: center;
}
.nova-menu-scene.is-retail {
  aspect-ratio: 4 / 3;
  width: min(96vw, 1024px, calc(96vh * 4 / 3));
  background: #000 center / 100% 100% no-repeat;
  box-shadow: 0 10px 40px rgba(0, 0, 0, .88);
}
.nova-menu-content {
  position: relative; width: 100%;
  display: flex; align-items: center; justify-content: center;
  text-align: center;
}
.nova-menu-scene.is-retail > .nova-menu-content.is-retail-home {
  position: absolute; inset: 0; display: block;
}
.nova-menu-content.nova-menu-fallback-content {
  display: flex; align-items: center; justify-content: center;
}
.nova-sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}
.nova-panel { ${PANEL_STYLE} }
.nova-field {
  box-sizing: border-box; border: 1px solid #716d64; border-radius: 2px;
  background: linear-gradient(#090707, #1b0e0c);
  box-shadow: inset 0 2px 6px rgba(0, 0, 0, .78);
}
.nova-btn {
  box-sizing: border-box; min-height: 40px; padding: 7px 20px;
  border: 1px solid #85827b; border-radius: 2px;
  color: #fff8e8; cursor: pointer; font: 16px Charcoal, Geneva, Arial, sans-serif;
  letter-spacing: .08em; text-shadow: 1px 1px #140000;
  background:
    linear-gradient(to bottom, rgba(255, 255, 255, .16), transparent 32%),
    linear-gradient(to bottom, #8f2524 0%, #571010 46%, #240606 100%);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, .4),
    inset 0 -2px 0 rgba(0, 0, 0, .75),
    0 2px 4px rgba(0, 0, 0, .65);
}
.nova-btn:hover:not(:disabled) {
  border-color: #d5cbb3;
  background:
    linear-gradient(to bottom, rgba(255, 255, 255, .25), transparent 32%),
    linear-gradient(to bottom, #b43b31 0%, #761817 46%, #3c0a08 100%);
}
.nova-btn:focus { outline: 1px solid #e4b18b; outline-offset: 2px; }
.nova-btn:disabled { opacity: .5; cursor: default; }
.nova-btn-wide { min-width: 150px; }
.nova-btn-back { min-width: 170px; }
.nova-btn-full { width: 100%; }
.nova-btn-compact { width: 100%; min-height: 34px; padding: 4px 10px; font-size: 13px; }

/* Retail title screen artwork overlays positioned in exact % of 1024x768 */
.nova-menu-logo {
  position: absolute;
  left: 18.6523%; top: 21.0938%; width: 63.8672%; height: 27.2135%;
  background-color: transparent; background-repeat: no-repeat;
  background-size: 100% auto;
}
.nova-menu-rollover {
  position: absolute;
  left: 43.3594%; top: 61.1979%; width: 13.2813%; height: 12.7604%;
  pointer-events: none; background-color: transparent;
  background-repeat: no-repeat; background-size: 700% 100%;
}
.nova-retail-btn {
  position: absolute; padding: 0; overflow: hidden; border: 0; border-radius: 0;
  cursor: pointer; color: transparent; font-size: 0; text-indent: -10000px;
  background-color: transparent; background-repeat: no-repeat;
  background-size: 200% 100%;
}
.nova-retail-btn:focus { outline: 1px solid #e6c3a0; outline-offset: 2px; }
.nova-retail-btn:disabled { opacity: .48; filter: grayscale(.8); cursor: default; }

.nova-pilot-stats {
  position: absolute;
  left: 32.8125%; top: 79.1667%; width: 38.2813%;
  display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr);
  justify-content: space-between; gap: 0 12px; color: ${PILOT_STATS_RED};
  text-align: left; font: clamp(9px, 1.05vw, 11px)/1.25 Geneva, Arial, sans-serif;
  text-shadow: 0 0 1px #280000;
}
.nova-pilot-stats dl { margin: 0; padding: 0; }
.nova-pilot-stats dl > div { margin: 0 0 5px; }
.nova-pilot-stats dt, .nova-pilot-stats dd { margin: 0; font-weight: 400; }
.nova-pilot-death {
  grid-column: 1 / -1; margin: 1px 0 0; color: ${PILOT_STATS_RED};
  font: clamp(9px, 1vw, 11px)/1.25 Geneva, Arial, sans-serif;
}
.nova-pilot-quarantine {
  position: absolute;
  left: 29.2969%; top: 78.6458%; width: 41.4063%; margin: 0;
  color: ${PILOT_STATS_RED}; font: clamp(10px, 1.1vw, 12px)/1.3 Geneva, Arial, sans-serif;
}
.nova-pilot-target-pict {
  position: absolute;
  left: 50.1953%; top: 87.7604%; width: auto; height: auto;
  max-width: 11%; max-height: 7.3%; transform: translate(-50%, -50%);
  object-fit: contain; pointer-events: none;
}

.nova-fallback-panel {
  width: min(94vw, 440px); padding: 28px;
}
.nova-fallback-title { margin: 0 0 24px; letter-spacing: .08em; font-size: clamp(20px, 4vw, 28px); }
.nova-fallback-notice {
  margin: -12px 0 20px; color: ${PILOT_STATS_RED};
  font: 12px/15px Geneva, Arial, sans-serif;
}
.nova-fallback-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }

.nova-mode-selector {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: center;
  font-family: Geneva, Arial, sans-serif;
}
.nova-mode-retail {
  position: absolute;
  left: 32.8125%; top: 75.2%; width: 34.375%;
  gap: 6px; font-size: clamp(9px, 1vw, 11px); line-height: 1.25; color: #d7b296;
}
.nova-mode-fallback {
  margin-top: 16px; padding-top: 12px;
  border-top: 1px solid rgba(180, 120, 90, .25);
  gap: 8px; font-size: 12px; line-height: 14px; color: #e6c3a0;
}
.nova-mode-select {
  background: #140808; color: #f4e2d0; border: 1px solid #783028;
  border-radius: 2px; padding: 3px 8px; font: inherit; cursor: pointer;
}

/* Responsive centered dialogs rendered at crisp native 1:1 CSS pixels */
.nova-dialog {
  position: relative; z-index: 2; text-align: center;
  max-height: min(90vh, 680px);
  overflow: hidden;
  display: flex; flex-direction: column;
}
.nova-dialog-name { width: min(94vw, 480px); padding: 22px 26px 24px; }
.nova-dialog-open { width: min(94vw, 680px); height: min(86vh, 540px); padding: 20px 24px 22px; }
.nova-dialog-prefs { width: min(94vw, 720px); height: min(88vh, 640px); padding: 20px 24px 22px; }
.nova-dialog-about { width: min(94vw, 620px); max-height: min(88vh, 640px); padding: 22px 28px 24px; overflow-y: auto; }
.nova-dialog-quit { width: min(94vw, 480px); padding: 22px 26px 24px; }

.nova-dialog-heading {
  margin: 0 0 6px; color: #f0d4be; font-size: 22px;
  letter-spacing: .12em; text-shadow: 2px 2px #180000;
  flex: 0 0 auto;
}
.nova-dialog-heading-solo { margin-bottom: 16px; }
.nova-dialog-subtitle {
  margin: 0 0 14px; color: #cfc8b9; font: 14px/1.45 Geneva, Arial, sans-serif;
  flex: 0 0 auto;
}
.nova-dialog-actions {
  display: flex; flex: 0 0 auto; flex-wrap: wrap; justify-content: center;
  gap: 12px; margin-top: 16px;
}
.nova-dialog-actions-single { flex: 0 0 auto; margin-top: 14px; }
.nova-dialog-status {
  min-height: 18px; margin: 10px 0 -4px; color: #edc777;
  font: 13px Geneva, Arial, sans-serif;
  flex: 0 0 auto;
}

.nova-name-input {
  box-sizing: border-box; width: 100%; height: 44px; margin: 0 0 16px;
  padding: 7px 12px; color: #fff8e8; caret-color: #f0c2a2;
  background: linear-gradient(#080606, #1c0c0b);
  border: 1px solid #a29b8d; border-radius: 2px;
  outline: 0; font: 18px Geneva, Arial, sans-serif;
  box-shadow: inset 0 2px 7px #000, 0 1px 0 rgba(255, 255, 255, .25);
}
.nova-name-input:focus {
  border-color: #dd8a66;
  box-shadow: inset 0 2px 7px #000, 0 0 0 2px rgba(148, 44, 30, .55);
}

.nova-escape-card {
  width: min(92vw, 390px); padding: 26px 32px; text-align: center;
  display: flex; flex-direction: column; gap: 12px;
}
.nova-escape-heading { margin: 0 0 10px; color: #efd5c1; letter-spacing: .12em; }

/* Dark crimson/gold scrollbars for start-menu lists */
.nova-pilot-list,
.nova-prefs-controls-list,
.nova-dialog-about {
  scrollbar-width: thin;
  scrollbar-color: #8f2524 #120b0b;
}
.nova-pilot-list::-webkit-scrollbar,
.nova-prefs-controls-list::-webkit-scrollbar,
.nova-dialog-about::-webkit-scrollbar {
  width: 9px;
}
.nova-pilot-list::-webkit-scrollbar-track,
.nova-prefs-controls-list::-webkit-scrollbar-track,
.nova-dialog-about::-webkit-scrollbar-track {
  background: #120b0b;
  border-left: 1px solid rgba(130, 118, 104, .25);
}
.nova-pilot-list::-webkit-scrollbar-thumb,
.nova-prefs-controls-list::-webkit-scrollbar-thumb,
.nova-dialog-about::-webkit-scrollbar-thumb {
  background: linear-gradient(180deg, #8f2524, #521010);
  border: 1px solid #9e7e64;
  border-radius: 2px;
}
.nova-pilot-list::-webkit-scrollbar-thumb:hover,
.nova-prefs-controls-list::-webkit-scrollbar-thumb:hover,
.nova-dialog-about::-webkit-scrollbar-thumb:hover {
  background: linear-gradient(180deg, #b43b31, #761817);
}

.nova-pilot-list {
  flex: 1 1 auto; min-height: 0; padding: 8px; overflow-y: auto; text-align: left;
}
.nova-pilot-row {
  box-sizing: border-box; display: grid; width: 100%; margin: 0 0 7px;
  padding: 10px 12px; grid-template-columns: 1.2fr 1fr; gap: 5px 15px;
  border: 1px solid #4d4943; border-radius: 2px; color: #f3ead9;
  cursor: pointer; text-align: left;
  background: linear-gradient(90deg, #181414, #0d0b0b);
  font-family: Geneva, Arial, sans-serif;
}
.nova-pilot-row[aria-checked="true"] {
  border-color: #c2825e;
  background: linear-gradient(90deg, #581a17, #2b1110);
}
.nova-pilot-row.nova-pilot-deceased { opacity: .72; }
.nova-pilot-name { color: #f4d4bd; font-size: 16px; letter-spacing: .04em; }
.nova-pilot-kind { color: #b9aa99; font-size: 11px; text-align: right; }
.nova-pilot-kind-dead { color: #d17a6f; }
.nova-pilot-date { font-size: 12px; color: #c9c1b4; }
.nova-pilot-loc { font-size: 12px; color: #d7b98d; text-align: right; }
.nova-pilot-empty {
  margin: 72px 24px; color: #cfc7b8;
  font: 15px/1.5 Geneva, Arial, sans-serif; text-align: center;
}

.nova-prefs-grid {
  display: grid; grid-template-columns: 1fr 1fr; gap: 12px;
  margin-bottom: 12px; text-align: left;
  flex: 0 0 auto;
}
.nova-prefs-box { padding: 12px 14px; }
.nova-prefs-label {
  display: flex; justify-content: space-between; margin: 0; color: #e7c2a5;
  font: 13px Charcoal, Geneva, Arial, sans-serif; letter-spacing: .08em;
}
.nova-prefs-display-heading { margin-bottom: 8px; }
.nova-prefs-range {
  width: 100%; height: 18px; margin: 12px 0 2px; cursor: pointer;
  accent-color: #9b3229; background: transparent;
}
.nova-prefs-fs-status {
  min-height: 15px; margin: 6px 0 0; color: #bdb4a5;
  font: 11px Geneva, Arial, sans-serif; text-align: center;
}
.nova-prefs-compat {
  margin-bottom: 12px; padding: 10px 14px; text-align: left;
  color: #cfc8ba; font: 12px/1.45 Geneva, Arial, sans-serif;
  flex: 0 0 auto;
}
.nova-prefs-compat strong { color: #e7c2a5; letter-spacing: .08em; }
.nova-prefs-controls-head {
  display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 6px;
  margin: 0 2px 7px; color: #e7c2a5; font: 13px Charcoal, Geneva, Arial, sans-serif;
  letter-spacing: .08em; flex: 0 0 auto;
}
.nova-prefs-readonly { color: #a9a092; font-size: 11px; }
.nova-prefs-controls-list {
  flex: 1 1 auto; min-height: 140px; padding: 8px 12px 18px; overflow-y: auto;
  display: grid; grid-template-columns: 1fr 1fr; column-gap: 24px; align-content: start;
  text-align: left;
}
.nova-prefs-control-row {
  display: flex; justify-content: space-between; align-items: center; gap: 10px;
  padding: 6px 0;
  border-bottom: 1px solid rgba(130, 120, 107, .2);
  color: #cfc8ba; font: 12px Geneva, Arial, sans-serif;
}
.nova-prefs-kbd {
  color: #efcfaa; font: 11px Geneva, Arial, sans-serif; white-space: nowrap;
}

.nova-about-credits {
  padding: 16px 18px; color: #d3ccbf;
  font: 14px/1.55 Geneva, Arial, sans-serif; text-align: left;
}
.nova-about-credits h3 {
  margin: 0 0 5px; color: #efc9ac; font-size: 15px; letter-spacing: .08em;
}
.nova-about-credits h3.nova-about-build-heading { font-size: 13px; }
.nova-about-credits p { margin: 0 0 12px; }
.nova-about-credits p.nova-about-links { margin-bottom: 14px; }
.nova-about-credits p.nova-about-build {
  margin: 0; font-size: 12px; color: #cfc8ba; line-height: 1.4;
}
.nova-about-credits a { color: #efb77f; }
.nova-about-sep { color: #766d62; }
.nova-about-meta { color: #e0a472; }
.nova-about-note {
  margin: 13px 8px 0; color: #9f978a; font: 11px/1.4 Geneva, Arial, sans-serif;
}
.nova-about-back { margin-top: 18px; }

.nova-quit-message {
  min-height: 42px; margin: 0 10px 18px; color: #d7d0c3;
  font: 15px/1.5 Geneva, Arial, sans-serif;
}

@media (max-width: 640px) {
  .nova-menu-root {
    padding: 8px;
  }
  .nova-btn {
    min-height: 44px;
    font-size: 15px;
    padding: 8px 16px;
  }
  .nova-fallback-panel {
    padding: 20px 16px;
  }
  .nova-fallback-actions,
  .nova-prefs-grid,
  .nova-prefs-controls-list {
    grid-template-columns: 1fr;
  }
  .nova-pilot-row {
    grid-template-columns: 1fr;
    gap: 3px;
  }
  .nova-pilot-kind,
  .nova-pilot-loc {
    text-align: left;
  }
  .nova-dialog {
    padding: 16px 14px 18px;
    max-height: 94vh;
  }
  .nova-dialog-open,
  .nova-dialog-prefs {
    height: 92vh;
  }
  .nova-dialog-heading {
    font-size: 19px;
  }
  .nova-dialog-actions {
    flex-direction: column;
  }
  .nova-dialog-actions .nova-btn {
    width: 100%;
  }
}
`;

export function ensureStartMenuStyles(): void {
    if (typeof document === 'undefined' || !document.head) {
        return;
    }
    if (document.getElementById(STYLE_ID)) {
        return;
    }
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = START_MENU_CSS;
    document.head.appendChild(style);
}
